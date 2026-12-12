/**
 * skill-revisions.mjs — pure, derived view of a skill's revision history. A "revision" is a merged
 * candidate (the pipeline's only way to change a skill); hand edits outside the pipeline are not
 * visible here (documented limitation). Nothing is stored: every number is recomputed from candidates
 * and sessions, so replaying the same events never double-counts.
 */

import { skillsUsedInSession } from './context-signals.mjs';

function ms(iso) {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : t;
}

/**
 * Merged candidates of `skillName` ordered by mergedAt (ties by id), numbered 1..N. Each carries its
 * window [from, to): from = its mergedAt, to = the next revision's mergedAt (null = still open).
 */
export function revisionsFor(skillName, candidates) {
  const merged = (candidates ?? [])
    .filter((c) => c && c.skillName === skillName && c.status === 'merged' && ms(c.mergedAt) != null)
    .sort((a, b) => (ms(a.mergedAt) - ms(b.mergedAt)) || String(a.id ?? '').localeCompare(String(b.id ?? '')));
  return merged.map((c, i) => ({
    skillName,
    candidateId: c.id ?? null,
    generation: i + 1,
    of: merged.length,
    mergedAt: c.mergedAt,
    from: c.mergedAt,
    to: merged[i + 1]?.mergedAt ?? null,
  }));
}

/** True when the session's finalizedAt falls in [from, to). */
export function inWindow(session, from, to) {
  const t = ms(session?.finalizedAt);
  if (t == null) return false;
  const f = ms(from);
  if (f != null && t < f) return false;
  const e = ms(to);
  return !(e != null && t >= e);
}

/**
 * Per revision: sessions inside its window that invoked the skill. Sessions are deduped by
 * sessionId so a replayed/duplicated event list is counted once.
 */
export function reuseAfter(revisions, sessions) {
  const seen = new Set();
  const unique = [];
  for (const s of sessions ?? []) {
    const key = s?.sessionId;
    if (key != null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    unique.push(s);
  }
  return (revisions ?? []).map((rev) => {
    const used = unique
      .filter((s) => inWindow(s, rev.from, rev.to) && skillsUsedInSession(s).has(rev.skillName))
      .map((s) => s.finalizedAt)
      .sort((a, b) => ms(a) - ms(b));
    return {
      generation: rev.generation,
      invocations: used.length,
      firstReuseAt: used[0] ?? null,
      lastReuseAt: used[used.length - 1] ?? null,
    };
  });
}
