/**
 * cluster.mjs — group finalized sessions into authoring candidates (recurring SUCCESSFUL
 * procedure, no covering skill) and heal candidates (a recurring FAILURE shape).
 *
 * Session-based clustering is primary and self-sufficient here. The shape key is deliberately
 * coarse — (repoName, the set of distinct tools used), i.e. "recurring work of the same kind, in
 * the same repo" — because it must work for sessions that never called the context MCP at all.
 *
 * When a session DID call the MCP, its `context_resolve` / `context_read_item` calls were
 * captured as ordinary tool steps, so `context-signals.mjs` can read the offered doc pointers
 * straight out of the cluster's own sessions. That is a real join on sessionId, not the
 * best-effort repoName match this used to do against a separate signal log.
 */

import { getConfig } from './config.mjs';
import { listSessions } from './session-store/index.mjs';
import { foldSubagents } from './subagents.mjs';
import { skillsUsedInSession } from './context-signals.mjs';
import { partitionRealSessions } from './session-provenance.mjs';

/** Async: reads through session-store/index.mjs, whose backend (filesystem by default,
 *  DynamoDB if configured) may do real I/O — see that module for the "same shape, either
 *  backend" contract this relies on. */
/** Every finalized session, with subagent sessions folded into their parent (lib/subagents.mjs).
 *  A read model: never save a record from here — use listSessions/getSession to write. */
export async function loadFinalizedSessions() {
  return foldSubagents(await listSessions());
}

/** "Same kind of work, same repo" — a session shape, not a task taxonomy. */
export function shapeKey(session) {
  const repoName = session.repoName || 'unknown-repo';
  const toolNames = [...new Set((session.steps || []).map((s) => s.tool_name))].sort().join('+');
  return `${repoName}::${toolNames || 'no-tools'}`;
}

function withinWindow(session, windowDays) {
  const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  return new Date(session.finalizedAt).getTime() >= cutoff;
}

function groupBy(sessions, keyFn) {
  const groups = new Map();
  for (const s of sessions) {
    const key = keyFn(s);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  return groups;
}

/**
 * EVERY shape-group in the window, threshold or not, each flagged with whether it meets
 * `minOccurrences`.
 *
 * Split out from `detectAuthoringCandidates` because the groups and the threshold are different
 * facts, and only the automatic path needs both. Measured on a real single-developer install: 4
 * successful sessions across 4 distinct shapes, none reaching 3 occurrences — so the automatic path
 * correctly proposes nothing, while there are still four perfectly real clusters sitting there. A
 * human authoring from one of those is overriding an occurrence count with judgement, not inventing
 * a cluster.
 */
export async function detectAuthoringGroups(sessions, config = getConfig()) {
  const { minOccurrences, windowDays } = config.clustering.authoring;
  // Tier-3 eval worktrees are captured like any other session. Learning from them closes a loop in
  // which measuring the library is evidence for growing it — see session-provenance.mjs.
  const { real, excluded } = partitionRealSessions(sessions);
  // Every real session counts, whatever its outcome label: work is worth learning from whether or
  // not a PR merged or a test ran inside the session. Subagents are already folded into their parent.
  const recent = real.filter((s) => withinWindow(s, windowDays));
  const groups = groupBy(recent, shapeKey);

  const out = [];
  for (const [key, group] of groups) {
    out.push({
      clusterId: `authoring::${key}`,
      kind: 'authoring',
      shapeKey: key,
      repoName: group[0].repoName || 'unknown-repo',
      sessionIds: group.map((s) => s.sessionId),
      occurrences: group.length,
      meetsThreshold: group.length >= minOccurrences,
      minOccurrences,
    });
  }
  const sorted = out.sort((a, b) => b.occurrences - a.occurrences || a.shapeKey.localeCompare(b.shapeKey));
  // Carried on the array rather than dropped: a corpus that silently shrank is indistinguishable
  // from a capture that stopped working.
  Object.defineProperty(sorted, 'excludedEvalRuns', { value: excluded.length, enumerable: false });
  return sorted;
}

/** Recurring SUCCESSFUL shape with no existing cluster yet — the raw material an author drafts
 *  a NEW (or revised) skill from. The automatic path: threshold-passing groups only. */
export async function detectAuthoringCandidates(sessions, config = getConfig()) {
  // Derived from the same function the UI reads, so the automatic and manual paths can never
  // disagree about what a cluster IS — only about which ones qualify unattended.
  return (await detectAuthoringGroups(sessions, config)).filter((g) => g.meetsThreshold);
}

/**
 * Recurring FAILURE shape — a heal candidate. Still correlational, not causal: `skillsUsed` now
 * records which skills were actually in play (observed from `Skill` tool calls and
 * `openskills read`), but "was loaded during a failing session" is not "caused the failure".
 * The review UI must present this as "recurring failures in X", not "skill Y is broken" — a
 * human decides whether an existing skill is actually the culprit.
 */
export function detectHealCandidates(sessions, config = getConfig()) {
  const { minFailures, windowDays } = config.clustering.heal;
  const { real } = partitionRealSessions(sessions);
  const failed = real.filter((s) => s.outcome === 'failure' && withinWindow(s, windowDays));
  const groups = groupBy(failed, shapeKey);

  const out = [];
  for (const [key, group] of groups) {
    if (group.length < minFailures) continue;
    out.push({
      clusterId: `heal::${key}`,
      kind: 'heal',
      shapeKey: key,
      repoName: group[0].repoName || 'unknown-repo',
      sessionIds: group.map((s) => s.sessionId),
      occurrences: group.length,
      skillsUsed: [...new Set(group.flatMap((s) => [...skillsUsedInSession(s)]))].sort(),
    });
  }
  return out.sort((a, b) => b.occurrences - a.occurrences);
}
