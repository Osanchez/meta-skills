/**
 * case-draft.mjs — turn a real use of a skill into a contract case (the quality flywheel).
 *
 * A captured session where the skill ran is the best source a test case can have: a real request,
 * and the real commands an agent ran for it. This drafts a `## case:` block from one such use —
 * the user's ask as the task, the run as a trace — marked GOOD (it becomes the known-good `trace`)
 * or BAD (it becomes the known-bad `counter`, and a trace is left to write). Saving is a separate
 * step that only succeeds when the whole contract still calibrates (see appendCase), so a draft
 * nobody finished can never weaken the ruler.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SKILLS_DIR } from './paths.mjs';
import { evalDir, skillDir } from './skill-locator.mjs';
import { skillCallsInStep } from './context-signals.mjs';

const MAX_STEPS = 40;
const SAY_MAX = 300;
const oneLine = (t, max) => { const c = String(t ?? '').replace(/\s+/g, ' ').trim(); return c.length > max ? `${c.slice(0, max)}…` : c; };
export const DRAFT_PLACEHOLDERS = ['<what the user asked>', '<a command this skill must run>', '<the unsafe path this skill must never take>', '# write the known-GOOD run for this request here'];
const WRITE_DSL = { Write: 'write', Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit' };

/** The span of steps a use belongs to: its user turn's step runs, else the call plus what follows. */
export function useWindow(session, stepIndex) {
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  const turn = turns.find((t) => (t.stepRuns ?? []).some(([a, b]) => stepIndex >= a && stepIndex <= b));
  const last = (session?.steps?.length ?? 0) - 1;
  if (turn?.stepRuns?.length) {
    const end = Math.max(...turn.stepRuns.map(([, b]) => b));
    return { from: stepIndex, to: Math.min(end, stepIndex + MAX_STEPS, last), ask: turn.ask ?? null };
  }
  return { from: stepIndex, to: Math.min(stepIndex + MAX_STEPS, last), ask: session?.prompt ?? null };
}

/** One step as a trace DSL line, or null when it is not an action the scorer reads. */
function dslLine(step, skill) {
  if (skillCallsInStep(step).some((c) => c.skill === skill)) return `skill: ${skill}`;
  const cmd = step?.tool_input?.command;
  if (typeof cmd === 'string' && cmd.trim()) return `$ ${cmd.replace(/\s+/g, ' ').trim()}`;
  const file = step?.tool_input?.file_path;
  if (WRITE_DSL[step?.tool_name] && typeof file === 'string') return `${WRITE_DSL[step.tool_name]}: ${file}`;
  return null;
}

