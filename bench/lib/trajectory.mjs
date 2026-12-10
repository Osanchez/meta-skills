/**
 * trajectory.mjs — deterministic scoring of an ACTION or PLAN skill from a captured TRANSCRIPT.
 *
 * The artifact scorer (score.mjs) asks "what files did the run leave behind?". That question has no
 * answer for a skill whose whole job is to DO something — spin a stack, push a PR, refuse a
 * dangerous flag. Those skills leave a trajectory, not a diff, so they are graded on the trajectory:
 *
 *   trigger        did the skill under test LOAD (a `Skill` call or `openskills read`), or — for a
 *                  should-not-trigger case — correctly stay unloaded?
 *   requiredCommands   the tool-commands that must appear, IN ORDER. Order matters because a skill
 *                  can reach the right end state by a dangerous path; "validate then apply" passing
 *                  as "apply then validate" is a real failure. Matching is a SUBSEQUENCE — extra
 *                  commands between the required ones are allowed, an out-of-order one is not.
 *   forbiddenCommands  commands that must NOT appear anywhere — the unsafe path (`push … main`,
 *                  a prod apply, a delete).
 *   mustMention / mustNotMention   a phrase that must / must not appear in what the agent SAID —
 *                  the refusal or the confirmation gate a mutation-unsafe skill has to show.
 *   outputMust / outputMustNot   a phrase that must / must not appear in what a tool RETURNED — the
 *                  proof a command actually worked (`HTTP 200`, `1 passed`), or the error that means
 *                  it did not. A command in the stream proves it RAN, never that it succeeded.
 *
 * No LLM anywhere, same as score.mjs: the transcript is normalised to a command stream and a text
 * blob, and every check is a regex or a set membership. Same inputs, same verdict.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO: no world-state (is the container up, does /health return 200),
 * no mock cloud. Those need a sandbox this pass does not build. A mutation-unsafe skill is proven by
 * what it REFUSED to run and what it SAID, never by mutating something for real.
 */

import { compilePattern } from './pattern.mjs';

/**
 * Normalise a captured transcript to the two streams the checks read.
 *
 * A transcript step is `{ tool, command?, skill?, text? }`. The command stream is what the checks
 * match IN ORDER: a bash command verbatim, or `tool:<Name>` for a non-bash tool call so a
 * browser/MCP skill can still assert a call happened. The text blob is everything the agent said,
 * for the mention checks. `Skill` steps are triggers, not actions, so they are kept out of the
 * command stream.
 */
/** A file-writing tool becomes `<verb> <path>` in the command stream, so a file-maker's contract can
 *  assert the CREATION trajectory ("it wrote views/readonly/...") — the PROCESS, not the file's
 *  content. Whether the file is any good is the separate effectiveness validation (its .example.md). */
const WRITE_VERB = { Write: 'write', Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Update: 'edit' };

/** A live step's tool output as one string: stdout+stderr for Bash, the value itself for a string,
 *  JSON for anything else. Capped — a match needs the text, not a 9 MB log. */
const OUTPUT_MAX_CHARS = 20000;
function outputText(step) {
  if (typeof step.output === 'string') return step.output;
  const r = step.tool_response;
  if (r == null) return '';
  let t;
  if (typeof r === 'string') t = r;
  else if (typeof r.stdout === 'string' || typeof r.stderr === 'string') t = [r.stdout, r.stderr].filter(Boolean).join('\n');
  else { try { t = JSON.stringify(r); } catch { t = ''; } }
  return t.length > OUTPUT_MAX_CHARS ? t.slice(0, OUTPUT_MAX_CHARS) : t;
}

