/**
 * scheduler.mjs — the in-process cron loop: tick once a minute (or per config), match each
 * enabled job's expression against "now", run any job that's due. Job identity is locked via
 * locks.mjs so two ticks (or a tick racing a manual "run now") never overlap on the same job.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { getConfig } from './config.mjs';
import { isDue } from './cron.mjs';
import { acquireLock, LockHeldError } from './locks.mjs';
import { appendLine, writeJsonAtomic, readJson, listDir } from './store.mjs';
import { recordAudit } from './audit.mjs';
import { logger } from './log.mjs';
import {
  SCHEDULES_PATH, RUNS_LOG_PATH, runPath, runLogPath, RUNS_DIR,
} from './paths.mjs';

async function jobCaptureIngest({ log, config }) {
  // Scan before the sweep: a spool becomes a record only when the scanner could not read that session.
  const { scanSessions } = await import('./capture/scan.mjs');
  const scan = await scanSessions({ log, config });

  const { idleSweep } = await import('./session.mjs');
  const results = await idleSweep();
  log(`idle sweep: ${results.length} session(s) processed`);
  for (const r of results) log(`  ${r.sessionId}: ${r.finalized ? 'finalized' : r.reason}`);

  // Label every finalized session that has no verdict yet. This step had NO caller at all:
  // finalizeSession writes `outcome: 'unknown'` and labelSession was never invoked, so every
  // session stayed unknown forever — and detectAuthoringCandidates only considers
  // `outcome === 'success'`. The cluster job could therefore never propose anything, which meant
  // authoring could never run unattended no matter how the schedules were set.
  // (Clustering no longer reads the label at all — it now feeds only heal candidates and the canary.)
  const { labelSession } = await import('./outcome.mjs');
  const { loadFinalizedSessions } = await import('./cluster.mjs');
  // A scanned session is labelled when it, or a subagent folded into it, was just recorded. One that
  // came out unknown stays so until then: rewriting hundreds of them on every run changes nothing.
  const changed = new Set(scan.changed);
  const needsLabel = (s) => [s.sessionId, ...(s.subagentSessionIds ?? [])].some((id) => changed.has(id))
    || ((!s.outcome || s.outcome === 'unknown') && !(s.capture?.by === 'scan' && s.outcomeSignals?.inSession));
  const unlabeled = (await loadFinalizedSessions()).filter(needsLabel);
  const labeled = { success: 0, failure: 0, unknown: 0 };
  for (const s of unlabeled) {
    // One bad session must not abort the sweep.
    try {
      // The folded steps, so a test that a subagent ran counts for the session that started it.
      const r = await labelSession(s.sessionId, { steps: s.steps, explicitFeedback: s.outcomeSignals?.explicitFeedback ?? undefined });
      if (r.labeled) labeled[r.outcome] = (labeled[r.outcome] || 0) + 1;
    } catch (err) {
      log(`  ${s.sessionId}: labeling failed — ${err.message}`);
    }
  }
  if (unlabeled.length) {
    log(`labeled ${unlabeled.length} session(s): ${labeled.success} success, ${labeled.failure} failure, ${labeled.unknown} still unknown`);
  }

  // Resolve each session's ground-truth title (Jira ticket summary) + description (GitHub PR body),
  // once, persisted on the record. No LLM: these are the authoritative human-written values. Best-
  // effort — a session with no ticket/PR resolves with null fields (still "resolved", not retried).
  const { fetchSessionContext } = await import('./session-context.mjs');
  const { getSession, saveSession } = await import('./session-store/index.mjs');
  const unresolved = (await loadFinalizedSessions()).filter((s) => !s.contextResolvedAt);
  let resolved = 0;
  for (const s of unresolved) {
    try {
      const ctx = fetchSessionContext(s);
      const full = await getSession(s.sessionId);
      if (full) {
        await saveSession({ ...full, title: ctx.title, description: ctx.description, ticket: ctx.ticket, prNumber: ctx.prNumber, prUrl: ctx.url ?? null, contextResolvedAt: new Date().toISOString() });
        resolved += 1;
      }
    } catch (err) {
      log(`  ${s.sessionId}: context fetch failed — ${err.message}`);
    }
  }
  if (unresolved.length) log(`resolved title/description for ${resolved}/${unresolved.length} session(s)`);

  // Housekeeping in the same pass: a staging dir whose candidate is gone is unreachable garbage.
  const { pruneOrphanStaging } = await import('./staging.mjs');
  const pruned = pruneOrphanStaging();
  if (pruned.length) log(`pruned ${pruned.length} orphaned staging director(ies)`);

  const captured = { ...scan.recorded };
  // Only Claude Code has hooks, so what the sweep finalized is its.
  const swept = results.filter((r) => r.finalized).length;
  if (swept) captured.claude = (captured.claude || 0) + swept;
  const processed = Object.values(captured).reduce((a, b) => a + b, 0);
  return { processed, captured, subagents: scan.subagents, scanError: scan.error, labeled, resolved, stagingPruned: pruned.length };
}

/**
 * Whether an existing candidate CLAIMS its cluster, i.e. blocks the unattended path from drafting
 * that cluster again. A FAILED one does not: `failed` is terminal (no transition out), so keying
 * "already drafted" on it meant one refused authoring attempt retired a cluster for good —
 * measured: every auto-draft from 2026-08-29 to 09-12 failed on the same egress false positive,
 * and nothing was drafted again for a week. The per-day cap still bounds what a persistent
 * failure can cost. Shared by both dedupe sites so they cannot disagree.
 */
export const claimsCluster = (candidate) => candidate.status !== 'failed';

