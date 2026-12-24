/**
 * pipeline-summary.mjs — a plain-language readout of what the pipeline's last run produced, and
 * WHY the review queue is (or is not) empty.
 *
 * The pipeline is a funnel: captured sessions → clustered candidates → authored drafts → gated →
 * awaiting review. Each scheduler job records a structured `result`, so the funnel and the reason
 * it drained to zero are both derivable — no guessing. This exists because "no candidates yet" told
 * the user nothing; the interesting information is exactly where and why the funnel stopped.
 */

import { listRuns } from './scheduler.mjs';
import { listCandidates } from './candidates.mjs';
import { getConfig } from './config.mjs';
import { listSessions } from './session-store/index.mjs';
import { getAdapter } from './capture/registry.mjs';
import { partitionRealSessions, describeExclusion } from './session-provenance.mjs';

function latest(job) {
  return listRuns({ job, limit: 1 })[0] || null;
}

/** The funnel stages, each with the last run of the job that feeds it and the count it produced. */
export async function pipelineSummary(config = getConfig()) {
  const capture = latest('capture-ingest');
  const cluster = latest('cluster');
  const author = latest('author');
  const gate = latest('gate');

  const byStatus = {};
  for (const c of listCandidates()) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
  const awaiting = byStatus.awaiting_review || 0;

  const minOcc = config.clustering?.authoring?.minOccurrences ?? 3;
  const windowDays = config.clustering?.authoring?.windowDays ?? 30;

  const captured = capture?.result?.processed ?? 0;
  const byAgent = Object.entries(capture?.result?.captured ?? {}).map(([id, n]) => `${n} from ${getAdapter(id)?.label ?? id}`);
  const subagents = capture?.result?.subagents ?? 0;
  const clustersAuthoring = cluster?.result?.authoring ?? 0;
  const clustersHeal = cluster?.result?.heal ?? 0;
  const candidatesCreated = cluster?.result?.created ?? 0;
  // Clusters the PRE-author gates refused. Reported on the funnel because "nothing recurred" and
  // "things recurred and every one of them was refused" are completely different states that
  // otherwise both render as an empty queue.
  const refusedByPreAuthorGates = cluster?.result?.refusedByPreAuthorGates ?? 0;
  const authored = author?.result?.succeeded ?? 0;
  const authorAttempted = author?.result?.attempted ?? 0;
  const authorFailed = author?.result?.failed ?? 0;

  const stages = [
    { key: 'capture', label: 'Captured', job: 'capture-ingest', value: captured,
      // Outcome labels are no longer shown: clustering does not read them (every real session counts).
      sub: [...(byAgent.length ? byAgent : ['nothing new']), `${subagents} subagent session(s) joined to their parent`].join(' · '), lastRun: capture },
    { key: 'cluster', label: 'Clustered', job: 'cluster', value: clustersAuthoring + clustersHeal,
      sub: `${clustersAuthoring} authoring · ${clustersHeal} heal → ${candidatesCreated} new`
        + (refusedByPreAuthorGates ? ` · ${refusedByPreAuthorGates} stopped by pre-author checks` : ''), lastRun: cluster },
    { key: 'author', label: 'Authored', job: 'author', value: authored,
      sub: `${authorAttempted} attempted · ${authorFailed} failed`, lastRun: author },
    { key: 'review', label: 'Awaiting review', job: null, value: awaiting,
      sub: awaiting ? 'ready for you' : 'none pending', lastRun: null },
  ];

  // How much of the corpus detection is not allowed to learn from. Reported on the funnel because a
  // capture count that includes the pipeline's own eval runs overstates how much real work was seen.
  const { excluded } = partitionRealSessions(await listSessions());

  return { stages, excludedEvalRuns: excluded.length, excludedNote: describeExclusion(excluded), candidatesByStatus: byStatus, diagnosis: diagnose({
    awaiting, captured, clustersAuthoring, candidatesCreated, authored, authorAttempted, authorFailed, minOcc, windowDays,
    refusedByPreAuthorGates,
    ranAt: cluster?.startedAt || capture?.startedAt || null,
  }) };
}

/**
 * The headline story. Walks the funnel from the end and stops at the first place it explains the
 * current state, so the message names the ACTUAL blocker rather than a generic "no candidates".
 */
function diagnose(f) {
  if (f.awaiting > 0) {
    return { level: 'ready', headline: `${f.awaiting} skill${f.awaiting > 1 ? 's' : ''} awaiting your review`,
      detail: 'They are listed below. Approve one to record your decision, or reject it with a reason.' };
  }
  if (f.authorAttempted > 0 && f.authored === 0) {
    return { level: 'warn', headline: 'The last drafting run produced nothing to review',
      detail: `${f.authorAttempted} draft(s) were attempted and ${f.authorFailed} failed while drafting or at the checks. See the author job log.` };
  }
  if (f.candidatesCreated > 0 && f.authored === 0) {
    return { level: 'info', headline: `${f.candidatesCreated} group(s) found, not drafted yet`,
      detail: 'The cluster job found repeated work that could become skills. The author job has not drafted them yet.' };
  }
  // (A "none were confirmed successful" diagnosis lived here. Clustering no longer reads the
  // outcome label, so a run with zero successes is not a reason for an empty queue.)
  if (f.refusedByPreAuthorGates > 0 && f.candidatesCreated === 0) {
    return { level: 'info', headline: `${f.refusedByPreAuthorGates} group(s) stopped before drafting`,
      detail: 'Repeated work was found, and the pre-author checks stopped every group. No model call was '
        + 'made and no draft was created. The cluster job log names the check that stopped each one: '
        + 'too few sessions, too few days, not eligible, too trivial, sessions that asked for different '
        + 'things, or too close to an existing skill. To draft one anyway, give a written reason on the '
        + 'Clusters tab. It is saved on the draft and in the audit log.' };
  }
  if (f.captured > 0 && f.clustersAuthoring === 0) {
    return { level: 'info', headline: `No kind of work has come up ${f.minOcc} times yet`,
      detail: `Sessions were recorded, but no kind of work in one repo came up ${f.minOcc} times within ${f.windowDays} days. Work has to repeat that often before it is worth a skill. The queue fills as real work repeats.` };
  }
  if (f.captured === 0) {
    return { level: 'info', headline: 'No new sessions in the last import',
      detail: 'The hub found nothing new in the projects it records, so there was nothing to group. Projects the hub doesn\'t record do not show up. The queue fills as more work is recorded.' };
  }
  return { level: 'info', headline: 'Nothing awaiting review',
    detail: 'The pipeline ran and found nothing new to draft this time.' };
}