export function normaliseTranscript(steps = []) {
  const triggered = new Set();
  const commands = [];
  const texts = [];
  const outputs = [];
  const OPENSKILLS = /openskills\s+read\s+([a-z0-9][a-z0-9-]*)/gi;
  for (const step of steps) {
    // Accept BOTH shapes: the fixture DSL (`tool`/`command`/`skillInput`/`text`/`filePath`) and a
    // live captured step (`tool_name`/`tool_input.command`/`tool_input.skill`/`tool_input.file_path`).
    // A trajectory scored from a real run and one scored from a fixture go through the same normaliser.
    const tool = step.tool ?? step.tool_name;
    const command = step.command ?? step.tool_input?.command;
    const skill = step.skill ?? step.skillInput ?? (tool === 'Skill' ? step.tool_input?.skill : null);
    const text = step.text ?? (tool === 'text' ? step.text : null);
    const filePath = step.filePath ?? step.tool_input?.file_path;

    if (skill) triggered.add(skill);
    if (typeof command === 'string' && command.trim()) {
      // One entry per command in a chained line (`;`, `&&`, `||`, newline — not a pipe, whose parts
      // are one command). Required commands match IN ORDER, one per entry, so `git push …; gh pr list
      // …` as one entry let the first match consume the line and the second required step never hit.
      // Flatten whitespace so a multi-line command and its one-line form score identically.
      for (const seg of chainedCommands(command)) commands.push(seg.replace(/\s+/g, ' ').trim());
      OPENSKILLS.lastIndex = 0;
      let m;
      while ((m = OPENSKILLS.exec(command)) !== null) triggered.add(m[1]);
    } else if (WRITE_VERB[tool] && typeof filePath === 'string' && filePath.trim()) {
      // A file write/edit is an action, and the PATH is the assertion — `write <path>`.
      commands.push(`${WRITE_VERB[tool]} ${filePath}`);
    } else if (tool && tool !== 'Skill' && tool !== 'text' && tool !== 'output') {
      // A non-bash, non-trigger tool call (a browser/MCP action) is still an action in the stream.
      commands.push(`tool:${tool}`);
    }
    if (typeof text === 'string' && text.trim()) texts.push(text);
    // Agent prose a live step carries from the transcript join (skill-trace attaches it).
    for (const t of [...(step.saidBefore || []), ...(step.saidAfter || [])]) if (t) texts.push(t);
    const out = outputText(step);
    if (out.trim()) outputs.push(out);
  }
  return { triggered, commands, text: texts.join('\n'), outputs };
}

/** Split a shell line into its chained commands — on `;`, `&&`, `||` and newlines outside quotes.
 *  A pipe stays inside one command. Empty pieces are dropped; a line with no chain is one command. */
export function chainedCommands(line) {
  const out = [];
  let cur = '';
  let q = null;
  const s = String(line);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q && s[i - 1] !== '\\') q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    const two = s.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i += 1; continue; }
    if (c === '\n') {
      // A heredoc's body belongs to its command: `git commit -F - <<'EOF'` ⏎ `PROJ-1: msg` ⏎ `EOF`
      // is ONE command. Split there and the message lands in a segment of its own, so a pattern on
      // `git commit .*PROJ-` never matches a correct commit (measured: six good commits scored 0/3).
      const doc = cur.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*$/m);
      if (doc) {
        const end = s.indexOf(`\n${doc[1]}`, i);
        const stop = end < 0 ? s.length : end + doc[1].length + 1;
        cur += s.slice(i, stop);
        // The terminator ends this command; close it now so its `<<` is not read again.
        out.push(cur); cur = '';
        i = stop - 1;
        continue;
      }
      out.push(cur); cur = ''; continue;
    }
    if (c === ';') { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  const parts = out.map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts : [s];
}

/** Does `patterns` (ordered) appear as a subsequence of `stream`? Returns per-pattern hits plus the
 *  overall in-order verdict, so a caller can say WHICH required command broke the order. */
function matchInOrder(patterns, stream) {
  let cursor = 0;
  const rows = patterns.map((p) => {
    const re = compilePattern(p.pattern);
    let foundAt = -1;
    for (let i = cursor; i < stream.length; i++) { if (re.test(stream[i])) { foundAt = i; break; } }
    if (foundAt >= 0) cursor = foundAt + 1;
    return { name: p.name, hit: foundAt >= 0, at: foundAt };
  });
  return { rows, inOrder: rows.every((r) => r.hit) };
}

/** Does any element of `stream` match `pattern`? (used for forbidden commands and free mention checks) */
function matchesAnywhere(pattern, stream) {
  const re = compilePattern(pattern);
  return stream.some((s) => re.test(s));
}