function slugifyClusterId(clusterId) {
  return `auto-${clusterId}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

/**
 * A cluster that resembles a draft a reviewer rejected for a blocking reason. Logged and audited
 * whether or not blocking is on: in REPORT-ONLY mode this is the evidence a person reads before
 * turning blocking on ("would it have refused only near-copies?"), and the Clusters tab counts it
 * per rejection.
 */
async function noteRejectionMatch(gate, cluster, log) {
  const check = gate.checks?.find((c) => c.id === 'rejected-before' && c.pass === false);
  const hit = gate.priorRejections?.blocking?.[0];
  if (!check || !hit) return;
  const { recordAudit } = await import('./audit.mjs');
  const enforced = check.severity === 'block';
  log(`${enforced ? 'refused' : 'would refuse'} ${cluster.clusterId}: ${check.detail}`);
  recordAudit('rejection-match', {
    clusterId: cluster.clusterId, rejectedCandidateId: hit.candidateId, overlap: hit.overlap, enforced,
  });
}

/**
 * The actionable candidate (if any) already revising `skillName`, whatever its clusterId. One
 * revision in flight per skill: a second one authored from the same live SKILL.md would conflict
 * with the first at merge. `inFlight` holds the skills this run has already claimed.
 */
function openRevisionFor(skillName, candidates, inFlight, actionable) {
  if (inFlight.has(skillName)) return { id: 'created earlier in this run' };
  return candidates.find((c) => actionable.includes(c.status) && c.skillName === skillName && c.kind !== 'new') ?? null;
}

// `sessions`, `preAuthorFn` and `skillNames` are test seams; runJob passes only { log, config }.
export async function jobCluster({ log, config, sessions: injected = null, preAuthorFn = null, skillNames = null }) {
  const { loadFinalizedSessions, detectAuthoringCandidates, detectHealCandidates } = await import('./cluster.mjs');
  const { createCandidate, listCandidates, ACTIONABLE_STATUSES } = await import('./candidates.mjs');
  const { detectCorrectionHeals } = await import('./corrections.mjs');
  const sessions = injected ?? await loadFinalizedSessions();
  const authoring = await detectAuthoringCandidates(sessions, config);
  const heal = detectHealCandidates(sessions, config);
  // Correction signals: one heal cluster per skill. Created right away unless
  // `corrections.createCandidates` is false, in which case they are only counted and logged.
  const correctionHeal = detectCorrectionHeals(sessions, config, skillNames ? { skillNames } : {});
  const createCorrections = config.corrections?.createCandidates ?? true;
  const allCandidates = listCandidates();
  const inFlight = new Set();
  const actionable = ACTIONABLE_STATUSES;
  // Keyed on (clusterId, skillName), matching the on-demand path — see candidateExistsFor. The
  // automatic name is deterministic (slugifyClusterId), so in practice this behaves like the old
  // clusterId-only check for candidates THIS job created — but it no longer blocks the cluster from
  // being authored again under a human-chosen name via the Clusters tab, and vice versa.
  // `autoName ?? skillName`: an auto candidate is renamed at authoring, and must still claim the
  // slug it was created under, or the next run would draft the same cluster again.
  const existingKeys = new Set(allCandidates.filter(claimsCluster).map((c) => `${c.clusterId}::${c.autoName ?? c.skillName}`));

  // PRE-AUTHOR GATES on the unattended path.
  //
  // This job used to create a candidate for every threshold-passing cluster, and the author job
  // then paid for a model call on each. Nothing between the two asked whether the cluster contained
  // a procedure at all. The gates run here instead, and a blocked cluster produces NO candidate —
  // so it never becomes a review-queue row somebody has to read and dismiss, and never becomes a
  // bill. Refusals are logged with their reason: "the queue is empty" and "everything was refused"
  // must not look the same from the outside.
  //
  // Heal clusters are exempt by category (the skill already exists; "is this a new procedure" is
  // the wrong question), and preAuthorExemption records that on the candidate rather than skipping
  // silently.
  const { sessionClusterView, preAuthorGates, preAuthorPolicy } = await import('./pre-author-gates.mjs');
  const gatesFn = preAuthorFn ?? preAuthorGates;
  const policy = preAuthorPolicy(config);

  let created = 0;
  let refused = 0;
  let deferred = 0;
  let extended = 0;
  let correctionCreated = 0;

  // A correction heal targets a real skill, so it is subject to the one-revision-per-skill rule.
  for (const cluster of correctionHeal) {
    if (existingKeys.has(`${cluster.clusterId}::${cluster.skillName}`)) continue;
    if (!createCorrections) {
      log(`report-only ${cluster.clusterId}: corrected in ${cluster.correctedSessions} of ${cluster.fires} session(s); `
        + 'corrections.createCandidates is false, nothing created');
      continue;
    }
    const open = openRevisionFor(cluster.skillName, allCandidates, inFlight, actionable);
    if (open) {
      deferred += 1;
      log(`deferred: open revision exists for ${cluster.skillName} (${open.id}); ${cluster.clusterId} not created`);
      continue;
    }
    createCandidate({
      skillName: cluster.skillName,
      namePending: false,
      clusterId: cluster.clusterId,
      clusterKind: 'heal',
      sourceSessionIds: cluster.sessionIds,
      occurrences: cluster.occurrences,
    });
    inFlight.add(cluster.skillName);
    created += 1;
    correctionCreated += 1;
  }

  for (const cluster of [...authoring, ...heal]) {
    const skillName = slugifyClusterId(cluster.clusterId);
    if (existingKeys.has(`${cluster.clusterId}::${skillName}`)) continue;

    let preAuthor = null;
    if (cluster.kind !== 'heal') {
      preAuthor = gatesFn(sessionClusterView(cluster, sessions), skillName, { ...policy, unattended: true });
      await noteRejectionMatch(preAuthor, cluster, log);
      if (!preAuthor.pass) {
        refused += 1;
        log(`refused ${cluster.clusterId}: ${preAuthor.blocking.map((b) => `${b.id} (${b.detail})`).join('; ')}`);
        continue;
      }
      // A live skill already covers this cluster: revise it in place instead of authoring a second.
      if (preAuthor.reviseTarget?.skill) {
        const target = preAuthor.reviseTarget.skill;
        if (existingKeys.has(`${cluster.clusterId}::${target}`)) continue;
        const open = openRevisionFor(target, allCandidates, inFlight, actionable);
        if (open) {
          deferred += 1;
          log(`deferred: open revision exists for ${target} (${open.id}); ${cluster.clusterId} not created`);
          continue;
        }
        createCandidate({
          skillName: target,
          namePending: false,
          clusterId: cluster.clusterId,
          clusterKind: 'extend',
          sourceSessionIds: cluster.sessionIds,
          reviseTarget: preAuthor.reviseTarget,
          preAuthor,
        });
        inFlight.add(target);
        created += 1;
        extended += 1;
        log(`extend ${target} from ${cluster.clusterId} (overlap ${preAuthor.reviseTarget.overlap})`);
        continue;
      }
    }

    createCandidate({
      skillName,
      // A heal keeps its skill's real name; an authoring slug is only a placeholder.
      namePending: cluster.kind !== 'heal',
      clusterId: cluster.clusterId,
      clusterKind: cluster.kind,
      sourceSessionIds: cluster.sessionIds,
      preAuthor,
    });
    created += 1;
  }
  // THE MOTIF PASS.
  //
  // The shape-key detector above has never proposed anything on a real install: measured, every one
  // of its groups sits at 1 session, so `detectAuthoringCandidates` filters them all out before the
  // gates ever run and the job reported `{created: 0, refused: 0}` — a silent no-op that read
  // exactly like "nothing recurred". Motif clustering is the detector that actually finds
  // recurrence, so the unattended job runs it and REPORTS what it found and what the gates said.
  //
  // It creates NOTHING. The motif threshold is inherited from the session grain and has no evidence
  // at window grain (0 labelled pairs — see bench/calibrate-motifs.mjs), and a detector that cannot
  // state its own precision must not be spending money unattended. Turning that on is
  // `clustering.motif.unattendedAuthoring`, and it is off by default and deliberately not wired to
  // anything the UI can flip.
  const motif = await motifPass({ log, config, sessions });

  log(`clustering: ${authoring.length} authoring candidate(s), ${heal.length} heal candidate(s), `
    + `${correctionHeal.length} correction heal(s) (${correctionCreated} created${createCorrections ? '' : ', report-only'}), `
    + `${extended} extend, ${deferred} deferred (open revision), `
    + `${created} new candidate record(s), ${refused} refused by the pre-author gates`);
  return {
    authoring: authoring.length, heal: heal.length, correctionHeals: correctionHeal.length, correctionCreated,
    extended, deferredOpenRevision: deferred, created, refusedByPreAuthorGates: refused, ...motif,
  };
}

/**
 * Run the motif detector and the pre-author gates over it, and report. Creates no candidates unless
 * `clustering.motif.unattendedAuthoring` is explicitly enabled — and even then only for clusters at
 * the PREFERRED support that clear every hard gate, and still only as a draft for human review.
 */
async function motifPass({ log, config, sessions }) {
  const { detectMotifClusters } = await import('./cluster-motif.mjs');
  const { coverageFloor } = await import('./cluster-intent.mjs');
  const { preAuthorGates, preAuthorPolicy } = await import('./pre-author-gates.mjs');
  const { eligibleForAutoDraft, autoDraftPolicy } = await import('./auto-draft-policy.mjs');
  const { createCandidate, listCandidates } = await import('./candidates.mjs');
  const { findOverlaps } = await import('./skill-overlap.mjs');
  const { recordAudit, readAudit } = await import('./audit.mjs');
  const mo = config.clustering?.motif || {};
  const policy = preAuthorPolicy(config);
  const auto = autoDraftPolicy(config);

  const result = detectMotifClusters(sessions, {
    minSupport: mo.minSupport,
    coverageFloor: coverageFloor(config),
    ...(mo.similarityThreshold ? { threshold: mo.similarityThreshold } : {}),
    segmentOpts: {
      idleGapMinutes: mo.idleGapMinutes,
      minWindowRuns: mo.minWindowRuns,
      maxWindowRuns: mo.maxWindowRuns,
    },
  });

  const recurred = result.clusters.filter((c) => c.meetsSupport);
  // The pool the null-model blob strategy samples from: every eligible window in the corpus.
  // Built once per pass, not per cluster.
  const windowPool = result.clusters.flatMap((c) => c.members);
  const byGate = {};
  const byPolicy = {};
  const passedGates = [];
  let eligible = 0;
  for (const cluster of recurred) {
    const gate = preAuthorGates({ ...cluster, preferredSupport: result.preferredSupport }, slugifyClusterId(cluster.clusterId),
      { ...policy, windowPool, unattended: true });
    await noteRejectionMatch(gate, cluster, log);
    if (gate.pass) { eligible += 1; passedGates.push({ cluster, gate }); continue; }
    for (const b of gate.blocking) byGate[b.id] = (byGate[b.id] || 0) + 1;
    log(`motif refused ${cluster.clusterId}: ${gate.blocking.map((b) => b.id).join(', ')}`);
  }

  // THE AUTO-DRAFT POLICY — a strictly narrower filter over what the gates already allowed.
  //
  // Evaluated on EVERY gate-passing cluster whether or not the flag is on, because the counters ARE
  // the dry run: "the policy would have created nothing" and "the policy was never consulted" must
  // not look the same in a job report. With the flag off nothing is created and every cluster
  // carries the `enabled` refusal, so `motifRefusedByPolicy` is where the dry run stays readable.
  const existingKeys = new Set(listCandidates().filter(claimsCluster).map((c) => `${c.clusterId}::${c.autoName ?? c.skillName}`));
  const queueDepth = listCandidates({ status: 'awaiting_review' }).length;
  const today = new Date().toISOString().slice(0, 10);
  let createdToday = countAutoDraftsOn(readAudit, today);
  let autoEligible = 0;
  let created = 0;

  for (const { cluster, gate } of passedGates) {
    const verdict = eligibleForAutoDraft(cluster, {
      policy: auto, preAuthorPassed: true, queueDepth, createdToday,
    });
    if (!verdict.ok) {
      for (const r of verdict.reasonIds) byPolicy[r] = (byPolicy[r] || 0) + 1;
      // `enabled` on its own is the expected state, not news. Anything else is a real refusal and is
      // logged so a reader can argue with it.
      const substantive = verdict.reasonIds.filter((r) => r !== 'enabled');
      if (substantive.length) log(`auto-draft refused ${cluster.clusterId}: ${substantive.join(', ')}`);
      continue;
    }
    autoEligible += 1;

    const skillName = slugifyClusterId(cluster.clusterId);
    if (existingKeys.has(`${cluster.clusterId}::${skillName}`)) continue;
    // There is no count cap, so duplicates are the thing to stop. Every cluster's gates ran before
    // this loop created anything, so a candidate made a moment ago from a near-identical cluster is
    // only visible to a fresh check.
    const dup = findOverlaps(skillName, gate.proxyDescription, { threshold: 0.6, includeQueued: true });
    if (dup.isDuplicate) {
      byPolicy.duplicate = (byPolicy.duplicate || 0) + 1;
      log(`auto-draft skipped ${cluster.clusterId}: same procedure as "${dup.nearest?.skill}" (${dup.nearest?.overlap})`);
      continue;
    }
    createCandidate({
      skillName,
      // A heal keeps its skill's real name; an authoring slug is only a placeholder.
      namePending: cluster.kind !== 'heal',
      clusterId: cluster.clusterId,
      clusterKind: cluster.kind,
      sourceSessionIds: cluster.sessionIds,
      motifIds: cluster.motifIds,
      trigger: 'auto-draft',
      preAuthor: gate,
    });
    recordAudit('auto-draft.created', {
      clusterId: cluster.clusterId,
      skillName,
      clause: verdict.clause,
      support: verdict.support,
      daySupport: verdict.daySupport,
      repos: verdict.repos,
      meanScore: verdict.meanScore,
      scoreApplied: verdict.scoreApplied,
    });
    created += 1;
    createdToday += 1;
    log(`auto-draft created ${skillName} from ${cluster.clusterId} (${verdict.clause}, `
      + `${verdict.support} sessions / ${verdict.daySupport} days)`);
  }

  log(`motifs: ${result.motifCount} window(s) from ${result.consideredSessions} session(s), `
    + `${result.refusedMotifs.length} window(s) refused before clustering · ${result.clusters.length} cluster(s), `
    + `${recurred.length} at support >= ${result.minSupport} · ${eligible} clearing every pre-author gate `
    + `· ${autoEligible} clearing the auto-draft policy · ${created} created`);
  if (!auto.enabled) {
    log('motif authoring is OFF unattended: clustering.motif.unattendedAuthoring is false. The '
      + 'similarity score is at chance near its own threshold, so the policy requires a procedure '
      + 'identity instead — and the flag stays off until that rule reports a precision against '
      + 'HUMAN labels. No candidate created.');
  }

  return {
    motifWindows: result.motifCount,
    motifWindowsRefused: result.refusedMotifs.length,
    motifClusters: result.clusters.length,
    motifRecurred: recurred.length,
    motifRefusedByGate: byGate,
    motifEligible: eligible,
    // Cleared the auto-draft policy. With the flag off this is 0 by construction — every cluster
    // carries the `enabled` refusal — and `motifRefusedByPolicy` is the dry run's real output.
    motifAutoDraftEligible: autoEligible,
    motifRefusedByPolicy: byPolicy,
    motifCreated: created,
  };
}

/** Auto-drafts already created on a given UTC day, read back from the audit log rather than held in
 *  memory: a counter in the scheduler resets whenever the service does, which turns a daily cap
 *  into a per-boot one. */
function countAutoDraftsOn(readAudit, day) {
  try {
    return readAudit({ action: 'auto-draft.created', day }).length;
  } catch {
    // An unreadable audit log must not silently read as "nothing created today". It also must not
    // stop the job, so it counts as the cap already being reached — the conservative side.
    return Number.MAX_SAFE_INTEGER;
  }
}

async function jobAuthor({ log, config }) {
  const { listCandidates } = await import('./candidates.mjs');
  const { authorCandidate } = await import('./author.mjs');
  const pending = listCandidates({ status: 'clustered' });
  let succeeded = 0;
  let failed = 0;
  for (const c of pending) {
    try {
      const result = await authorCandidate(c.id, { config });
      log(`${c.id}: ${result.status}`);
      if (result.status === 'awaiting_review') succeeded += 1; else failed += 1;
    } catch (err) {
      log(`${c.id}: error — ${err.message}`);
      failed += 1;
    }
  }
  return { attempted: pending.length, succeeded, failed };
}

async function jobGate({ log }) {
  const { listCandidates } = await import('./candidates.mjs');
  const { reRunGatesForCandidate } = await import('./gates.mjs');
  const pending = listCandidates({ status: 'awaiting_review' });
  let regressed = 0;
  for (const c of pending) {
    const updated = await reRunGatesForCandidate(c.id);
    if (updated.status === 'failed') regressed += 1;
  }
  log(`re-checked ${pending.length} awaiting-review candidate(s); ${regressed} regressed to failed`);
  return { checked: pending.length, regressed };
}

/**
 * The continuous, library-wide regression job — the standing gap the steering rule names. Re-scores
 * the whole corpus statically, diffs it against the stored baseline, and reports the Tier-3 debt it
 * deliberately does NOT run itself (see lib/library-eval.mjs for why running it here would be
 * unsafe as well as expensive).
 */
async function jobLibraryEval({ log }) {
  const { runLibraryEval } = await import('./library-eval.mjs');
  const { diff, record } = await runLibraryEval({ log });
  return {
    skills: record.skillCount,
    regressions: diff.regressions.length,
    improvements: diff.improvements.length,
    added: diff.added.length,
    removed: diff.removed.length,
    tier3Debt: record.tier3Debt,
  };
}

/**
 * Components of the "these skills overlap" graph. `pairs`: [{ a, b }]. Pure.
 */
export function overlapComponents(pairs) {
  const adj = new Map();
  for (const { a, b } of pairs) {
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b);
    adj.get(b).add(a);
  }
  const seen = new Set();
  const out = [];
  for (const start of [...adj.keys()].sort()) {
    if (seen.has(start)) continue;
    const comp = [];
    const stack = [start];
    seen.add(start);
    while (stack.length) {
      const n = stack.pop();
      comp.push(n);
      for (const m of adj.get(n)) if (!seen.has(m)) { seen.add(m); stack.push(m); }
    }
    out.push(comp.sort());
  }
  return out;
}

/** Default added/revised dates: merged candidates first, else git history of the skill directory. */
function skillDates(skill, mergedCandidates, gitDates) {
  const merged = mergedCandidates.filter((c) => c.skillName === skill);
  let addedAt = null;
  let lastRevisedAt = null;
  for (const c of merged) {
    const at = c.history?.find((h) => h.status === 'merged')?.at ?? c.updatedAt ?? null;
    if (!at) continue;
    if (c.kind === 'new') addedAt = !addedAt || at < addedAt ? at : addedAt;
    else lastRevisedAt = !lastRevisedAt || at > lastRevisedAt ? at : lastRevisedAt;
  }
  if (!addedAt || !lastRevisedAt) {
    const g = gitDates?.(skill) ?? {};
    addedAt = addedAt ?? g.addedAt ?? null;
    lastRevisedAt = lastRevisedAt ?? g.lastRevisedAt ?? null;
  }
  return { addedAt, lastRevisedAt };
}

function defaultGitDates(skillDir) {
  return (skill) => {
    const dir = skillDir(skill);
    if (!dir) return {};
    try {
      const run = (args) => execFileSync('git', ['-C', dir, 'log', '--format=%cI', ...args, '--', '.'],
        { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').filter(Boolean);
      const all = run([]);
      return { addedAt: all.length ? all[all.length - 1] : null, lastRevisedAt: all[0] ?? null };
    } catch { return {}; }
  };
}

/**
 * Library lifecycle: PROPOSES, never acts. Classifies every live skill, opens one archive proposal
 * per newly stale skill, withdraws open ones whose skill revived, and opens consolidate proposals
 * for groups of overlapping skills. Nothing is archived, moved or deleted here; that happens only
 * after a person accepts a proposal and its PR merges. All inputs are injectable for tests.
 */
export async function jobLibraryLifecycle({ log, config, now = new Date(), records = null, bodies = null, gitDates = null, mergedCandidates = null } = {}) {
  const { lifecycle, lifecyclePolicy, findReferencedBy } = await import('./skill-lifecycle.mjs');
  const { openProposal, withdrawRevived, listProposals } = await import('./library-proposals.mjs');
  const policy = lifecyclePolicy(config);

  const { skillRecords } = await import('./skill-usage.mjs');
  const recs = (records ?? (await skillRecords())).filter((r) => r.present !== false);
  if (!bodies) {
    const { skillDir } = await import('./skill-locator.mjs');
    bodies = {};
    for (const r of recs) {
      const dir = skillDir(r.name);
      bodies[r.name] = dir ? readFileSync(join(dir, 'SKILL.md'), 'utf8') : '';
    }
  }
  if (!gitDates) {
    const { skillDir } = await import('./skill-locator.mjs');
    gitDates = defaultGitDates(skillDir);
  }
  if (!mergedCandidates) {
    const { listCandidates } = await import('./candidates.mjs');
    mergedCandidates = listCandidates({ status: 'merged' });
  }

  const results = {};
  for (const r of recs) {
    const dates = skillDates(r.name, mergedCandidates, gitDates);
    results[r.name] = lifecycle(r, { now, ...dates, referencedBy: findReferencedBy(r.name, bodies), policy });
  }
  const states = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.state]));
  const counts = { exempt: 0, 'no-evidence': 0, active: 0, stale: 0 };
  for (const s of Object.values(states)) counts[s] += 1;

  const withdrawn = withdrawRevived(states, { now });
  for (const w of withdrawn) log(`withdrew ${w.id}: ${w.note ?? 'skill revived'}`);

  let archiveOpened = 0;
  for (const r of recs) {
    const res = results[r.name];
    if (res.state !== 'stale') continue;
    const { created } = openProposal({
      kind: 'archive',
      skill: r.name,
      reason: res.reason,
      evidence: { since: res.since, fires: r.trigger_count ?? 0, lastTriggeredAt: r.last_triggered_at ?? null, caveat: res.caveat ?? null },
    }, { now });
    if (created) { archiveOpened += 1; log(`archive proposal opened for ${r.name}: ${res.reason}`); }
  }

  // Consolidation: groups of live skills whose descriptions overlap, or whose bodies duplicate/split.
  const cc = config?.consolidate ?? {};
  const minOverlap = cc.minOverlap ?? 0.45;
  const maxGroup = cc.maxGroup ?? 4;
  const { corpusOverlap, skillDescription } = await import('./library-eval.mjs');
  const { classifyRelationship } = await import('./skill-overlap.mjs');
  const skills = recs.map((r) => ({ name: r.name, description: skillDescription(bodies[r.name] ?? '') }));
  const { docs, score } = corpusOverlap(skills);
  const pairs = [];
  for (let i = 0; i < docs.length; i += 1) {
    for (let j = i + 1; j < docs.length; j += 1) {
      const overlap = Number(score(docs[i].terms, docs[j].terms).toFixed(3));
      const rel = classifyRelationship(bodies[docs[i].name] ?? '', bodies[docs[j].name] ?? '');
      if (overlap >= minOverlap || rel.kind === 'duplicate' || rel.kind === 'split') {
        pairs.push({ a: docs[i].name, b: docs[j].name, overlap, relationship: rel.kind });
      }
    }
  }
  const byName = Object.fromEntries(recs.map((r) => [r.name, r]));
  const dateOf = (n) => skillDates(n, mergedCandidates, gitDates).addedAt;
  let consolidateOpened = 0;
  let skippedGroups = 0;
  for (const group of overlapComponents(pairs)) {
    if (group.length < 2 || group.length > maxGroup) { skippedGroups += 1; log(`consolidation group of ${group.length} skipped (limit 2..${maxGroup}): ${group.join(', ')}`); continue; }
    const pinned = group.filter((n) => byName[n].status === 'pinned');
    if (pinned.length > 1) { skippedGroups += 1; log(`consolidation group skipped, ${pinned.length} pinned skills cannot be absorbed: ${group.join(', ')}`); continue; }
    // Target: a pinned skill if there is one (never absorbed), else most fired, then oldest, then name.
    const ranked = [...group].sort((x, y) => (byName[y].trigger_count ?? 0) - (byName[x].trigger_count ?? 0)
      || String(dateOf(x) ?? '9999').localeCompare(String(dateOf(y) ?? '9999')) || x.localeCompare(y));
    const target = pinned[0] ?? ranked[0];
    const absorbs = group.filter((n) => n !== target);
    const evidence = pairs.filter((p) => group.includes(p.a) && group.includes(p.b));
    const { created } = openProposal({ kind: 'consolidate', target, absorbs, reason: `${group.length} overlapping skills`, evidence }, { now });
    if (created) { consolidateOpened += 1; log(`consolidate proposal opened: ${absorbs.join(', ')} into ${target}`); }
  }

  log(`library lifecycle: ${recs.length} skill(s): ${counts.active} active, ${counts.stale} stale, ${counts['no-evidence']} no evidence yet, ${counts.exempt} exempt; `
    + `${archiveOpened} archive and ${consolidateOpened} consolidate proposal(s) opened, ${withdrawn.length} withdrawn. Nothing was archived.`);
  return {
    skills: recs.length, ...counts, archiveOpened, consolidateOpened, withdrawn: withdrawn.length, skippedGroups,
    openProposals: listProposals({ status: 'open' }).length,
  };
}

async function jobTier3Watch({ log, config }) {
  const { runTier3Watch } = await import('./tier3-watch.mjs');
  const r = await runTier3Watch({ log, config });
  return { queued: r.queued.map((x) => `${x.kind}:${x.skill}`), owed: r.owed, budget: r.budget, used: r.used, remaining: r.remaining ?? null, reason: r.reason ?? null };
}

/**
 * Keeps every install on this machine current with the canonical source: an installed skill, mod
 * or workflow whose source changed (a pull, an external-skill update, an approved draft) is copied
 * again into exactly the harnesses it is installed in. It never adds an install and never touches a
 * copy another source put there.
 */
async function jobInstallUpdate({ log }) {
  const { runInstallUpdate } = await import('../web/routes/installs.mjs');
  const { changes, errors } = await runInstallUpdate();
  for (const c of changes) log(`${c.kind} ${c.name} → ${c.target}: ${c.action}${c.why ? ` (${c.why})` : ''}`);
  for (const e of errors) log(`FAILED ${e.kind} ${e.name} → ${e.target}: ${e.error}`);
  if (changes.some((c) => c.action !== 'skipped') || errors.length) recordAudit('install-update', { trigger: 'schedule', changes, errors });
  return { updated: changes.filter((c) => c.action === 'updated').length, removed: changes.filter((c) => c.action === 'removed').length, errors: errors.length };
}

async function jobCanaryMonitor({ log, config }) {
  const { runCanaryMonitor } = await import('./canary.mjs');
  return runCanaryMonitor({ log, config });
}

/**
 * The order the pipeline actually runs in, for a reader who has never seen it. `stage` is the
 * position; `standing` marks a job that is NOT part of that chain but runs on its own cadence.
 *
 * Worth stating because the grid on the Schedules tab gives no hint of it: enabling `cluster`
 * achieves nothing until `capture-ingest` has labelled some sessions, and `author` achieves nothing
 * until `cluster` has proposed a candidate. A job enabled out of order looks configured and does
 * nothing, which is indistinguishable from a broken one.
 *
 * `spends` is the money flag. Only `author` makes model calls; everything else is free. The Tier-3
 * runs that cost the most are deliberately absent from this list entirely — nothing schedules them.
 */
export const PIPELINE = {
  'capture-ingest': { stage: 1, spends: false },
  cluster: { stage: 2, spends: false },
  author: { stage: 3, spends: true },
  gate: { stage: 4, spends: false },
  'canary-monitor': { stage: 5, spends: false },
  'library-eval': { standing: true, spends: false },
  // The one scheduled job that starts Tier-3 runs. It spends nothing until a monthly run cap is set.
  'tier3-watch': { standing: true, spends: true },
  'install-update': { standing: true, spends: false },
  // Proposes archiving stale skills and consolidating overlapping ones. Never removes anything.
  'library-lifecycle': { standing: true, spends: false },
};

/** The human-facing stage summary, in order. Rendered above the job cards. */
export const PIPELINE_STAGES = [
  { n: 1, job: 'capture-ingest', title: 'Collect sessions', blurb: 'Recorded agent sessions are read in and marked as a success or a failure.' },
  { n: 2, job: 'cluster', title: 'Find repeated work', blurb: 'Work that keeps coming up with no skill to cover it becomes a candidate for a new skill.' },
  { n: 3, job: 'author', title: 'Draft the skill', blurb: 'A model writes a draft skill for each candidate. This is the stage that costs money.' },
  { n: 4, job: 'gate', title: 'Re-check drafts', blurb: 'Drafts waiting for a person are checked again for structure and safety.' },
  { n: 5, job: null, title: 'Human review', blurb: 'A person approves or rejects each draft. Nothing goes live without this step.' },
  { n: 6, job: 'canary-monitor', title: 'Watch after merge', blurb: 'Once a skill is merged, the app tracks how the sessions that use it turn out and flags a drop for a person.' },
];

/**
 * What each job actually does, in one or two sentences.
 *
 * Kept HERE, beside the handlers, rather than in the web layer: a description that lives next to
 * the UI drifts from the code the first time a handler changes, and a stale description of an
 * automated job is worse than none — it tells the reader a job is doing something it stopped doing.
 * `does` is the plain statement; `note` carries the caveat a reader needs before enabling it.
 * `label` is what a READER sees — one-word job ids like `cluster` and `gate` name the mechanism
 * and not the outcome, which tells somebody deciding whether to enable a job nothing at all. The
 * id stays the identity: it is what the logs, the audit trail, `runJob()` and the CLI all use, so
 * the UI shows the label with the id beside it rather than replacing one with the other.
 */
export const JOB_DESCRIPTIONS = {
  'capture-ingest': {
    label: 'Collect finished sessions',
    does: 'Reads the sessions of each supported agent in the folders that record, marks each one a success '
      + 'or a failure, and looks up its Jira ticket title and PR description.',
    note: 'This is the first stage. The later stages only see sessions this job has processed.',
  },
  cluster: {
    label: 'Find repeated work worth a skill',
    does: 'Groups sessions that did the same kind of task. When a successful procedure repeats and no '
      + 'skill covers it, it becomes a candidate for a new skill. When sessions that loaded a skill keep '
      + 'failing, that becomes a candidate to fix the skill.',
    note: 'It only reads. It suggests candidates and never writes a skill.',
  },
  author: {
    label: 'Draft skills for those candidates',
    does: 'Uses a model to write a SKILL.md for each candidate, runs the automatic checks on it, and '
      + 'puts it in the review queue.',
    note: 'This job costs money because it makes real model calls. What it writes is always a draft '
      + 'that waits for a person to approve it. Nothing it makes goes live by itself.',
  },
  gate: {
    label: 'Re-check drafts waiting for review',
    does: 'Runs the automatic checks again on every draft waiting for review. If the rules changed '
      + 'after a draft first passed, this catches it.',
    note: 'A draft that now fails is moved back to failed, so it does not look ready to approve.',
  },
  'library-eval': {
    label: 'Re-score every skill and flag drops',
    does: 'Scores every skill on the free checks (structure, length, safety, known bad patterns, '
      + 'whether it has tests, and overlap with other skills\' descriptions) and compares the result '
      + 'with the last run. Anything that got worse is recorded. A skill can pass on the day someone '
      + 'tests it and slip later, and this is the job that notices.',
    note: 'A passing run means nothing static regressed: none of the free checks got worse. It does '
      + 'not tell you whether a skill helps, because it does not re-run the empirical tests (real agent '
      + 'runs that cost money and take minutes each). Every run lists the skills still owed those '
      + 'tests, either never measured or measured before the skill was last edited. An out-of-date '
      + 'result is expected and is not counted as a regression.',
  },
  'tier3-watch': {
    label: 'Refresh stale test results',
    does: 'Finds skills whose live test results are missing or were measured on an older version of '
      + 'the skill or its contract. These are the runs that check whether a skill helps with its own '
      + 'task (lift) and whether it hurts other work (regression). It queues new runs, most-used '
      + 'skills first.',
    note: 'This job costs money because it starts real agent runs. It queues nothing until '
      + 'evaluation.schedule.monthlyInvocations is set above 0, and it never starts more runs in a '
      + 'calendar month than that number. Its runs share the queue with runs you start by hand and '
      + 'are marked as scheduled.',
  },
  'install-update': {
    label: 'Keep installed skills, mods, workflows and MCPs current',
    does: 'Compares each skill, mod and workflow installed on this machine with its source, and copies '
      + 'the newer version into every harness (such as Claude Code or Kiro) or repo where it is installed. '
      + 'If something was removed from the source, its installed copy is removed too. An MCP server whose '
      + 'address changed is pointed at the new one in each harness the hub registered it with.',
    note: 'It only updates what you chose to install. It never installs anything new and never replaces '
      + 'a copy that came from another source. Mods update through the claude CLI and take effect after '
      + 'a restart.',
  },
  'canary-monitor': {
    label: 'Watch merged skills for new failures',
    does: 'Checks GitHub for the PR of each approved skill and marks it merged or failed once the PR is '
      + 'merged or closed. Then, for every merged skill, it looks at the sessions since the merge that '
      + 'actually used it and scores how they went.',
    note: 'If a skill starts failing, this flags it and opens a fix candidate for a person to review. '
      + 'It never reverts a skill by itself. A skill used too few times since its merge is reported '
      + 'as insufficient_data, not as a pass.',
  },
};

JOB_DESCRIPTIONS['library-lifecycle'] = {
  label: 'Propose retiring unused skills and merging overlapping ones',
  does: 'Checks every skill for real use. A skill with no real fire in the stale window (30 days by default) '
    + 'gets an archive proposal, and groups of skills that overlap get a consolidate proposal. It also '
    + 'withdraws an open proposal when its skill is used again or becomes exempt.',
  note: 'It only proposes and never archives, moves or deletes anything. A person accepts a proposal, and '
    + 'archiving moves the skill into the archive folder through a PR that can be reverted. Usage is seen '
    + 'in recorded sessions only, so a skill used in projects the hub doesn\'t record can look stale. '
    + 'Off by default.',
};

export const JOB_HANDLERS = {
  'library-lifecycle': jobLibraryLifecycle,
  'tier3-watch': jobTier3Watch,
  'capture-ingest': jobCaptureIngest,
  cluster: jobCluster,
  author: jobAuthor,
  gate: jobGate,
  'library-eval': jobLibraryEval,
  'canary-monitor': jobCanaryMonitor,
  'install-update': jobInstallUpdate,
};

export function loadSchedules(config = getConfig()) {
  const stored = readJson(SCHEDULES_PATH) ?? {};
  // MERGE rather than "stored wins outright". schedules.json is written the first time anything
  // touches a schedule, so an install that predates a newly added job would never see that job at
  // all — it would be missing from the Schedules tab, and updateSchedule would throw `unknown job`
  // the moment runJob tried to record its outcome. Stored values still win for jobs it knows.
  const merged = {};
  for (const [name, cfg] of Object.entries(config.scheduler.jobs)) {
    merged[name] = stored[name] ?? { enabled: cfg.enabled, cron: cfg.cron, lastRunAt: null, lastStatus: null };
  }
  // A job removed from config but still in the stored file is kept, so its history stays visible
  // rather than silently disappearing.
  for (const [name, entry] of Object.entries(stored)) if (!(name in merged)) merged[name] = entry;
  return merged;
}

export function saveSchedules(schedules) {
  writeJsonAtomic(SCHEDULES_PATH, schedules);
}

export function updateSchedule(job, patch) {
  const schedules = loadSchedules();
  if (!(job in schedules)) throw new Error(`unknown job: ${job}`);
  schedules[job] = { ...schedules[job], ...patch };
  saveSchedules(schedules);
  return schedules[job];
}

export function newRunId(job) {
  return `${job}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
}

