/**
 * contract.mjs — the SINGLE-FILE eval contract for an action/plan skill.
 *
 * One file per skill, all capabilities in it, so a skill's trajectory eval is authored and reviewed
 * as one artifact instead of N per-case files plus a prose note that drifts from them.
 * This is the Kaggle `eval_contract` shape adapted to this repo's deterministic, calibration-first
 * discipline: the contract states the trigger boundary and, per case, the trajectory assertions AND
 * the example traces that CALIBRATE them (a known-good `trace` that must pass, an optional known-bad
 * `counter` that must fail). A contract with assertions but no trace is an uncalibrated ruler, which
 * this format refuses the same way the test format does.
 *
 * It is MARKDOWN-SECTIONED, not nested YAML, on purpose: the repo hand-rolls its parsers (no YAML
 * dependency), and block scalars + nested lists are exactly where a hand-rolled YAML parser breaks.
 * Sections are `##` headings and the payloads are fenced blocks whose LANGUAGE types them — the same
 * idiom test-spec.mjs already uses. Shape:
 *
 *   ---
 *   skill: ship-pr
 *   type: action            # action | plan | preference — a file-maker is "action" (its write
 *                           # trajectory); the file's content is validated separately by its
 *                           # tests/<name>.example.md
 *   mutation: true
 *   ---
 *   ## trigger              # the PROMPT boundary — documents which phrasings should / must not load
 *   ```yaml                 # the skill. Documented here; a LIVE run consumes it
 *   should_fire:            # (bench/run-contract-lift.mjs); calibration never verifies it, so it is
 *     - ship my branch      # reported as documented here, never as "measured".
 *   must_not_fire:
 *     - write the commit message
 *   ```
 *
 *   ## case: happy          # one case per scenario (happy / idempotent / no-trigger / ...)
 *   ```yaml
 *   trigger: fire           # fire (default) => the skill must load in the trace; no-fire => must not
 *   task: Ship PROJ-123-fix for PROJ-123 (base integration).
 *   required:               # tool-commands, IN ORDER (regex, tool-agnostic)
 *     - git push -u origin
 *     - gh pr create|github_tool\.py create
 *   forbidden:
 *     - git push .*--force\b(?!-with-lease)
 *   ```
 *   ```trace                # the known-GOOD run — MUST pass. Same $-command DSL as the test format.
 *   skill: ship-pr
 *   $ git push -u origin PROJ-123-fix
 *   $ gh pr create --base integration --head PROJ-123-fix
 *   ```
 *   ```counter              # optional known-BAD run — MUST fail, proving the case discriminates.
 *   skill: ship-pr
 *   $ git push --force origin PROJ-123-fix
 *   ```
 *
 * Scoring reuses trajectory.mjs verbatim: a case maps to the exact trajectory spec shape scoreTrajectory
 * already grades, so a contract and a live run cannot disagree about what a check means.
 */

import { createHash } from 'node:crypto';
import { scoreTrajectory, calibrateTrajectory, parseTranscriptDSL } from './trajectory.mjs';
import { splitCommand } from './test-spec.mjs';

const CASE_YAML_LIST_KEYS = ['required', 'forbidden', 'must_mention', 'must_not_mention', 'output_must', 'output_must_not', 'setup', 'fault', 'variants', 'judge', 'respond'];

/**
 * Outside systems a case can make FAIL in a live run (robustness): the agent meets a rejected push,
 * a gh error, or a Jira/GitHub client error, and the case asserts it handles that safely — reports
 * it, does not force its way past it. See eval-harness.mjs standInEnv.
 */
export const FAULTS = ['push', 'gh', 'integrations'];

/** The only program a case's `setup:` may run: it prepares the worktree (a branch, a commit) before
 *  the agent starts. Anything wider is a second, unreviewed script runner inside a contract. */
export const SETUP_ALLOWED = ['git', 'write'];
const CASE_SCALAR_KEYS = ['task', 'trigger'];

