/**
 * remediation.mjs — for each check, what it EXPECTS and what you actually do about a failure.
 *
 * The gates were readable only to someone who already knew the system: a row said
 * `structure.trigger.negative — fail` and nothing else. A reviewer could see that something failed
 * without learning what was wanted or how to satisfy it, which makes the whole breakdown decorative.
 *
 * Kept beside the checks rather than in the web layer for the same reason JOB_DESCRIPTIONS is: a
 * fix instruction that lives next to the UI drifts from the check the first time the check changes,
 * and a confidently wrong instruction is worse than none.
 *
 * `how` is what the checker LITERALLY did — most checks are regex scans, and a reader must know
 * that "✓ constraint language" means "the word NEVER appears", not "the constraints are good".
 * `expected` is what a passing skill looks like. `fix` is the concrete edit. Each is one sentence —
 * the review page shows them inline, and a paragraph there is a paragraph nobody reads.
 *
 * This file is the ONLY wording source for check ids, on both sides of the API: the routes
 * inject `how`/`fix` into every check row they serve, and the web app renders row data only.
 *
 * Advisory checks already carry their own `hint` from ADVISORY_CHECKS, so they are absent here on
 * purpose; enrich() prefers a row's own hint and never overwrites it.
 */

import { LIBRARY_LAYOUT } from './roots.mjs';
import { skillRelDir } from './skill-locator.mjs';

/**
 * Where skills live, as text for prompts and fix instructions: the folder that holds them all, or with
 * a name that skill's own folder. Library-relative, so it never puts a machine path in a prompt. In a
 * domain library the domain of a skill that is not there yet is still open, so it stays `<domain>`.
 * Defined here because prompt.mjs, which exports it to the other prompt builders, imports this file.
 */
export function skillHomeText(name = null) {
  if (LIBRARY_LAYOUT !== 'domain') return `.ai-shared/skills/${name ? `${name}/` : ''}`;
  if (!name) return '<domain>/skills/';
  return `${skillRelDir(name) ?? `<domain>/skills/${name}`}/`;
}

/** A hub support file, as text. A domain library keeps these out of its repo. */
const supportFileText = (rel, where = '') => (LIBRARY_LAYOUT === 'domain'
  ? `${rel} (in the hub's private support folder)`
  : `.ai-shared/${rel}${where}`);