/**
 * Run one job now (used by both the tick loop and a manual "Run now" API call). `opts.onLog`,
 * if given, is called with (runId, line) for every log line — the web layer wires this to SSE.
 * `opts.runId`: pass a pre-generated id (via newRunId()) when the caller needs to know the run's
 * id BEFORE it completes — e.g. the HTTP route that returns 202 with a runId to stream from,
 * while this promise is still running.
 */
/**
 * METASKILLS_IN_CONTAINER (same parse as lib/config.mjs, which turns the job off by default): a
 * container has no host harness folders to copy skills into, so `install-update` never runs there,
 * even when a stored schedules.json entry or an explicit config enables it.
 */
export function inContainer(env = process.env) {
  const v = String(env.METASKILLS_IN_CONTAINER ?? '').trim().toLowerCase();
  return Boolean(v) && v !== '0' && v !== 'false';
}

let containerSkipLogged = false;
/** Test hook: forget that the container skip was already logged. */
export function resetContainerSkipLog() { containerSkipLogged = false; }

export async function runJob(jobName, opts = {}) {
  const handler = JOB_HANDLERS[jobName];
  if (!handler) throw new Error(`unknown job: ${jobName}`);
  if (jobName === 'install-update' && inContainer(opts.env ?? process.env)) {
    if (!containerSkipLogged) {
      containerSkipLogged = true;
      logger.info('job.skipped', { job: jobName, reason: 'container', note: 'install-update is not run in the container: it copies skills into host harness folders' });
    }
    return { skipped: true, reason: 'container', runId: opts.runId ?? null };
  }
  const config = opts.config ?? getConfig();
  const trigger = opts.trigger ?? 'manual';

  let lock;
  try {
    lock = acquireLock(jobName);
  } catch (err) {
    if (err instanceof LockHeldError) {
      recordAudit('job-skipped-locked', { job: jobName, trigger });
      return { skipped: true, reason: 'locked', runId: opts.runId ?? null };
    }
    throw err;
  }

  const runId = opts.runId ?? newRunId(jobName);
  const startedAt = new Date().toISOString();
  writeJsonAtomic(runPath(runId), { runId, job: jobName, status: 'running', trigger, startedAt });

  const log = (line) => {
    appendLine(runLogPath(runId), line);
    opts.onLog?.(runId, line);
  };
  log(`[${startedAt}] starting "${jobName}" (trigger: ${trigger})`);

  let record;
  try {
    const result = await handler({ log, config });
    record = { runId, job: jobName, status: 'success', trigger, startedAt, endedAt: new Date().toISOString(), result };
  } catch (err) {
    log(`error: ${err.message}`);
    // The per-run log file records it too, but that file is only found by someone who already knows
    // a run happened. An unattended job that dies at 07:00 needs to be findable without that.
    logger.error('job.failed', { job: jobName, runId, trigger, error: err });
    record = { runId, job: jobName, status: 'failed', trigger, startedAt, endedAt: new Date().toISOString(), error: err.message };
  } finally {
    lock.release();
  }

  writeJsonAtomic(runPath(runId), record);
  appendLine(RUNS_LOG_PATH, record);
  updateSchedule(jobName, { lastRunAt: record.endedAt, lastStatus: record.status });
  // Logged AFTER the schedule is updated, deliberately. Everything that observes a job — the
  // Schedules page, the next tick, a test — reads `lastRunAt`, so anything sitting between the job
  // finishing and that write is pure added latency on the state everyone waits for. Logging must
  // never be on that path.
  if (record.status === 'success') logger.info('job.finished', { job: jobName, runId, trigger, result: record.result });
  return record;
}