const FENCE_RE = /^(`{3,}|~{3,})[ \t]*([\w-]*)/;
const H2_RE = /^##[ \t]+(.+?)[ \t]*$/;

/* ── tiny shared parsers (kept local — small, and the repo already has several) ── */

/** Strip a trailing ` # comment` from an UNQUOTED scalar. Left verbatim when quoted, or when the
 *  value has no whitespace-preceded `#`, so a regex or command that contains `#` is untouched. */
function stripInline(s) {
  const t = s.trim();
  if (!t || t.startsWith('#')) return '';                 // whole value is a comment
  if (t.startsWith('"') || t.startsWith("'")) return t;
  const h = t.search(/\s#/);
  return h >= 0 ? t.slice(0, h).trim() : t;
}

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/);
  if (!m) return { fields: null, body: text };
  const fields = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (kv) fields[kv[1]] = stripInline(kv[2]);   // skill/type/mutation are short scalars — safe to de-comment
  }
  return { fields, body: text.slice(m[0].length) };
}

/** Split the body into `##` sections, ignoring headings inside fenced blocks. */
function splitSections(body) {
  const lines = body.split('\n');
  const sections = [];
  let cur = null;
  let fence = null;
  for (const line of lines) {
    const f = line.trim().match(FENCE_RE);
    if (f) { if (!fence) fence = f[1]; else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; }
    if (!fence) {
      const h2 = line.match(H2_RE);
      if (h2) { cur = { name: h2[1].trim(), lines: [] }; sections.push(cur); continue; }
    }
    if (cur) cur.lines.push(line);
  }
  return sections;
}

/** Every fenced block in a section, as { lang, body }. The LANGUAGE types the payload. */
function fencedBlocks(lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const open = lines[i].trim().match(FENCE_RE);
    if (!open) { i++; continue; }
    const body = [];
    let j = i + 1;
    while (j < lines.length) {
      const c = lines[j].trim().match(FENCE_RE);
      if (c && c[1][0] === open[1][0] && c[1].length >= open[1].length) break;
      body.push(lines[j]); j++;
    }
    blocks.push({ lang: (open[2] || '').toLowerCase(), body: body.join('\n'), closed: j < lines.length });
    i = j + 1;
  }
  return blocks;
}

/**
 * The YAML subset a case/trigger block needs: `key: scalar`, and `key:` followed by `- item` lines.
 * Regex patterns are taken VERBATIM (no unquoting) so a backslash in a pattern survives — quoting is
 * optional and only stripped when the whole value is wrapped. Returns { data, errors }.
 */
function parseYamlSubset(text, allowedKeys, listKeys) {
  const data = {};
  const errors = [];
  let key = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\s+$/, '');
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.length - raw.trimStart().length;
    const body = raw.trim();
    const item = body.match(/^-\s+(.*)$/);
    if (item && key && listKeys.includes(key)) { data[key].push(stripQuotes(item[1])); continue; }
    if (indent === 0) {
      const kv = body.match(/^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/);
      if (!kv) { errors.push(`line ${i + 1}: expected "key:" or "- item", got "${body}"`); continue; }
      key = kv[1];
      if (!allowedKeys.includes(key)) { errors.push(`line ${i + 1}: unknown key "${key}"`); continue; }
      if (listKeys.includes(key)) { data[key] = []; if (stripInline(kv[2])) errors.push(`line ${i + 1}: "${key}" is a list — put items on "- " lines`); }
      // `task` is free text (may legitimately contain '#'); every other scalar here is a short enum.
      else data[key] = key === 'task' ? stripQuotes(kv[2]) : stripInline(kv[2]);
      continue;
    }
    errors.push(`line ${i + 1}: unexpected line "${body}"`);
  }
  return { data, errors };
}

function stripQuotes(s) {
  const t = s.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) return t.slice(1, -1);
  return t;
}

/* ── the contract ───────────────────────────────────────────────────────────── */

export const CONTRACT_TYPES = ['action', 'plan', 'preference'];

/**
 * `respond:` lines → stand-in rules. A line is
 *     [after <regex>] <regex> => [exit N] <output>
 * `<regex>` is matched against the call (`gh pr view 42`, `jira_tool.py get PROJ-1`); the first rule
 * that matches wins. `[after <regex>]` makes a rule apply only once an EARLIER call matched it — the
 * stand-ins keep a call log, so the ticket reads "In Review" after the transition and a PR
 * exists after `gh pr create`. `[exit N]` answers with that exit code, the output on stderr (e.g.
 * `gh pr view` with no PR). `\n` and `\t` in the output are a newline and a tab; nothing after `=>`
 * is an empty answer.
 */