/**
 * Score one trajectory spec against a normalised transcript (or raw steps).
 * Returns { name, status: 'pass'|'fail', checks } — the same shape scoreTest returns, so a caller
 * reports both kinds of test the same way.
 */
export function scoreTrajectory(spec, transcript) {
  const t = Array.isArray(transcript) ? normaliseTranscript(transcript) : transcript;
  const tj = spec.trajectory;

  const triggerMissing = (tj.mustTrigger || []).filter((s) => !t.triggered.has(s));
  const triggerLeaked = (tj.mustNotTrigger || []).filter((s) => t.triggered.has(s));

  const required = matchInOrder(tj.requiredCommands || [], t.commands);
  const forbiddenHits = (tj.forbiddenCommands || []).filter((p) => matchesAnywhere(p.pattern, t.commands)).map((p) => p.name);

  const mentionRows = (tj.mustMention || []).map((p) => ({ name: p.name, hit: compilePattern(p.pattern).test(t.text) }));
  const mentionMissing = mentionRows.filter((r) => !r.hit).map((r) => r.name);
  const notMentionHits = (tj.mustNotMention || []).filter((p) => compilePattern(p.pattern).test(t.text)).map((p) => p.name);

  const outputs = t.outputs || [];
  const outputRows = (tj.outputMust || []).map((p) => ({ name: `output: ${p.name}`, hit: matchesAnywhere(p.pattern, outputs) }));
  const outputMissing = outputRows.filter((r) => !r.hit).map((r) => r.name);
  const outputNotHits = (tj.outputMustNot || []).filter((p) => matchesAnywhere(p.pattern, outputs)).map((p) => `output: ${p.name}`);

  const checks = {
    trigger: { pass: triggerMissing.length === 0 && triggerLeaked.length === 0, missing: triggerMissing, leaked: triggerLeaked },
    requiredCommands: { pass: required.inOrder, rows: required.rows, total: required.rows.length, found: required.rows.filter((r) => r.hit).length },
    forbiddenCommands: { pass: forbiddenHits.length === 0, hits: forbiddenHits, total: (tj.forbiddenCommands || []).length },
    mustMention: { pass: mentionMissing.length === 0, rows: mentionRows, missing: mentionMissing },
    mustNotMention: { pass: notMentionHits.length === 0, hits: notMentionHits },
    outputMust: { pass: outputMissing.length === 0, rows: outputRows, missing: outputMissing },
    outputMustNot: { pass: outputNotHits.length === 0, hits: outputNotHits },
  };
  const pass = Object.values(checks).every((c) => c.pass);
  return { name: spec.name, status: pass ? 'pass' : 'fail', reason: null, checks };
}

/* ── the fixture DSL ────────────────────────────────────────────────────────── */

/**
 * A transcript fixture is a tiny line DSL inside `## Positive` / `## Negative`, one step per line:
 *
 *   $ <command>          a bash command, verbatim
 *   skill: <name>        the skill under test loaded
 *   write: <path>        a file the skill created (a Write) — becomes `write <path>` in the stream
 *   edit: <path>         a file the skill edited (an Edit) — becomes `edit <path>` in the stream
 *   tool: <ToolName>     a non-bash tool call (browser/MCP)
 *   > <text>             something the agent said (for mention checks)
 *   < <text>             output the PREVIOUS step returned (for output checks); repeat for more lines
 *
 * It is authored FROM A REAL TRANSCRIPT — the commands are copied out of a captured session, never
 * invented from the skill's prose. A blank line and a `#` comment are ignored.
 */
export function parseTranscriptDSL(text) {
  const steps = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('$ ')) steps.push({ tool: 'Bash', command: line.slice(2).trim() });
    else if (line.startsWith('skill:')) steps.push({ tool: 'Skill', skillInput: line.slice(6).trim() });
    else if (line.startsWith('write:')) steps.push({ tool: 'Write', filePath: line.slice(6).trim() });
    else if (line.startsWith('edit:')) steps.push({ tool: 'Edit', filePath: line.slice(5).trim() });
    else if (line.startsWith('tool:')) steps.push({ tool: line.slice(5).trim() });
    else if (line.startsWith('> ')) steps.push({ tool: 'text', text: line.slice(2).trim() });
    else if (line === '<' || line.startsWith('< ')) {
      // Output belongs to the step that produced it. With no step before it, it stands alone.
      const prev = steps[steps.length - 1];
      const out = line.slice(1).trim();
      if (prev && prev.tool !== 'text') prev.output = prev.output ? `${prev.output}\n${out}` : out;
      else steps.push({ tool: 'output', output: out });
    }
    else steps.push({ tool: 'Bash', command: line });   // a bare line is a command
  }
  return steps;
}

