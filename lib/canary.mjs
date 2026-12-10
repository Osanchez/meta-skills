/**
 * canary.mjs — post-promotion monitoring for merged skills (docs/specs/autonomous-meta-skills.md
 * §5 Phase 3, the CANARY / MONITOR stage of the pipeline diagram). Two independent, idempotent
 * passes:
 *
 *   1. reconcilePrs()      — an `approved` candidate whose PR has since merged or closed moves to
 *                             `merged`/`failed`. Nothing else does this: merge.mjs deliberately
 *                             stops at "branched" and defers exactly this poll to here.
 *   2. checkMergedSkills() — for each `merged` skill, count the sessions since its merge that
 *                             actually invoked it and label the result ok / regressed /
 *                             insufficient_data. A regression creates a heal candidate for a human
 *                             to act on — it never reverts anything itself. Whether to roll back is
 *                             a human decision, same as whether to promote in the first place (see
 *                             the tiered-graduation non-negotiable in .claude/rules/metaskills.md).
 */

import { getConfig } from './config.mjs';
import {
  listCandidates, updateCandidate, transition, createCandidate, candidateExistsFor,
} from './candidates.mjs';
import { checkPullRequestState } from './merge.mjs';
import { recordAudit } from './audit.mjs';
import { loadFinalizedSessions } from './cluster.mjs';
import { skillsUsedInSession } from './context-signals.mjs';

const DEFAULT_MIN_SAMPLES = 3;
const DEFAULT_FAILURE_RATE_THRESHOLD = 0.5;

/**
 * Poll every `approved` candidate's PR. MERGED -> `merged` (versioned provenance: mergedAt +
 * mergeCommitSha come from GitHub, not guessed). CLOSED (unmerged) -> `failed`. Still OPEN, or
 * nothing to ask (no PR yet, no GH_TOKEN, the GitHub lookup failed) -> left untouched for the next run.
 */
export function reconcilePrs({ log = () => {}, config = getConfig(), execGithub } = {}) {
  const approved = listCandidates({ status: 'approved' });
  let merged = 0;
  let closed = 0;
  let skipped = 0;

  for (const candidate of approved) {
    const info = checkPullRequestState(candidate, { config, execGithub });
    if (!info) {
      skipped += 1;
      continue;
    }

    if (info.state === 'MERGED' || info.mergedAt) {
      transition(candidate.id, 'merged', {
        mergedAt: info.mergedAt ?? new Date().toISOString(),
        mergeCommitSha: info.mergeCommit?.oid ?? null,
      });
      recordAudit('candidate_merged', {
        candidateId: candidate.id, skillName: candidate.skillName, prUrl: candidate.delivery.prUrl,
      });
      log(`${candidate.id}: PR merged -> status=merged`);
      merged += 1;
    } else if (info.state === 'CLOSED') {
      transition(candidate.id, 'failed', { failureReason: 'PR closed without merging' });
      recordAudit('candidate_pr_closed', {
        candidateId: candidate.id, skillName: candidate.skillName, prUrl: candidate.delivery.prUrl,
      });
      log(`${candidate.id}: PR closed unmerged -> status=failed`);
      closed += 1;
    }
    // OPEN: no news yet, nothing to do.
  }

  return { checked: approved.length, merged, closed, skipped };
}

/**
 * A merged skill's own post-merge record: every finalized session AFTER its mergedAt that actually
 * invoked it (skillsUsedInSession), scored by outcome. `insufficient_data` is a real, distinct
 * answer from `ok` — per the repo's calibration standard, a sample too small to say anything must
 * never render as a clean pass.
 */
export function scoreMergedSkill(candidate, sessions, config = getConfig()) {
  const { minSamples = DEFAULT_MIN_SAMPLES, failureRateThreshold = DEFAULT_FAILURE_RATE_THRESHOLD } = config.canary ?? {};
  const mergedAtMs = candidate.mergedAt ? new Date(candidate.mergedAt).getTime() : null;

  const relevant = mergedAtMs == null ? [] : sessions.filter((s) => {
    const finalizedAtMs = s.finalizedAt ? new Date(s.finalizedAt).getTime() : null;
    return finalizedAtMs != null && finalizedAtMs >= mergedAtMs && skillsUsedInSession(s).has(candidate.skillName);
  });

  const successes = relevant.filter((s) => s.outcome === 'success');
  const failures = relevant.filter((s) => s.outcome === 'failure');

  const status = relevant.length < minSamples
    ? 'insufficient_data'
    : (failures.length / relevant.length >= failureRateThreshold ? 'regressed' : 'ok');

  return {
    checkedAt: new Date().toISOString(),
    invocations: relevant.length,
    successes: successes.length,
    failures: failures.length,
    unknown: relevant.length - successes.length - failures.length,
    status,
    failingSessionIds: failures.map((s) => s.sessionId),
  };
}

/**
 * Score every merged skill and, on a NEW regression (one this candidate wasn't already flagged
 * for), create a heal candidate so it surfaces in the review queue. Re-running this after a skill
 * is already flagged does not spam a second heal candidate or a second audit entry — only the
 * ok/insufficient_data -> regressed transition does.
 */
export async function checkMergedSkills({ log = () => {}, config = getConfig() } = {}) {
  const mergedCandidates = listCandidates({ status: 'merged' });
  const sessions = await loadFinalizedSessions();

  let regressedNow = 0;
  let healCreated = 0;

  for (const candidate of mergedCandidates) {
    const previousStatus = candidate.canary?.status ?? null;
    const canary = scoreMergedSkill(candidate, sessions, config);
    updateCandidate(candidate.id, { canary });
    log(`${candidate.skillName} (${candidate.id}): ${canary.invocations} post-merge invocation(s) -> ${canary.status}`);

    if (canary.status === 'regressed' && previousStatus !== 'regressed') {
      regressedNow += 1;
      // A distinct clusterId namespace from the shape-based clustering job (cluster.mjs), so this
      // never collides with (and never gets silently absorbed by) a heal candidate the ordinary
      // failure-shape detector already proposed for the same skill.
      const clusterId = `canary::${candidate.skillName}`;
      if (!candidateExistsFor(clusterId, candidate.skillName)) {
        const heal = createCandidate({
          skillName: candidate.skillName,
          clusterId,
          clusterKind: 'heal',
          sourceSessionIds: canary.failingSessionIds,
          trigger: 'auto',
          occurrences: canary.failures,
        });
        healCreated += 1;
        recordAudit('canary_regression_detected', {
          candidateId: candidate.id,
          skillName: candidate.skillName,
          healCandidateId: heal.id,
          invocations: canary.invocations,
          failures: canary.failures,
        });
        log(`  -> regression flagged; heal candidate ${heal.id} created for human review`);
      } else {
        log('  -> regression flagged; a heal candidate for this skill already exists');
      }
    }
  }

  return { checked: mergedCandidates.length, regressedNow, healCreated };
}

export async function runCanaryMonitor({ log = () => {}, config = getConfig() } = {}) {
  const pr = reconcilePrs({ log, config });
  const canary = await checkMergedSkills({ log, config });
  return { pr, canary };
}