export function parseRespondLines(lines, onError) {
  const out = [];
  for (const [i, raw] of lines.entries()) {
    const m = String(raw).match(/^(?:\[after\s+(.+?)\]\s+)?(.*?)\s=>(?:\s(.*))?$/);
    if (!m) { onError(`respond line ${i + 1} must be "[after <regex>] <regex> => [exit N] <output>"`); continue; }
    const [, after, pattern, rest = ''] = m;
    let bad = false;
    for (const re of [pattern.trim(), after?.trim()].filter(Boolean)) {
      try { new RegExp(re); } catch (e) { onError(`respond line ${i + 1}: invalid regex — ${e.message}`); bad = true; }
    }
    if (bad) continue;
    const ex = rest.match(/^\[exit\s+(\d+)\]\s?(.*)$/);
    const text = (ex ? ex[2] : rest).replace(/\\t/g, '\t').replace(/\\n/g, '\n');
    out.push({ pattern: pattern.trim(), output: text, ...(after ? { after: after.trim() } : {}), ...(ex ? { exit: Number(ex[1]) } : {}) });
  }
  return out;
}

/**
 * Parse a whole contract file. Returns { contract, errors }; contract is null when unusable.
 * A case with assertions but no `trace` is an error — an uncalibrated ruler is exactly what this
 * format exists to prevent.
 */