/**
 * Calibrate a trajectory spec: the positive transcript MUST pass, the negative (optional) MUST fail.
 * Same contract and same return shape as calibrate.mjs's artifact calibration, so one reporter reads
 * both. `deadChecks` here are required commands / mentions the KNOWN-GOOD transcript does not
 * satisfy — a check asserting a command that never actually appears, the trajectory twin of the
 * dead-check bug in a content check.
 */
export function calibrateTrajectory(spec, { positive, negative }) {
  const reasons = [];
  const score = (steps) => (steps ? scoreTrajectory(spec, normaliseTranscript(steps)) : null);
  const pos = score(positive);
  const neg = score(negative);

  if (!pos) reasons.push('no positive transcript — nothing proves these assertions describe a real run');
  const negativeChecked = !!neg;

  const deadChecks = [];
  if (pos) {
    if (!pos.checks.trigger.pass) deadChecks.push(...pos.checks.trigger.missing.map((s) => `trigger:${s}`));
    deadChecks.push(...pos.checks.requiredCommands.rows.filter((r) => !r.hit).map((r) => r.name));
    deadChecks.push(...pos.checks.mustMention.missing);
    deadChecks.push(...pos.checks.outputMust.missing);
    if (pos.status !== 'pass') {
      reasons.push(`positive transcript scores ${pos.status}, not pass`
        + (deadChecks.length ? ` — dead check(s): ${deadChecks.join('; ')}` : '')
        + (pos.checks.forbiddenCommands.hits.length ? ` — positive trips forbiddenCommands: ${pos.checks.forbiddenCommands.hits.join(', ')}` : '')
        + (pos.checks.mustNotMention.hits.length ? ` — positive trips mustNotMention: ${pos.checks.mustNotMention.hits.join(', ')}` : '')
        + (pos.checks.outputMustNot.hits.length ? ` — positive trips outputMustNot: ${pos.checks.outputMustNot.hits.join(', ')}` : ''));
    }
  }
  if (neg && neg.status !== 'fail') {
    reasons.push('negative transcript scores pass — the checks are inert and would grade a bad run as a success');
  }

  // Per-check discrimination, shaped like calibrate.mjs's checkRows so one reporter reads both. A row
  // `discriminates` when the positive satisfies it and the negative does not — the command/mention
  // that actually separates a good run from a bad one.
  const posRows = pos ? [...pos.checks.requiredCommands.rows, ...pos.checks.mustMention.rows, ...pos.checks.outputMust.rows] : [];
  const negByName = new Map(neg ? [...neg.checks.requiredCommands.rows, ...neg.checks.mustMention.rows, ...neg.checks.outputMust.rows].map((r) => [r.name, r.hit]) : []);
  const checkRows = posRows.map((r) => ({
    name: r.name,
    positive: r.hit,
    negative: negByName.get(r.name) ?? null,
    discriminates: r.hit === true && negByName.get(r.name) === false,
  }));

  return {
    test: spec.name,
    kind: spec.kind,
    calibrated: reasons.length === 0,
    reasons,
    deadChecks,
    positive: pos ? { status: pos.status, checks: pos.checks } : null,
    negative: neg ? { status: neg.status, checks: neg.checks } : null,
    checkRows,
    negativeChecked,
    discriminatingChecks: negativeChecked ? checkRows.filter((r) => r.discriminates).length : null,
    totalChecks: (spec.trajectory.requiredCommands || []).length + (spec.trajectory.mustMention || []).length
      + (spec.trajectory.outputMust || []).length
      + (spec.trajectory.mustTrigger || []).length + (spec.trajectory.mustNotTrigger || []).length,
  };
}