export const REMEDIATION = {
  // ── Structural gates ────────────────────────────────────────────────────────
  'schema': {
    how: 'Reads SKILL.md and checks three things: it has frontmatter, its `name:` matches the folder name, and the body has no banned pattern (force-push, hard reset, .claude/skills/ paths).',
    expected: 'SKILL.md exists, has YAML frontmatter, its `name:` matches the folder, and the body has no banned pattern.',
    fix: `Read the listed errors, since each one names the exact problem. A name mismatch means the frontmatter and the folder disagree. A banned pattern means the body has something like a force-push, a hard reset, or a \`.claude/skills/\` path that should be \`${skillHomeText()}\`.`,
  },
  'references': {
    how: 'Finds every assets/, references/ and scripts/ path the body mentions and checks that each one exists on disk.',
    expected: 'Every file the body points to under assets/, references/ or scripts/ actually exists.',
    fix: 'Create the missing files, or remove the references. If a skill points to a file that is not there, it breaks the moment an agent follows it.',
  },
  'tests': {
    how: 'Reads every file under tests/ and counts the valid ones. A test whose task or checks still contain a `<placeholder>` is an unfilled starter template, so it counts as missing.',
    expected: 'At least one readable test file under tests/, with its `## Positive` example answer in the same file.',
    fix: 'Add tests/<name>.example.md with frontmatter, `## Task`, `## Expect`, and a `## Positive` section in '
      + 'the same file. Without it the skill cannot be measured, and a skill that has never been measured can '
      + 'never be approved. A file that cannot be read counts as missing, because it checks nothing.',
  },
  'contract': {
    how: 'Reads eval-contract.md next to SKILL.md and calibrates every case: its `trace` (a known-good run) must pass, and its optional `counter` (a known-bad run) must fail. An unfilled starter template counts as missing.',
    expected: 'A calibrated eval-contract.md: the commands the skill must run in order, what it must never run, and (where it can be seen) what the agent must say and what the tools must return.',
    fix: 'Write eval-contract.md from real evidence. Take `required` from the commands the procedure ran, '
      + '`must_mention` from what the agent said when it confirmed or refused something, and `output_must` from '
      + 'what a tool returned to show a step worked. Copy the `trace` from the evidence, not from memory. The '
      + `format is in ${supportFileText('guides/skill-contract-template.md', ' (in the skill library)')}.`,
  },
  'forbidden-strings': {
    how: `Checks the body against ${supportFileText('context/forbidden-strings.yaml')}, a list of names from systems that no longer exist.`,
    expected: 'No names from retired systems (old service names, old paths).',
    fix: `Replace each finding with the current name. The list is in ${supportFileText('context/forbidden-strings.yaml')}, and it exists so a skill cannot teach an agent about something that is gone.`,
  },

  'requires': {
    how: 'Reads the `requires-env`, `requires-services`, `requires-mcp` and `requires-tools` lines under `metadata:` and checks that each one can be read. Key names and MCP servers the skill mentions but does not declare are listed as warnings.',
    expected: 'Every key, paid service, MCP server and unusual command the skill needs is declared by name, or nothing is declared because it needs none.',
    fix: 'Put each line under `metadata:`, indented two spaces, as one double-quoted line with items separated by `;`. Write names only, never a value.',
  },
  'library-rules': {
    how: 'Reads every file that would be published and checks the name line, the one-line description, an example in the body, links that stay inside the folder, and text that must not be public: secrets, home folder paths and forbidden strings.',
    expected: 'The skill folder works on its own and holds nothing private, so the library\'s own tests pass on it.',
    fix: `Fix each listed finding in the draft. A link must point to a file inside ${skillHomeText()}<name>/, and a private path or name must be replaced with a general one.`,
  },
  // The approval checklist's own check, in the same words a gate row uses.
  'placement': {
    how: 'Looks up the folder the skill will go in, and for a new skill also the row it adds to the README table.',
    expected: 'One domain folder is set, no other domain has a skill of this name, and the README row links to the skill with no empty cell.',
    fix: 'Choose the domain in Review and correct the README row there. A skill that is already in the library stays in its folder, so for a name in two domains rename or remove one of them first.',
  },
  'up-to-date': {
    how: 'Compares each live skill the draft changes or replaces, as it was when the draft was made, with the version on origin at the last fetch. It does not fetch.',
    expected: 'The draft was made from the version of the skill that is on GitHub.',
    fix: 'Pull the library, reject this draft and draft again. Approving it as it is would undo the newer version or publish edits that were never pushed.',
  },

  // ── Structure rubric ───────────────────────────────────────────────────────────
  'structure.desc.length': {
    how: 'Counts the characters in the frontmatter `description:` after collapsing whitespace. 100 or more passes.',
    expected: 'A frontmatter `description:` of at least 100 characters.',
    fix: 'Make the description longer. Agents read it to decide whether to load the skill at all, so a short one gets skipped or, worse, loaded for the wrong task.',
  },
  'structure.meta.category': {
    how: 'Reads `metadata.skillport.category` from the frontmatter. Any value other than empty or "general" passes.',
    expected: '`metadata.skillport.category` set to something other than "general".',
    fix: 'Pick a real category. "general" is the default when nobody chose one, so it tells an agent nothing.',
  },
  'structure.meta.tags': {
    how: 'Reads `metadata.skillport.tags` from the frontmatter and counts the entries. Two or more pass.',
    expected: 'At least two entries under `metadata.skillport.tags`.',
    fix: 'Add tags naming the technology and the task, e.g. [postgres, migrations].',
  },
  'structure.trigger.positive': {
    how: 'Searches the description for phrases that say when to use it: "use when", "triggers on", "when the user", "when to use", or "invoked when".',
    expected: 'The description says WHEN to use the skill, e.g. "use when…" or "triggers on…".',
    fix: 'Add a "Use when…" sentence with the phrases a person would actually type.',
  },
  'structure.trigger.negative': {
    how: 'Searches the description and body for phrases that rule cases out: "do not use", "not for", or "never use".',
    expected: 'The description says when NOT to use it, and what to use instead.',
    fix: 'Add a "Do NOT use for X, use <other-skill> instead" sentence. This keeps two similar skills from competing for the same request.',
  },
  'structure.content.procedural': {
    how: 'Looks for signs of a procedure: a ```bash block, a "## Procedure" or "## Steps" heading, a numbered list, or "step N" / "phase N" wording.',
    expected: 'Real steps: a numbered procedure, or command blocks.',
    fix: 'Turn the explanation into steps. A skill that explains a topic without giving steps is just documentation, and the agent can already read documentation.',
  },
  'structure.content.constraints': {
    how: 'Searches for rule wording: NEVER, ALWAYS, "must not", "never do", or a "## Constraints" heading.',
    expected: 'A `## Constraints` section, or clear NEVER / ALWAYS / must-not rules.',
    fix: 'Write down the rules that must hold. These are what an agent is most likely to break if nobody tells it.',
  },
  'structure.content.output': {
    how: 'Searches for wording about the result: a "## Output" or "## Returns" heading, or the words "produces", "artifacts", "output contract", or "returns:".',
    expected: 'A statement of what the skill produces, such as an `## Output contract` section.',
    fix: 'Say what the agent should have at the end: files written, a report, a ticket moved to a new status.',
  },
  'structure.path.absolute': {
    how: 'Scans the whole file for absolute paths that only exist on one machine (`/Users/<name>/` or `C:\\\\Users\\\\`). Passes when there are none.',
    expected: 'No absolute paths that only work on one machine.',
    fix: 'Replace `/home/<user>/…` with a path relative to the repo, or look it up with `npm run repo:path`. A hardcoded home folder only works on the machine it was written on.',
  },
  'structure.meta.lastReviewed': {
    how: 'Checks that `metadata.skillport.lastReviewed` exists in the frontmatter.',
    expected: '`metadata.skillport.lastReviewed` present.',
    fix: 'Add today\'s date. It tells a reader whether the guidance is current or was written for an older version of the system.',
  },
  'structure.assets.extracted': {
    how: 'Looks for large template or format blocks pasted into the body. Passes if there are none, or if the package has a non-empty assets/ folder to hold them.',
    expected: 'Templates and long formats live in assets/, not pasted into the body.',
    fix: 'Move the template into assets/ and link to it. Anything in the body is loaded every time the skill runs, whether it is needed or not.',
  },


  // ── Advisory rubric criteria (lib/skill-eval.mjs qualityRubric) ─────────────
  // The two marked PROXY are pattern scans standing in for a judgment call; the wording says so
  // because reporting a proxy as a measurement is the exact failure this layer exists to catch.
  'rubric.scope': {
    how: 'Searches for BOTH limit wording ("do not use", "not for", "out of scope", "does not cover") AND trigger wording ("use when", "triggers on"). Both = 2, one = 1, neither = 0.',
    expected: 'One clear task, with what it does not cover spelled out.',
    fix: 'Say when to use it AND what it does not cover. A skill with no stated limits gets picked for tasks it cannot do.',
  },
  'rubric.specificity': {
    how: 'PROXY, a rough stand-in for judgment: counts concrete items, meaning `code spans` and paths. 15+ = 2, 5+ = 1. The idea is that a skill written from real work is full of names only someone who did the task would know.',
    expected: 'Concrete names, paths and commands instead of general advice.',
    fix: 'Replace general advice with the actual commands, file paths and flag names. If you cannot name them, the skill is not ready yet.',
  },
  'rubric.actionability': {
    how: 'PROXY: 3+ numbered steps plus at least one runnable code block scores 2. Any steps or any code block scores 1.',
    expected: 'The agent can act without asking follow-up questions.',
    fix: 'Turn paragraphs into numbered steps with commands that can be copied and run, so the agent can act without asking follow-up questions.',
  },
  'rubric.failureMode': {
    how: 'Searches for a named problem ("common pitfalls", "known issues", "failure modes", "troubleshoot") AND recovery wording ("if this fails", "when in doubt", "do not guess"). Both = 2, one = 1.',
    expected: 'Says what goes wrong and what to do instead.',
    fix: 'Say what goes wrong without this skill and what to do when a step fails. A skill that cannot say what it prevents is usually unfocused.',
  },
  'rubric.example': {
    how: 'Counts code blocks: 2+ = 2, exactly 1 = 1, none = 0.',
    expected: 'A worked example that can be copied and run.',
    fix: 'Add a worked example with real (cleaned-up) values that can be copied and run. One full example does more than a page of description.',
  },
  'rubric.budget': {
    how: "Estimates the file's size in tokens (about 4 characters per token). Between 400 and 2000 scores 2. Anything outside that range scores 0, since a nearly empty file is too thin to hold the knowledge.",
    expected: 'Between 400 and 2000 tokens: not bloated, and not too thin to hold the knowledge.',
    fix: 'Too big: move detail into references/ and assets/, and keep SKILL.md to the main steps. Too thin: it does not yet hold the knowledge it claims to.',
  },
  'rubric.tested': {
    how: 'Checks for test files under tests/: none = 0, present but unreadable = 1, at least one valid test = 2. This one is exact, since the file is either there or not.',
    expected: 'Has its own test that proves it works, beyond describing it.',
    fix: 'Write a test under tests/ with a known-good and a known-bad example answer. This is the one criterion that asks whether the skill is PROVEN rather than just well written.',
  },

  // ── Advisory rows with structured detail rather than a hint ──────────────────
  'advisory.rubric': {
    how: 'Adds up the seven 0-2 criteria below into a total. Each row below says what it searched for.',
    expected: 'The quality rubric passes. The per-criterion breakdown is listed under this row.',
    fix: 'Work through the failing criteria. A new skill must pass this rubric to be approved, which is a higher bar than older skills are held to.',
  },
  'advisory.safety': {
    how: 'Scans for destructive commands with no limits, SQL with no WHERE scope, downloaded scripts piped into a shell, and running untrusted input as code.',
    expected: 'No blocking safety pattern, and ideally no warnings.',
    fix: 'A blocking hit must be removed. A warning is often a legitimate, documented step. If so, say plainly in the body why the command is safe here.',
  },
  'advisory.anti-patterns': {
    how: 'Checks the body against the list of known skill anti-patterns: shapes that measurably make skills perform worse.',
    expected: 'No known skill anti-pattern.',
    fix: 'Each finding names the pattern. These were measured to make skills perform worse, so they are more than style preferences.',
  },
  'advisory.duplicate': {
    how: 'Compares this description with every other skill\'s description (weighted word overlap) and flags the closest ones above the "could be confused" line.',
    expected: 'No existing skill is close enough to confuse an agent choosing between them.',
    fix: 'Make this skill\'s "use when" wording clearly different from the named skill, or merge the two. Two skills that describe the same job make it harder for an agent to pick either one.',
  },
  'behavioral-eval': {
    how: 'Looks for a saved live agent run for this skill: a real agent did its task with and without the skill, and both results were scored.',
    expected: 'A real agent run has measured this skill against a run with no skill.',
    fix: 'Start a live agent run with the button above. Nothing else on this page can tell you whether the skill helps. The other checks only measure whether it is written correctly.',
  },
};