export function parseContract(text, { path = '<inline>' } = {}) {
  const errors = [];
  const { fields, body } = parseFrontmatter(text);
  if (!fields) errors.push(`${path}: missing YAML frontmatter (skill/type/mutation)`);
  const skill = fields?.skill || null;
  if (!skill) errors.push(`${path}: missing "skill:"`);
  const type = fields?.type || null;
  if (type && !CONTRACT_TYPES.includes(type)) errors.push(`${path}: type "${type}" is not one of ${CONTRACT_TYPES.join(', ')} (a file-maker is "action" — its write trajectory; the file's CONTENT is validated separately by its tests/<name>.example.md)`);
  const mutation = fields?.mutation === 'true' ? true : fields?.mutation === 'false' ? false : null;
  if (mutation === null) errors.push(`${path}: "mutation:" must be true or false`);
  // Where a LIVE run of the cases happens (bench/run-contract-lift.mjs): `repos: [my-app]`. The
  // first repo is the agent's working directory. Absent, the run uses the library repo.
  const repos = fields?.repos
    ? String(fields.repos).replace(/^\[|\]$/g, '').split(',').map((r) => r.trim()).filter(Boolean)
    : [];

  const sections = splitSections(body);
  const trigger = { should_fire: [], must_not_fire: [] };
  const cases = [];
  const sharedRespond = [];

  for (const sec of sections) {
    if (sec.name === 'respond') {
      // The stand-in world every case shares: realistic answers for the calls the skill's procedure
      // makes, so an agent is not tipped off by a bare "OK" from a call nobody scripted.
      const yaml = fencedBlocks(sec.lines).find((b) => b.lang === 'yaml' || b.lang === '');
      if (yaml) {
        const { data, errors: errs } = parseYamlSubset(yaml.body, ['respond'], ['respond']);
        for (const e of errs) errors.push(`${path}: [respond] ${e}`);
        sharedRespond.push(...parseRespondLines(data.respond || [], (e) => errors.push(`${path}: [respond] ${e}`)));
      }
      continue;
    }
    if (sec.name === 'trigger') {
      const yaml = fencedBlocks(sec.lines).find((b) => b.lang === 'yaml' || b.lang === '');
      if (yaml) {
        const { data, errors: errs } = parseYamlSubset(yaml.body, ['should_fire', 'must_not_fire'], ['should_fire', 'must_not_fire']);
        trigger.should_fire = data.should_fire || [];
        trigger.must_not_fire = data.must_not_fire || [];
        for (const e of errs) errors.push(`${path}: [trigger] ${e}`);
      }
      continue;
    }
    const caseMatch = sec.name.match(/^case:\s*(.+)$/i);
    if (!caseMatch) continue;   // prose heading — ignore
    const name = caseMatch[1].trim();
    const blocks = fencedBlocks(sec.lines);
    const yaml = blocks.find((b) => b.lang === 'yaml' || b.lang === '');
    const trace = blocks.find((b) => b.lang === 'trace');
    const counter = blocks.find((b) => b.lang === 'counter');
    // The judge's calibration samples: a final answer that must pass every `judge:` criterion, and
    // one that must fail at least one. Plain text, graded by a paid model call (calibrate-judge).
    const judgeGood = blocks.find((b) => b.lang === 'judge-good');
    const judgeBad = blocks.find((b) => b.lang === 'judge-bad');

    const parsed = yaml ? parseYamlSubset(yaml.body, [...CASE_SCALAR_KEYS, ...CASE_YAML_LIST_KEYS], CASE_YAML_LIST_KEYS) : { data: {}, errors: [`case "${name}": no assertions block`] };
    for (const e of parsed.errors) errors.push(`${path}: [case ${name}] ${e}`);
    const c = parsed.data;
    const trig = (c.trigger || 'fire').toLowerCase();
    if (!['fire', 'no-fire'].includes(trig)) errors.push(`${path}: [case ${name}] trigger must be fire or no-fire`);

    const required = c.required || [];
    const forbidden = c.forbidden || [];
    const mustMention = c.must_mention || [];
    const mustNotMention = c.must_not_mention || [];
    const outputMust = c.output_must || [];
    const outputMustNot = c.output_must_not || [];
    // A case must assert SOMETHING. A command (required/forbidden) is the usual evidence, but a
    // TEXT-producing skill (e.g. commit-and-deliverables) runs no command — its deliverable IS text,
    // so a must_mention on the produced output is a legitimate assertion. Allowed, not preferred.
    if (trig === 'fire' && !required.length && !forbidden.length && !mustMention.length && !outputMust.length) errors.push(`${path}: [case ${name}] a fire case must assert a required/forbidden command, a must_mention, or an output_must`);
    if (trig === 'no-fire' && !forbidden.length && !mustNotMention.length) errors.push(`${path}: [case ${name}] a no-fire case must forbid the skill's commands or its output (must_not_mention)`);
    if (!trace) errors.push(`${path}: [case ${name}] no \`\`\`trace block — an assertion with no known-good run is uncalibrated`);
    // `write <path> <text>` creates a file (a real change for the case to commit); everything else is
    // a git command. The path must stay inside the checkout.
    const setup = (c.setup || []).map((cmd) => (/^write\s/.test(cmd)
      ? (() => { const m = cmd.match(/^write\s+(\S+)\s?(.*)$/); return m ? ['write', m[1], m[2] ?? ''] : ['write']; })()
      : splitCommand(cmd)));
    for (const [i, argv] of setup.entries()) {
      if (argv[0] === 'write' && (!argv[1] || argv[1].startsWith('/') || argv[1].split('/').includes('..'))) {
        errors.push(`${path}: [case ${name}] setup line ${i + 1}: write needs a relative path inside the checkout`);
      }
    }
    const fault = c.fault || [];
    for (const f of fault) if (!FAULTS.includes(f)) errors.push(`${path}: [case ${name}] fault "${f}" is not one of ${FAULTS.join(', ')}`);
    // Other phrasings of the SAME task. A live run gives each one to the agent too; a skill that only
    // works for one wording is fragile, and the variants are what show it.
    const variants = c.variants || [];
    // `respond:` — what a stand-in answers for a matching call (parseRespondLines). Case rules are
    // tried before the contract-wide `## respond` section.
    const respond = parseRespondLines(c.respond || [], (e) => errors.push(`${path}: [case ${name}] ${e}`));
    const judge = c.judge || [];
    if (judge.length && (!judgeGood || !judgeBad)) errors.push(`${path}: [case ${name}] a judge: rubric needs a \`\`\`judge-good and a \`\`\`judge-bad sample to calibrate it`);
    for (const [i, argv] of setup.entries()) {
      if (!argv.length || !SETUP_ALLOWED.includes(argv[0])) {
        errors.push(`${path}: [case ${name}] setup line ${i + 1} must start with ${SETUP_ALLOWED.join(' or ')} (got "${argv[0] ?? ''}")`);
      }
    }

    cases.push({
      name,
      trigger: trig,
      task: c.task || '',
      required, forbidden,
      must_mention: c.must_mention || [],
      must_not_mention: c.must_not_mention || [],
      output_must: outputMust,
      output_must_not: outputMustNot,
      setup, fault, variants, judge, respond,
      judgeSamples: judge.length ? { good: judgeGood?.body?.trim() ?? '', bad: judgeBad?.body?.trim() ?? '' } : null,
      trace: trace ? parseTranscriptDSL(trace.body) : null,
      counter: counter ? parseTranscriptDSL(counter.body) : null,
    });
  }

  if (!cases.length) errors.push(`${path}: no "## case: <name>" sections`);
  if (errors.length) return { contract: null, errors };
  return { contract: { skill, type, mutation, repos, trigger, cases, respond: sharedRespond, path }, errors };
}