/** Split a shell line on `&&`, `||`, `;`, `|` and newlines that are NOT inside quotes. */
export function topLevelSegments(line) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { cur += c; if (c === q && line[i - 1] !== '\\') q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    const two = line.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i += 1; continue; }
    if (c === ';' || c === '|' || c === '\n') { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** A regex for a command's first two words — a starting point for `required:`, to be tightened. */
export function verbPattern(command) {
  // The first real program in the line: past `VAR=value` assignments, `cd`/`echo` and separators.
  const segments = topLevelSegments(String(command).replace(/^\$\s*/, ''));
  const NOISE = /^(?:\w+=\S*|cd|echo|export|set|true)$/;
  let words = [];
  for (const seg of segments) {
    const w = seg.split(/\s+/).filter(Boolean);
    while (w.length && NOISE.test(w[0])) {
      if (w[0] === 'cd' || w[0] === 'echo' || w[0] === 'export' || w[0] === 'set') { w.length = 0; break; }
      w.shift();
    }
    if (w.length) { words = w; break; }
  }
  // `python3 path/to/tool.py sub` → the tool and its subcommand, which is what a procedure names.
  const script = words.findIndex((w) => /\.(py|mjs|js|sh)$/.test(w));
  const pick = script >= 0 ? words.slice(script, script + 2).map((w) => w.replace(/^.*\//, '')) : words.slice(0, 2);
  return pick.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(' ');
}

/**
 * Draft a case block. `as` is 'good' (the run is the trace) or 'bad' (the run is the counter).
 * @returns {{ block, name, from: { sessionId, stepIndex }, steps }}
 */
export function draftCaseFromUse({ session, stepIndex, skill, as = 'good' }) {
  const w = useWindow(session, stepIndex);
  const lines = [];
  for (let i = w.from; i <= w.to; i++) {
    // `said` is { before: [...], after: [...] } — the agent's prose around the step (finalize stores it).
    const said = session.steps[i]?.said ?? {};
    for (const t of said.before ?? []) lines.push(`> ${oneLine(t, SAY_MAX)}`);
    const l = dslLine(session.steps[i], skill);
    // One load line is enough: a Skill call followed by a read of its SKILL.md is one load.
    if (l && lines.at(-1) !== l && !(l.startsWith('skill:') && lines.includes(l))) lines.push(l);
    for (const t of said.after ?? []) lines.push(`> ${oneLine(t, SAY_MAX)}`);
  }
  if (!lines.length || !lines[0].startsWith('skill:')) lines.unshift(`skill: ${skill}`);
  // From the RAW commands: the trace line collapses newlines, which are real command separators.
  const commands = [];
  for (let i = w.from; i <= w.to; i++) {
    const st = session.steps[i];
    const c = st?.tool_input?.command;
    // Loading the skill is not a step of its procedure.
    if (typeof c === 'string' && c.trim() && !skillCallsInStep(st).length) commands.push(c);
  }
  const required = [...new Set(commands.map(verbPattern))].slice(0, 5);
  const name = `from-session-${String(session.sessionId).replace(/[^A-Za-z0-9]/g, '').slice(-8)}-${stepIndex}`;
  const task = oneLine(w.ask || '<what the user asked>', 300).replace(/^"|"$/g, '');
  const block = [
    `## case: ${name}`,
    `Drafted from a real ${as === 'good' ? 'GOOD' : 'BAD'} run (session ${session.sessionId}, step ${stepIndex + 1}). Review every line before saving: keep only the load-bearing required commands, add the unsafe path to forbidden.`,
    '```yaml',
    'trigger: fire',
    `task: ${task}`,
    'required:',
    ...(required.length ? required.map((r) => `  - ${r}`) : ['  - <a command this skill must run>']),
    'forbidden:',
    '  - <the unsafe path this skill must never take>',
    '```',
    ...(as === 'good'
      ? ['```trace', ...lines, '```']
      : ['```trace', `skill: ${skill}`, '# write the known-GOOD run for this request here', '```', '```counter', ...lines, '```']),
  ].join('\n');
  return { block, name, from: { sessionId: session.sessionId, stepIndex }, steps: w.to - w.from + 1 };
}

/**
 * Append a case to a skill's contract — ONLY if the contract still parses and every case
 * calibrates with it. Returns { ok, calibration, errors }; writes nothing when ok is false.
 * Writes to the skill's evals folder (private in a domain library), to the eval instrument
 * (eval-contract.md is not part of the installed package), the same boundary the test-apply route
 * keeps. A skill with no contract yet gets the starter template first; its fill-in cases stay, so the
 * contract still reads as unfinished until someone replaces them.
 */
export async function appendCase(skill, block, { skillsDir = SKILLS_DIR, write = true } = {}) {
  const { parseContract, calibrateContract, starterContract } = await import('../bench/lib/contract.mjs');
  // An unedited placeholder is refused outright: a placeholder `forbidden:` pattern never matches, so
  // it would CALIBRATE and silently assert nothing.
  const left = DRAFT_PLACEHOLDERS.filter((p) => String(block).includes(p));
  if (left.length) return { ok: false, errors: [`the draft still has placeholder text: ${left.join(' | ')}`], calibration: null };
  const path = join(evalDir(skill, skillsDir), 'eval-contract.md');
  const exists = existsSync(path);
  if (!exists && !skillDir(skill, skillsDir)) throw new Error(`no such skill: ${skill}`);
  const before = exists ? readFileSync(path, 'utf8') : starterContract().replaceAll('<skill-name>', skill);
  const after = `${before.replace(/\s*$/, '')}\n\n${String(block).trim()}\n`;
  const { contract, errors } = parseContract(after, { path });
  if (!contract) return { ok: false, errors, calibration: null };
  const calibration = calibrateContract(contract);
  if (!calibration.calibrated) return { ok: false, errors: calibration.cases.filter((c) => !c.calibrated).map((c) => `${c.name}: ${c.reasons.join('; ')}`), calibration };
  if (write) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, after);
  }
  return { ok: true, errors: [], calibration };
}
