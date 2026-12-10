/**
 * skill-trace.mjs — attribute the commands a skill actually drove, by MOTIF WINDOW.
 *
 * Answers "which commands ran because of this skill?" — the thing a whole-session grep cannot, and
 * the thing you need to author a trajectory contract from a real run instead of by hand.
 *
 * The unit is the procedure WINDOW the skill fired in, not the session (`segmentSession` cuts a
 * session into windows at real boundaries — a human turn, an idle gap, a handoff). The skill's fire
 * is an observable step (a `Skill` call or an `openskills read <name>` bash command); the commands
 * attributable to it are the ones in its window FROM the fire onward.
 *
 * This is a HEURISTIC, and the ranking says so per candidate:
 *   - `clean`  the fire's window ran exactly ONE skill (this one) and was not marked oversized —
 *              a single-purpose procedure whose commands are safely attributable.
 *   - otherwise the window mixed skills or had no internal boundary; the commands are reported but
 *     flagged, never presented as clean attribution.
 * Auto-loaded skills (Claude Code loads from a description with no `Skill` step) are invisible here —
 * only an observable fire can be attributed. That is the same limit skill-usage carries.
 */

import { segmentSession } from './motifs.mjs';
import { partitionRealSessions } from './session-provenance.mjs';
import { enrichSessionCached } from './transcript-turns.mjs';