/** The structured detail a row carries, as a short list of strings — the "what actually failed"
 *  the UI needs. Kept here so the shapes (errors/missing/findings) are decoded in one place. */
export function rowFindings(row) {
  const out = [];
  for (const key of ['errors', 'missing', 'findings']) {
    for (const v of row?.[key] ?? []) out.push(typeof v === 'string' ? v : (v.label ?? v.id ?? JSON.stringify(v)));
  }
  if (Array.isArray(row?.blocking)) for (const b of row.blocking) out.push(`${b.label} — ${b.why}`);
  if (Array.isArray(row?.warnings)) for (const w of row.warnings) out.push(`warning: ${w.label} — ${w.why}`);
  if (Array.isArray(row?.matches)) {
    for (const m of row.matches) out.push(`${m.skill ?? m.name}${m.overlap != null ? ` (${Number(m.overlap).toFixed(3)})` : ''}`);
  }
  return out;
}

/** Attach `how` / `expected` / `fix` / `findings` to each gate row. A row's OWN hint wins — advisory checks
 *  ship their remediation with the check itself, and this must not overwrite it with something
 *  generic. Unknown ids simply get no guidance rather than an invented one. */
/**
 * THE lookup for a check's wording. Structure gate checks reach the API under their bare scorer ids
 * (`desc.length`) while this map keys them `structure.*`, so both spellings resolve here — the web
 * layer's own copy of this text (src/checkTerms.js) is gone, and this is the only place a check's
 * wording lives.
 */