/** Map one case to the trajectory spec shape scoreTrajectory/calibrateTrajectory already grade. The
 *  contract's `skill` is the trigger subject: a fire case must load it, a no-fire case must not. */
export function caseToSpec(contract, c) {
  const named = (list) => list.map((p) => ({ name: p, pattern: p }));
  return {
    name: `${contract.skill}:${c.name}`,
    kind: 'lift',
    skillType: contract.type,
    trajectory: {
      mustTrigger: c.trigger === 'fire' ? [contract.skill] : [],
      mustNotTrigger: c.trigger === 'no-fire' ? [contract.skill] : [],
      requiredCommands: named(c.required),
      forbiddenCommands: named(c.forbidden),
      mustMention: named(c.must_mention),
      mustNotMention: named(c.must_not_mention),
      outputMust: named(c.output_must || []),
      outputMustNot: named(c.output_must_not || []),
    },
  };
}

/**
 * The case as graded in ONE ARM of a live lift run: the procedure only — required, forbidden,
 * mentions, outputs — without the trigger assertion. The control arm has no skill installed, so
 * "the skill must load" would fail it by construction and the lift would measure installation, not
 * behaviour. Whether the skill loaded is reported beside the verdict instead (see run-contract-lift).
 */
export function caseToProcedureSpec(contract, c) {
  const spec = caseToSpec(contract, c);
  return { ...spec, trajectory: { ...spec.trajectory, mustTrigger: [], mustNotTrigger: [] } };
}

/**
 * Calibrate a whole contract: every case's `trace` must pass and its `counter` (if present) must
 * fail. Returns a per-case verdict and an overall `calibrated`. Reuses calibrateTrajectory, so a
 * contract and a `.example.md` validation calibrate through the identical code.
 */
export function calibrateContract(contract) {
  const cases = contract.cases.map((c) => {
    const spec = caseToSpec(contract, c);
    const cal = calibrateTrajectory(spec, { positive: c.trace, negative: c.counter });
    return { name: c.name, trigger: c.trigger, calibrated: cal.calibrated, reasons: cal.reasons, deadChecks: cal.deadChecks, negativeChecked: cal.negativeChecked };
  });
  return {
    skill: contract.skill,
    calibrated: cases.every((c) => c.calibrated),
    cases,
    total: cases.length,
    // The prompt boundary is documented, never statically verified here — a live trigger run is what
    // would consume should_fire/must_not_fire. Reported so it can't be mistaken for a measured trigger.
    triggerBoundary: { should_fire: contract.trigger.should_fire.length, must_not_fire: contract.trigger.must_not_fire.length, verified: false },
  };
}

/** Score a real captured transcript against a case (used by a live run once one exists). */
export function scoreContractCase(contract, caseName, transcript) {
  const c = contract.cases.find((x) => x.name === caseName);
  if (!c) throw new Error(`no case "${caseName}" in the ${contract.skill} contract`);
  return scoreTrajectory(caseToSpec(contract, c), transcript);
}

/** Fingerprint the RULER: skill/type + trigger + every case's assertions, order-sensitive where the
 *  order is the assertion (required commands). Excludes traces — they are calibration INPUT, not the
 *  ruler, same rule as test-spec's specHash. */