/** Step indices at which `skillName` fired: a `Skill` call, or an `openskills read <name>` command. */
function fireSteps(steps, skillName) {
  const hits = [];
  const re = new RegExp(`openskills\\s+read\\s+${skillName.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'i');
  steps.forEach((s, i) => {
    if (s.tool_name === 'Skill' && s.tool_input?.skill === skillName) hits.push(i);
    else if (typeof s.tool_input?.command === 'string' && re.test(s.tool_input.command)) hits.push(i);
  });
  return hits;
}

/** Every distinct skill observed firing within a step range — used to judge whether a window is
 *  single-purpose. */
function skillsInRange(steps, start, end) {
  const found = new Set();
  const re = /openskills\s+read\s+([a-z0-9][a-z0-9-]*)/gi;
  for (let i = start; i <= end && i < steps.length; i++) {
    const s = steps[i];
    if (s.tool_name === 'Skill' && s.tool_input?.skill) found.add(s.tool_input.skill);
    const cmd = s.tool_input?.command;
    if (typeof cmd === 'string') { re.lastIndex = 0; let m; while ((m = re.exec(cmd)) !== null) found.add(m[1]); }
  }
  return found;
}

/** A file-writing tool's DSL verb. Must stay in step with trajectory.mjs WRITE_VERB, or a contract
 *  that asserts a write path can never match an extracted real run (it could not, before this). */
const WRITE_DSL = { Write: 'write', MultiEdit: 'edit', Edit: 'edit', NotebookEdit: 'edit' };

/** Display caps for the pasteable trace. Scoring never reads these lines — it reads `steps`, which
 *  carry the full text and output — so a cap here can shorten what a human sees, never flip a verdict. */
const SAID_LINE_CHARS = 400;
const OUTPUT_LINES = 3;
const OUTPUT_LINE_CHARS = 200;

const oneLine = (t, max) => { const c = String(t).replace(/\s+/g, ' ').trim(); return c.length > max ? `${c.slice(0, max)}…` : c; };

function outputLines(step) {
  const r = step.tool_response;
  const raw = typeof r === 'string' ? r : [r?.stdout, r?.stderr].filter((x) => typeof x === 'string' && x).join('\n');
  return String(raw || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, OUTPUT_LINES)
    .map((l) => `< ${l.length > OUTPUT_LINE_CHARS ? `${l.slice(0, OUTPUT_LINE_CHARS)}…` : l}`);
}

/** The DSL lines for steps [from..end], each step as: what the agent SAID before it (`> text`), the
 *  action (`$ command` flattened to one line, `write: <path>` / `edit: <path>`, `tool: <Name>`), the
 *  first lines it RETURNED (`< output`), and any closing reply after it. Read-only tools (Read, Grep)
 *  are not actions and are left out, but what the agent said around them is kept. */
function traceLines(steps, from, end, skillName, enriched) {
  const lines = [`skill: ${skillName}`];
  for (let i = from; i <= end && i < steps.length; i++) {
    const s = steps[i];
    const e = enriched?.[i];
    for (const t of e?.saidBefore || []) lines.push(`> ${oneLine(t, SAID_LINE_CHARS)}`);
    if (s.tool_name !== 'Skill') {
      const cmd = s.tool_input?.command;
      const file = s.tool_input?.file_path;
      let action = null;
      if (typeof cmd === 'string' && cmd.trim()) action = `$ ${cmd.replace(/\s+/g, ' ').trim()}`;
      else if (WRITE_DSL[s.tool_name] && typeof file === 'string') action = `${WRITE_DSL[s.tool_name]}: ${file}`;
      else if (s.tool_name && !['Bash', 'Read', 'Grep', 'Glob'].includes(s.tool_name)) action = `tool: ${s.tool_name}`;
      if (action) { lines.push(action); if (action.startsWith('$ ')) lines.push(...outputLines(s)); }
    }
    for (const t of e?.saidAfter || []) lines.push(`> ${oneLine(t, SAID_LINE_CHARS)}`);
  }
  return lines;
}

/** The scorable steps for [from..end]: the live captured steps, each carrying the agent's prose from
 *  the transcript join. normaliseTranscript reads commands, writes, output AND said text from these. */
function scoredSteps(steps, from, end, enriched) {
  const out = [];
  for (let i = from; i <= end && i < steps.length; i++) {
    const e = enriched?.[i];
    out.push({ ...steps[i], saidBefore: e?.saidBefore || [], saidAfter: e?.saidAfter || [] });
  }
  return out;
}

/**
 * Candidate attributed windows for one skill across a corpus, ranked best-first.
 * Each: { sessionId, finalizedAt, windowIndex, clean, oversized, otherSkills, commandCount, trace,
 * steps, said }. `trace` is the ready-to-paste DSL from the fire onward; `steps` is the same span as
 * live steps (full output + agent text) for scoring; `said` is whether any agent text joined —
 * false means "no transcript on disk", which is not the same as "the agent said nothing".
 *
 * `opts.said` (default true) joins the agent's prose from the harness transcript. Pass false for a
 * corpus whose transcripts must not be read.
 */
export function skillTrajectories(sessions, skillName, opts = {}) {
  const joinSaid = opts.said !== false;
  const { real } = partitionRealSessions(sessions);
  const candidates = [];
  for (const session of real) {
    const steps = session.steps || [];
    const fires = fireSteps(steps, skillName);
    if (!fires.length) continue;
    let motifs = [];
    try { motifs = segmentSession(session).motifs || []; } catch { motifs = []; }
    let enriched = null;
    let transcriptFound = false;
    if (joinSaid && session.sessionId) {
      try { const e = enrichSessionCached(session, opts.transcriptOpts); enriched = e.steps; transcriptFound = e.found; } catch { enriched = null; }
    }

    for (const fireIdx of fires) {
      const win = motifs.find((m) => m.startStep != null && fireIdx >= m.startStep && fireIdx <= m.endStep);
      // No window (short session that never reached eligibility): fall back to fire -> next fire/end.
      const start = win ? win.startStep : fireIdx;
      const end = win ? win.endStep : (fires.find((f) => f > fireIdx) ?? steps.length) - 1;
      const others = skillsInRange(steps, start, end); others.delete(skillName);
      const trace = traceLines(steps, fireIdx, end, skillName, enriched);
      const spanSteps = scoredSteps(steps, fireIdx, end, enriched);
      candidates.push({
        sessionId: session.sessionId || session.id || null,
        finalizedAt: session.finalizedAt || null,
        windowIndex: win ? win.index : null,
        clean: Boolean(win) && others.size === 0 && !win.oversized,
        oversized: Boolean(win?.oversized),
        otherSkills: [...others],
        commandCount: trace.filter((l) => l.startsWith('$ ')).length,
        trace,
        steps: spanSteps,
        transcript: transcriptFound,
        said: spanSteps.some((x) => x.saidBefore.length || x.saidAfter.length),
      });
    }
  }
  // Clean first; then fewest other skills; then a shorter, tighter window; then newest.
  candidates.sort((a, b) =>
    Number(b.clean) - Number(a.clean)
    || a.otherSkills.length - b.otherSkills.length
    || a.commandCount - b.commandCount
    || new Date(b.finalizedAt || 0) - new Date(a.finalizedAt || 0));
  return candidates;
}

/** A draft `## case: happy` contract stub seeded from the cleanest candidate — a starting point to
 *  edit, never a finished contract (the required/forbidden lists are left for a human to fill from
 *  the trace). Returns null when nothing was attributable. */
export function draftContractStub(sessions, skillName) {
  const best = skillTrajectories(sessions, skillName)[0];
  if (!best) return null;
  return {
    clean: best.clean,
    from: { sessionId: best.sessionId, windowIndex: best.windowIndex },
    stub: [
      '## case: happy',
      '```yaml',
      'trigger: fire',
      'task: <what the user asked>',
      'required:   # pick the load-bearing commands from the trace below, IN ORDER',
      'forbidden:  # the unsafe path this skill must never take',
      '```',
      '```trace',
      ...best.trace,
      '```',
    ].join('\n'),
  };
}