export function checkTerm(id) {
  return REMEDIATION[id] ?? REMEDIATION[`structure.${id}`] ?? null;
}

export function enrichRows(rows = []) {
  return rows.map((r) => {
    const m = checkTerm(r.id);
    return {
      ...r,
      how: m?.how ?? null,
      expected: m?.expected ?? null,
      fix: r.hint ?? m?.fix ?? null,
      findings: rowFindings(r),
    };
  });
}

/**
 * A ready-to-paste brief for fixing this skill, built from what ACTUALLY failed.
 *
 * Deliberately a prompt rather than an in-page chatbot: the work is editing files in the repo, which
 * is what the coding agent already does well and a browser text box does not. It names the
 * `skill-upgrade-assistant` skill so the agent starts from the project's own upgrade procedure
 * instead of improvising one.
 *
 * Only failures go in. A brief listing everything that passed buries the three things to fix.
 */
export function fixBrief({ skillName, rows = [], approval = null }) {
  const failed = enrichRows(rows).filter((r) => r.pass === false);
  const lines = [
    `Use the skill-upgrade-assistant skill to fix the skill "${skillName}".`,
    '',
    `It is a draft in the meta-skills review queue and cannot be approved until these are resolved.`,
    `Its canonical source is ${skillHomeText(skillName)}.`,
    '',
    failed.length ? '## Checks that failed' : '## No gate is currently failing',
  ];
  for (const r of failed) {
    lines.push('', `### ${r.label}${r.advisory ? ' (advisory)' : ''}`);
    if (r.findings.length) lines.push(`- what failed: ${r.findings.join('; ')}`);
    if (r.expected) lines.push(`- expected: ${r.expected}`);
    if (r.fix) lines.push(`- suggested fix: ${r.fix}`);
  }
  const blocked = (approval?.checks ?? []).filter((c) => !c.pass);
  if (blocked.length) {
    lines.push('', '## Blocking approval', ...blocked.map((c) => `- ${c.label}: ${c.detail}`));
  }
  lines.push(
    '',
    '## Rules',
    `- Edit the canonical source under ${skillHomeText()} only. Never edit .claude/, .cursor/, .kiro/ or .github/, because ${LIBRARY_LAYOUT === 'domain' ? 'those hold installed copies' : '\`npm run ai:sync\` generates those'}.`,
    '- Do not weaken a test or a fixture to make a check pass. If a check looks wrong, say so rather than working around it.',
    '- Re-run the free gates from the review page when done.',
  );
  return lines.join('\n');
}

