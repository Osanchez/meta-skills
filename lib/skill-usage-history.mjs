/**
 * skill-usage-history.mjs — every time a skill was actually used, and in which session.
 *
 * The usage COUNT (skill-usage.mjs) says "used in 4 of 99 sessions"; this says which four, when,
 * what the person had asked at that point, and what the agent did around the call. A skill call is
 * a step (skillCallsInStep: the Skill tool, `openskills read`, or reading an installed SKILL.md),
 * so it maps to its session and to the user turn it happened under.
 *
 * Read over the same folded, real-session corpus as the counts: subagent sessions are part of their
 * parent (a call inside a subagent is marked so), and the pipeline's own eval runs are left out and
 * counted — a skill loaded only by its own evaluation is not a skill in use.
 */

import { loadFinalizedSessions } from './cluster.mjs';
import { partitionRealSessions } from './session-provenance.mjs';
import { skillCallsInStep } from './context-signals.mjs';

const ASK_MAX = 400;
const CONTEXT = 3; // steps shown before and after the call

/** The user turn a step belongs to: the one whose runs contain it, else the last one that started before it. */
function turnFor(session, i) {
  const turns = Array.isArray(session.turns) ? session.turns : [];
  const inRun = turns.find((t) => (t.stepRuns ?? []).some(([a, b]) => i >= a && i <= b));
  if (inRun) return inRun;
  let best = null;
  for (const t of turns) if (t.stepStart != null && t.stepStart <= i && (!best || t.stepStart >= best.stepStart)) best = t;
  return best;
}

/** One step as a short line for the context strip. Never a whole file's content. */
function stepLine(step) {
  const input = step?.tool_input ?? {};
  const text = input.command ?? input.file_path ?? input.skill ?? input.pattern ?? input.description ?? '';
  return { tool: step?.tool_name ?? '?', text: String(text).split('\n')[0].slice(0, 160) };
}

/**
 * @returns {{ events: Array, observedSessions: number, evalRunsExcluded: number }}
 *   events newest first: { sessionId, source, repoName, title, ticket, at, via, ask, subagent,
 *   stepIndex, context: [{ tool, text, call }] }
 */
export async function skillUsageHistory(name, { sessions = null } = {}) {
  const all = sessions ?? await loadFinalizedSessions();
  const { real, excluded } = partitionRealSessions(all);
  const events = [];
  for (const s of real) {
    const steps = s.steps ?? [];
    steps.forEach((step, i) => {
      const calls = skillCallsInStep(step).filter((c) => c.skill === name);
      if (!calls.length) return;
      const turn = turnFor(s, i);
      const at = turn?.ms ? new Date(turn.ms).toISOString() : (step.ts ?? s.startedAt ?? s.finalizedAt ?? null);
      const from = Math.max(0, i - CONTEXT);
      const to = Math.min(steps.length - 1, i + CONTEXT);
      events.push({
        sessionId: s.sessionId,
        source: s.source ?? 'claude',
        repoName: s.repoName ?? null,
        title: s.title ?? null,
        ticket: s.ticket ?? null,
        at,
        via: calls[0].via,
        ask: turn?.ask ? String(turn.ask).slice(0, ASK_MAX) : (s.prompt ? String(s.prompt).slice(0, ASK_MAX) : null),
        subagent: Boolean(step.subagentOf),
        stepIndex: i,
        stepCount: steps.length,
        context: steps.slice(from, to + 1).map((st, k) => ({ ...stepLine(st), call: from + k === i })),
      });
    });
  }
  events.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
  return { events, observedSessions: real.length, evalRunsExcluded: excluded.length };
}

/**
 * Per-skill summary for the library list: distinct real sessions that loaded the skill, and the time
 * of its newest call. The time comes from the user turn the call ran under, like the events above —
 * a session's finalize time moves when a session is re-finalized or backfilled, a turn's does not.
 * @returns {{ bySkill: Record<string, { sessions: number, lastUsedAt: string|null }>, observedSessions: number }}
 */
export async function skillUsageSummary({ sessions = null } = {}) {
  const all = sessions ?? await loadFinalizedSessions();
  const { real } = partitionRealSessions(all);
  const bySkill = {};
  for (const s of real) {
    const seen = new Set();
    (s.steps ?? []).forEach((step, i) => {
      for (const { skill } of skillCallsInStep(step)) {
        const u = (bySkill[skill] ??= { sessions: 0, lastUsedAt: null });
        if (!seen.has(skill)) { seen.add(skill); u.sessions += 1; }
        const turn = turnFor(s, i);
        const at = turn?.ms ? new Date(turn.ms).toISOString() : (step.ts ?? s.startedAt ?? s.finalizedAt ?? null);
        if (at && (!u.lastUsedAt || at > u.lastUsedAt)) u.lastUsedAt = at;
      }
    });
  }
  return { bySkill, observedSessions: real.length };
}