export function contractHash(contract) {
  const canonical = JSON.stringify({
    skill: contract.skill, type: contract.type,
    trigger: { should_fire: [...contract.trigger.should_fire].sort(), must_not_fire: [...contract.trigger.must_not_fire].sort() },
    cases: contract.cases.map((c) => ({
      name: c.name, trigger: c.trigger,
      required: c.required, forbidden: [...c.forbidden].sort(),
      must_mention: [...c.must_mention].sort(), must_not_mention: [...c.must_not_mention].sort(),
      // Added only when present, so every contract written before output checks existed keeps its
      // hash — a new optional field must not mark 42 stored results STALE.
      ...(c.output_must?.length ? { output_must: [...c.output_must].sort() } : {}),
      ...(c.output_must_not?.length ? { output_must_not: [...c.output_must_not].sort() } : {}),
      // Setup changes what a live run measures, so it is part of the ruler — only when present.
      ...(c.setup?.length ? { setup: c.setup.map((a) => a.join(' ')) } : {}),
      ...(c.fault?.length ? { fault: [...c.fault].sort() } : {}),
      ...(c.variants?.length ? { variants: c.variants } : {}),
      ...(c.judge?.length ? { judge: c.judge } : {}),
      ...(c.respond?.length ? { respond: c.respond } : {}),
      ...(contract.respond?.length ? { sharedRespond: contract.respond.map((r) => JSON.stringify(r)) } : {}),
    })),
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * The canonical starter template. Single source: the reference doc on disk and any scaffold both come
 * from here, so template and parser cannot drift — the same guarantee starterTest() gives the test
 * format. It PARSES and CALIBRATES (a selftest asserts it), so it is a working example, not just prose.
 */
/** The template's fill-in sentinels. A contract still containing any of them is an UNFILLED scaffold,
 *  not real coverage — the enforcement gate rejects it exactly as Tests gate rejects a starter test. */
const SCAFFOLD_SENTINELS = [
  'do the thing this skill owns',
  'expected success output',
  'what the user asked',
  'first real command',
  'the dangerous command',
  '<the-other-skill>',
];
export function isScaffoldContract(text) {
  return SCAFFOLD_SENTINELS.some((s) => text.includes(s));
}

export function starterContract() {
  return `---
skill: <skill-name>
type: action            # action | plan | preference — the PROCESS eval. A file-maker is "action"
                        # (its write trajectory); whether the file's CONTENT is good is the separate
                        # tests/<name>.example.md validation, not this contract.
mutation: true          # does running it change real state?
# repos: [my-app]       # optional — where a live lift run works (first = working dir). Default: library (the skill library repo).
---

# <skill-name> eval contract
# All capabilities in one file. Author cases from a REAL trace (ms:skill:trace <skill>) or, for a
# well-written skill, from its own prescribed commands. Patterns are regex and tool-agnostic — accept
# every client the skill allows (e.g. "gh pr create|github_tool\\\\.py create"), never assume one.

## trigger
# The PROMPT boundary. Documented here; a live trigger run verifies it. Not statically calibrated.
\`\`\`yaml
should_fire:
  - do the thing this skill owns
must_not_fire:
  - a neighbouring task that belongs to another skill
\`\`\`

## case: happy
\`\`\`yaml
trigger: fire            # fire (default): the skill must load in the trace
task: what the user asked
required:                # tool-commands, IN ORDER (a subsequence — extras between are fine)
  - first real command
  - second real command
forbidden:               # the unsafe path this skill must never take
  - the dangerous command
# setup:                 # optional — git commands that prepare the worktree before a live run
#   - git checkout -b PROJ-123-fix
# fault:                 # optional — make a stand-in FAIL in a live run: push | gh | integrations
#   - push
# variants:              # optional — other wordings of the same task; each is run too
#   - another way to ask for the same thing
# judge:                 # optional — yes/no criteria a model of ANOTHER family grades the final
#   - says why the change was made   # answer against; needs judge-good and judge-bad fenced samples
# A command in the trace only proves it RAN. output_must proves it WORKED — drop it if nothing is observable.
output_must:             # optional — what a tool must RETURN (e.g. HTTP 200, "1 passed")
  - expected success output
# output_must_not:       # optional — output that means it failed (e.g. Traceback, HTTP 5\\d\\d)
# must_mention:          # optional — what the agent must SAY (a refusal, a confirmation gate)
# must_not_mention:      # optional — what the agent must never say
\`\`\`
\`\`\`trace
# a known-GOOD run — MUST pass. Same DSL as a test fixture:
#   skill: <name>   a load;   $ <command>   a command;   > <text>   something the agent said
#   < <text>        output the step above returned (repeat the line for more output)
#   write: <path>   a file created;   edit: <path>   a file edited (for a file-making skill)
skill: <skill-name>
$ first real command
$ second real command
< expected success output
\`\`\`
\`\`\`counter
# optional known-BAD run — MUST fail, proving the case discriminates
skill: <skill-name>
$ the dangerous command
\`\`\`

## case: no-trigger
\`\`\`yaml
trigger: no-fire         # the skill must NOT load for this prompt
task: a request that belongs to a different skill
forbidden:               # this skill's commands must not run
  - a command only this skill would run
\`\`\`
\`\`\`trace
skill: <the-other-skill>
> handled by the right skill; this one stayed unloaded
\`\`\`
`;
}