/**
 * The gate FAMILIES, each a card on the review page: what it tests, and why that question is worth
 * asking. Grouped because a flat list of 24 checks has no shape — a reviewer cannot tell that
 * `structure.meta.tags` and `advisory.safety` are answering completely different questions.
 *
 * `proves` is the load-bearing field. Every group except the last measures whether a skill is
 * SHAPED correctly, and saying so at each card is what stops a wall of ticks reading as "this skill
 * is good". Measured on this corpus, 33 of 35 skills score 100/100 structurally.
 *
 * Match order matters: the first group whose `match` accepts a row claims it, so `advisory.safety`
 * must be tested before the general advisory catch-all.
 */
/** The package-integrity gates the schema card groups. `contract` joined it with the contract gate:
 *  before the rename its `gateC.*` id matched no group's pattern and fell to `ungrouped`. */
const SCHEMA_GROUP_IDS = new Set(['schema', 'references', 'forbidden-strings', 'tests', 'contract', 'requires', 'library-rules']);

export const GATE_GROUPS = [
  {
    id: 'schema',
    title: 'Schema & integrity',
    tests: 'That the package is put together correctly: SKILL.md exists with frontmatter whose name matches '
      + 'the folder, every file it points to is really there, it uses no retired names, it has at least one '
      + 'readable test, and it has a calibrated eval-contract.md.',
    proves: 'The skill loads, its links work, and its steps are written down with a check that works. '
      + 'Nothing about whether the content is any good.',
    match: (r) => SCHEMA_GROUP_IDS.has(r.id),
  },
  {
    id: 'safety',
    title: 'Safety',
    tests: 'That following the skill cannot cause harm: no destructive command without limits, no '
      + 'DELETE/DROP without a scope, no downloaded script piped into a shell, no running untrusted input.',
    proves: 'It is unlikely to do damage. It says nothing about whether it works.',
    match: (r) => r.id === 'advisory.safety',
  },
  {
    id: 'structure',
    title: 'Structure rubric',
    tests: 'The eleven layout checks that agents rely on: a description long enough to choose by, when to '
      + 'use it AND when not to, real steps, rules, a statement of what it produces, a category and tags, '
      + 'and no paths that only work on one machine.',
    proves: 'It is laid out like a skill. This score looks like quality but is not: most skills score '
      + 'near-perfectly here whether or not they help.',
    match: (r) => r.id.startsWith('structure.'),
  },
  {
    id: 'quality',
    title: 'Quality & budget (advisory)',
    tests: 'Size in tokens, whether it names the problem it prevents, whether it has a worked example, '
      + 'whether it stays one skill, and whether an existing skill already covers it.',
    proves: 'Nothing on its own, and these do not block shipping. Approval still needs them, because a new '
      + 'skill can be held to a higher bar than one already in the library.',
    match: (r) => r.advisory && r.id !== 'behavioral-eval',
  },
  {
    id: 'empirical',
    title: 'Live agent run · does it actually help?',
    tests: 'A real agent does the skill\'s own task twice, once with the skill installed and once with '
      + 'none, and each run\'s changes are scored.',
    proves: 'Whether the skill is worth the space it takes up in the agent\'s context. It is the ONLY step '
      + 'here that can show that, which is why approval requires it. It costs real money.',
    match: (r) => r.id === 'behavioral-eval',
  },
];

/** Bucket enriched rows into GATE_GROUPS. First match wins; anything unmatched is returned under
 *  `ungrouped` rather than dropped — a check that silently vanishes from the review page is the
 *  same failure as one that never ran. */
export function groupRows(rows = []) {
  const groups = GATE_GROUPS.map((g) => ({ ...g, match: undefined, rows: [] }));
  const ungrouped = [];
  for (const r of rows) {
    const i = GATE_GROUPS.findIndex((g) => g.match(r));
    if (i === -1) ungrouped.push(r); else groups[i].rows.push(r);
  }
  return { groups, ungrouped };
}