export function listRuns({ job, limit = 50 } = {}) {
  const entries = listDir(RUNS_DIR)
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => readJson(`${RUNS_DIR}/${e.name}`))
    .filter(Boolean)
    .filter((r) => !job || r.job === job)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return entries.slice(0, limit);
}

export function getRun(runId) {
  return readJson(runPath(runId));
}

/** One tick: check every enabled job against its schedule and fire the due ones. Never awaits
 *  a job to completion — a slow job must not block the next job's due-check. */
export function tick(opts = {}) {
  const config = opts.config ?? getConfig();
  // No global scheduler switch: a job runs iff ITS schedule is enabled and due. One gate, in one
  // place, is what the Schedules tab already shows you.
  const schedules = loadSchedules(config);
  const now = opts.now ?? new Date();

  for (const [job, schedule] of Object.entries(schedules)) {
    if (!schedule.enabled) continue;
    if (!isDue(schedule.cron, schedule.lastRunAt, now)) continue;
    runJob(job, { config, trigger: 'scheduled', onLog: opts.onLog }).catch((err) => {
      recordAudit('job-tick-error', { job, error: err.message });
    });
  }
}

/**
 * Collect sessions once when the hub starts, because the hub is often off when the schedule is due.
 * Only when a folder records, and not when the job is switched off on the Schedules tab. Returns the
 * run, or null when there was nothing to start.
 */
