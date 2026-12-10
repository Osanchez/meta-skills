/**
 * subagents.mjs — read a subagent session as part of the session that launched it.
 *
 * Claude Code already works this way: a subagent's tool calls fire the parent's hooks under the
 * parent's session id, so its steps sit inside the parent record, between the parent's own turns.
 * Kiro writes each subagent as a separate transcript, so it arrives as its own session — a
 * pre-push review with no ticket work around it, clustered (and judged) as if someone had started
 * it on its own. kiro/import.mjs stamps each child with `parentSessionId` and the parent step it was
 * launched after; this module splices the child's steps in at that point, the Claude shape.
 *
 * READ MODEL ONLY. The stored records are never changed: a folded parent must never be saved,
 * or the child's steps would be duplicated into it on every later fold. Callers that write
 * (backfill, rescrub, labelling) read with listSessions/getSession, not loadFinalizedSessions.
 *
 * Folded steps carry `subagentOf: <child session id>`. They are NOT added to any of the parent's
 * `turns[].stepRuns` — the user did not type them — which is also how Claude subagent steps look.
 */

/** Map an old parent index to its index after `k` steps were inserted AFTER position `at`. */
function shift(i, at, k) {
  return i > at ? i + k : i;
}

/** Remap inclusive [a, b] runs, splitting any run that spans the insertion so the inserted
 *  (subagent) steps stay outside it. */
function remapRuns(runs, at, k) {
  const out = [];
  for (const [a, b] of runs) {
    if (a <= at && b > at) out.push([a, at], [at + 1 + k, b + k]);
    else out.push([shift(a, at, k), shift(b, at, k)]);
  }
  return out;
}

function remapTurns(turns, at, k) {
  if (!Array.isArray(turns) || k === 0) return turns;
  return turns.map((t) => {
    if (!Array.isArray(t.stepRuns)) return t;
    const stepRuns = remapRuns(t.stepRuns, at, k);
    return {
      ...t,
      stepRuns,
      stepStart: stepRuns.length ? stepRuns[0][0] : t.stepStart,
      stepEnd: stepRuns.length ? stepRuns[stepRuns.length - 1][1] : t.stepEnd,
    };
  });
}

/** Insert `child`'s steps into `parent` after its anchor step (end when absent or not found). */
function spliceChild(parent, child) {
  const steps = parent.steps || [];
  const idx = child.parentAnchorToolUseId
    ? steps.findIndex((s) => s.tool_use_id === child.parentAnchorToolUseId)
    : -1;
  // Anchor null = launched before any folded step; not found = link is stale. Both are stated
  // positions, not guesses: null goes first, a missing anchor goes last.
  const at = child.parentAnchorToolUseId == null ? -1 : (idx >= 0 ? idx : steps.length - 1);
  const inserted = (child.steps || []).map((s) => ({ ...s, subagentOf: s.subagentOf ?? child.sessionId }));
  return {
    ...parent,
    steps: [...steps.slice(0, at + 1), ...inserted, ...steps.slice(at + 1)],
    stepCount: steps.length + inserted.length,
    turns: remapTurns(parent.turns, at, inserted.length),
    endedAt: [parent.endedAt, child.endedAt].filter(Boolean).sort().pop() ?? parent.endedAt,
    subagentSessionIds: [...(parent.subagentSessionIds || []), child.sessionId, ...(child.subagentSessionIds || [])],
  };
}

/**
 * Fold every child whose parent is present into that parent, deepest first (a subagent that
 * launched its own subagent is folded before it is folded upward). A child whose parent is not
 * in the list stays a session of its own, with its link intact, rather than disappearing.
 */
export function foldSubagents(sessions) {
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const childrenOf = new Map();
  for (const s of sessions) {
    if (!s.parentSessionId || s.parentSessionId === s.sessionId || !byId.has(s.parentSessionId)) continue;
    childrenOf.set(s.parentSessionId, [...(childrenOf.get(s.parentSessionId) || []), s.sessionId]);
  }
  if (childrenOf.size === 0) return sessions;

  const folded = new Map();
  const visiting = new Set();
  const resolve = (id) => {
    if (folded.has(id)) return folded.get(id);
    if (visiting.has(id)) return byId.get(id); // a link cycle: stop, never loop
    visiting.add(id);
    let rec = byId.get(id);
    for (const childId of childrenOf.get(id) || []) rec = spliceChild(rec, resolve(childId));
    visiting.delete(id);
    folded.set(id, rec);
    return rec;
  };

  const absorbed = new Set([...childrenOf.values()].flat());
  return sessions.filter((s) => !absorbed.has(s.sessionId)).map((s) => resolve(s.sessionId));
}