export async function ingestOnStart(opts = {}) {
  const config = opts.config ?? getConfig();
  if (!loadSchedules(config)['capture-ingest']?.enabled) return null;
  const { captureFolders } = await import('./capture/folders.mjs');
  if (!captureFolders().some((f) => f.record)) return null;
  return runJob('capture-ingest', { ...opts, config, trigger: 'startup' });
}

export function startScheduler(opts = {}) {
  const config = opts.config ?? getConfig();
  const intervalMs = (config.scheduler.tickIntervalSeconds || 60) * 1000;
  tick(opts);
  const handle = setInterval(() => tick(opts), intervalMs);
  return { stop: () => clearInterval(handle) };
}

/**
 * Owns the tick loop for the server process. The loop ALWAYS runs — there is no global scheduler
 * switch — because each job already has its own enable flag on the Schedules tab, and a second
 * gate on top of that is what made a fully-configured set of schedules do nothing.
 *
 * sync() is idempotent so callers can invoke it freely; stop() exists for tests and shutdown.
 */
export function createSchedulerSupervisor(opts = {}) {
  let handle = null;
  return {
    sync() {
      if (!handle) handle = startScheduler(opts);
      return true;
    },
    get running() { return Boolean(handle); },
    stop() { if (handle) { handle.stop(); handle = null; } },
  };
}
