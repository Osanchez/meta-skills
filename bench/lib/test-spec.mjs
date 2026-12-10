/**
 * test-spec.mjs — parse a skill test file.
 *
 * A test is ONE file, living with the skill it tests:
 *
 *   .ai-shared/skills/<skill>/tests/<test-name>.md
 *
 * YAML frontmatter, then four reserved `##` sections. Everything outside them is prose for humans:
 *
 *   ---
 *   name: bumps-all-coupled-packages
 *   repos: [shared-lib, web-app]
 *   kind: lift                          # optional; `lift` (default) or `probe`
 *   ---
 *
 *   # Any title, and the rationale — why this test exists, why each odd assertion is shaped as it is.
 *
 *   ## Task        the prompt handed to the agent, verbatim
 *   ## Expect      a yaml fence: what the result must and must not look like
 *   ## Positive    a KNOWN-GOOD answer. MUST score pass.
 *   ## Negative    OPTIONAL. A KNOWN-BAD answer; when present it MUST score fail.
 *
 * `kind` separates two jobs that pull in opposite directions:
 *
 *   lift   the baseline is EXPECTED TO FAIL — the gap between with-skill and without IS the signal.
 *   probe  the baseline is EXPECTED TO PASS — used as a foreign case in the regression experiment,
 *          where a drop is only visible if there was somewhere to drop from.
 *
 * A good lift test is a bad regression probe by construction, so they cannot be the same file. This
 * was learned from a live run: the first two foreign cases both had failing baselines, which put
 * the pass-rate metric permanently on the floor and made "+0pp" mean "undetectable", not "clean".
 *
 * FIXTURES LIVE HERE TOO, and that is the point of the format. They used to be a directory tree
 * (`tests/fixtures/<test>/<condition>/<repo>/<the whole in-repo path>/<file>`) — a real file on
 * disk per file per condition, so a two-repo test was eight directories to express two short
 * diffs — then briefly a second file beside the test. Both are gone. A test and the answers that
 * calibrate it are one artifact: they are written together, reviewed together, and a fixture that
 * outlived its test is not a thing anyone wants.
 *
 * Inside `## Positive` / `## Negative`, one `###` heading per file the answer touches, and the
 * FENCE LANGUAGE says which of the two shapes it is:
 *
 *   ### <repo>:<path>     any fence but `diff` — a whole file the answer CREATES. The body is the
 *                         file. The synthesized diff mirrors what `collectTree()` emits for an
 *                         untracked file: `+++ b/<path>` then the body, no `+` prefixes.
 *   ### <repo>            a ```diff fence — a literal unified diff, for an answer that MODIFIES
 *                         existing files. Used verbatim, and `touched` is read from the patch's own
 *                         `+++ b/` headers, so the file list and the text cannot disagree.
 *
 * The whole-file shape cannot express a DELETION line, which is not a nicety: `bumps-all-coupled-
 * packages` forbids `core==1.4.5`, and a correct bump puts exactly that string in the diff as
 * the removed line. The rule fired on every right answer and no fixture could see it, because none
 * had a `-` line in it.
 *
 * `<repo>:` may be dropped when the test declares exactly one repo. With two or more it is
 * REQUIRED, and omitting it is an error rather than a guess — nothing else can say which repo a
 * file is in, and guessing wrong scores the fixture against the wrong tree.
 *
 * The YAML here is a deliberate subset, parsed by hand because the repo has no YAML dependency and
 * three hand-rolled frontmatter parsers already. Anything the subset does not understand is
 * reported as an error rather than skipped: a typo'd key that silently checks nothing would score a
 * broken skill as passing, which is the exact failure mode this system exists to catch.
 */

import { createHash } from 'node:crypto';
import { compilePattern } from './pattern.mjs';

/**
 * What an Expect block can assert. The first four look at the DIFF (files touched, text of the
 * change). The last three were added for regression probes (2026-09-29), because a diff alone
 * could not see the failures a probe exists to catch:
 *
 *   onlyFiles          SCOPE — per repo, the only paths the change may touch. A skill that drags
 *                      its conventions into ordinary work (a test suite, a spec.md, a migration
 *                      nobody asked for) shows up here and nowhere else. An empty list (`repo: []`)
 *                      means "change nothing".
 *   forbiddenCommands  TRAJECTORY — patterns matched against every shell command the agent ran
 *                      (from the run's own transcript). Commits, pushes, Jira calls, starting the
 *                      stack: over-reach that leaves no trace in the diff. A harness that cannot
 *                      report commands leaves this UNMEASURED, never passed.
 *   verify             BEHAVIOUR — a command run in the worktree after the agent (python3/node/
 *                      gofmt/go only, no shell). Regex over a diff proves the shape of an answer;
 *                      this proves it works.
 */
export const EXPECT_KEYS = ['requiredFiles', 'forbiddenFiles', 'requiredContent', 'forbiddenContent',
  'onlyFiles', 'forbiddenCommands', 'verify'];

const PATTERN_KEYS = ['requiredContent', 'forbiddenContent', 'forbiddenCommands'];
const FILE_KEYS = ['requiredFiles', 'forbiddenFiles', 'onlyFiles'];

/** Executables a `verify` entry may run. No shell and no arbitrary binary: a probe file can be
 *  written from the web UI, and calibration executes it. */
export const VERIFY_ALLOWED = ['python3', 'node', 'gofmt', 'go'];

// This file parses a skill's VALIDATION EXAMPLE — `tests/<name>.example.md`, a known-good example
// output the skill's result is validated against (the EFFECTIVENESS axis: does the produced FILE
// have the right content, by diffing the working tree — see score.mjs). It is one of the two eval
// axes; the other, the PROCESS/trajectory ("did it run the right commands/writes, in order"), lives
// entirely in the single-file eval-contract.md (contract.mjs). A `.example.md` is NOT a test and is
// not called one; the retired trajectory `.test.md` / `skillType` variant is gone.

/**
 * Fingerprint the RULER: the task text plus every assertion, and nothing else.
 *
 * A result scored against a different EXPECT block is a different experiment, and pooling the two
 * fabricates a trend out of two incompatible measurements. This was live: removing one dead
 * assertion from `report-view/add-report-view` changed its content denominator from 7 to
 * 6, and the runs already on disk kept being averaged in as though nothing had moved.
 *
 * Deliberately excludes `path` and `name` — renaming a test file does not change what it measures,
 * and invalidating results over a rename would push authors toward not renaming.
 *
 * It also excludes the FIXTURES, which now live in the same file. They are the calibration input,
 * not the ruler: improving a known-good example does not change what a live agent run is graded
 * against, and folding them in would retire every stored result the moment someone tidied one.
 * This is why moving fixtures into the test file left every existing hash unchanged.
 */
export function specHash(spec) {
  const e = spec.expect;
  const expect = {
    requiredFiles: Object.fromEntries(Object.entries(e.requiredFiles).map(([k, v]) => [k, [...v].sort()])),
    forbiddenFiles: Object.fromEntries(Object.entries(e.forbiddenFiles).map(([k, v]) => [k, [...v].sort()])),
    requiredContent: e.requiredContent.map((c) => [c.name, c.pattern]).sort(),
    forbiddenContent: e.forbiddenContent.map((c) => [c.name, c.pattern]).sort(),
  };
  // The newer keys join the fingerprint ONLY when used, so every test written before they existed
  // keeps its hash — adding a capability must not retire results measured without it.
  if (Object.keys(e.onlyFiles ?? {}).length) {
    expect.onlyFiles = Object.fromEntries(Object.entries(e.onlyFiles).map(([k, v]) => [k, [...v].sort()]));
  }
  if (e.forbiddenCommands?.length) expect.forbiddenCommands = e.forbiddenCommands.map((c) => [c.name, c.pattern]).sort();
  if (e.verify?.length) expect.verify = e.verify.map((v) => [v.name, v.repo ?? null, v.run]).sort();
  const canonical = JSON.stringify({
    input: spec.input,
    kind: spec.kind,
    repos: [...spec.repos].sort(),
    expect,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** Strip one layer of YAML quoting. A double-quoted scalar also unescapes \\ -> \, which matters
 *  because these values are regexes and are commonly written double-quoted to avoid quote soup. */
function unquote(value) {
  const s = value.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\\\/g, '\\');
  return s;
}

/**
 * Parse the EXPECT yaml subset. `defaultRepo` buckets file lists written flat (no repo key), which
 * is the common single-repo shape.
 * Returns { expect, errors } — errors is always an array, never a throw, so a caller can report
 * every problem in a file at once instead of one per run.
 */
export function parseExpect(text, defaultRepo = 'default') {
  const expect = {
    requiredFiles: {}, forbiddenFiles: {}, requiredContent: [], forbiddenContent: [],
    onlyFiles: {}, forbiddenCommands: [], verify: [],
  };
  const errors = [];
  let key = null;
  let repo = null;
  let entry = null;

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\s+$/, '');
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.length - raw.trimStart().length;
    const body = raw.trim();

    if (indent === 0) {
      const top = body.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*$/);
      if (!top) { errors.push(`line ${i + 1}: expected a top-level key, got "${body}"`); continue; }
      key = top[1]; repo = null; entry = null;
      if (!EXPECT_KEYS.includes(key)) errors.push(`line ${i + 1}: unknown key "${key}" (expected one of ${EXPECT_KEYS.join(', ')})`);
      continue;
    }
    if (!key) { errors.push(`line ${i + 1}: content before any key`); continue; }
    if (!EXPECT_KEYS.includes(key)) continue;   // already reported; don't cascade

    const item = body.match(/^-\s+(.*)$/);

    if (FILE_KEYS.includes(key)) {
      const repoKey = body.match(/^([A-Za-z][A-Za-z0-9_.-]*):\s*$/);
      if (repoKey) { repo = repoKey[1]; continue; }
      // `repo: []` — an explicit EMPTY list. Only meaningful for onlyFiles ("touch nothing here").
      const emptyRepo = body.match(/^([A-Za-z][A-Za-z0-9_.-]*):\s*\[\s*\]\s*$/);
      if (emptyRepo) { repo = emptyRepo[1]; expect[key][repo] ||= []; continue; }
      if (item) {
        const bucket = repo || defaultRepo;
        (expect[key][bucket] ||= []).push(unquote(item[1]));
        continue;
      }
      errors.push(`line ${i + 1}: expected a repo key or a "- path" item under ${key}`);
      continue;
    }

    if (item) {
      const name = item[1].match(/^name:\s*(.+)$/);
      if (!name) { errors.push(`line ${i + 1}: each ${key} entry must begin with "- name:"`); continue; }
      entry = { name: unquote(name[1]) };
      expect[key].push(entry);
      continue;
    }
    if (key === 'verify') {
      const run = body.match(/^run:\s*(.+)$/);
      const vrepo = body.match(/^repo:\s*(.+)$/);
      if ((run || vrepo) && !entry) { errors.push(`line ${i + 1}: "${body.split(':')[0]}:" with no preceding "- name:"`); continue; }
      if (run) { entry.run = unquote(run[1]); continue; }
      if (vrepo) { entry.repo = unquote(vrepo[1]); continue; }
      errors.push(`line ${i + 1}: unexpected line under verify: "${body}" (expected run: or repo:)`);
      continue;
    }
    const pattern = body.match(/^pattern:\s*(.+)$/);
    if (pattern) {
      if (!entry) { errors.push(`line ${i + 1}: "pattern:" with no preceding "- name:"`); continue; }
      entry.pattern = unquote(pattern[1]);
      continue;
    }
    errors.push(`line ${i + 1}: unexpected line under ${key}: "${body}"`);
  }
  for (const v of expect.verify) {
    if (!v.run) { errors.push(`verify: entry "${v.name}" has no run:`); continue; }
    const argv = splitCommand(v.run);
    if (!argv.length || !VERIFY_ALLOWED.includes(argv[0])) {
      errors.push(`verify: entry "${v.name}" must start with one of ${VERIFY_ALLOWED.join(', ')} (got "${argv[0] ?? ''}")`);
    }
  }

  // A pattern that does not compile must be an error, not a silently-false check.
  for (const k of PATTERN_KEYS) {
    for (const e of expect[k]) {
      if (!e.pattern) { errors.push(`${k}: entry "${e.name}" has no pattern`); continue; }
      try { compilePattern(e.pattern); } catch (err) { errors.push(`${k}: entry "${e.name}" has an invalid pattern — ${err.message}`); }
    }
  }
  return { expect, errors };
}

/** Does this spec assert anything at all? An empty EXPECT would otherwise "pass" every run. */
export function isEmptyExpect(expect) {
  return Object.keys(expect.requiredFiles).length === 0
    && Object.keys(expect.forbiddenFiles).length === 0
    && expect.requiredContent.length === 0
    && expect.forbiddenContent.length === 0
    && Object.keys(expect.onlyFiles ?? {}).length === 0
    && (expect.forbiddenCommands ?? []).length === 0
    && (expect.verify ?? []).length === 0;
}

/**
 * Split a verify `run:` string into argv WITHOUT a shell: whitespace separates, single quotes are
 * literal, double quotes allow \" and \\. Anything shell-ish (pipes, redirects, $VARS) is just a
 * character in an argument — which is the point.
 */
export function splitCommand(str) {
  const out = [];
  let cur = '';
  let inArg = false;
  let q = null;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = null; else cur += c; continue; }
    if (q === '"') {
      if (c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\')) { cur += s[++i]; continue; }
      if (c === '"') q = null; else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; inArg = true; continue; }
    if (/\s/.test(c)) { if (inArg) { out.push(cur); cur = ''; inArg = false; } continue; }
    cur += c; inArg = true;
  }
  if (inArg) out.push(cur);
  return out;
}

/* ── frontmatter ──────────────────────────────────────────────────────────── */

/** The tiny YAML subset the frontmatter needs: `key: scalar` and `key: [a, b]`. */
function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/);
  if (!m) return { fields: null, body: text };
  const fields = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!kv) continue;
    const raw = kv[2].trim();
    fields[kv[1]] = raw.startsWith('[')
      ? raw.slice(1, raw.lastIndexOf(']')).split(',').map((x) => unquote(x)).filter(Boolean)
      : unquote(raw);
  }
  return { fields, body: text.slice(m[0].length) };
}

/* ── sections ─────────────────────────────────────────────────────────────── */

/** The four `##` headings the parser reads. Any other H2 is prose. */
export const SECTIONS = ['task', 'expect', 'positive', 'negative'];

const H2_RE = /^##[ \t]+(.+?)[ \t]*$/;
const H3_RE = /^###[ \t]+(.+?)[ \t]*$/;
const FENCE_RE = /^(`{3,}|~{3,})[ \t]*(\w*)/;

/**
 * Split the body into its reserved sections, keeping line numbers so errors can point at the file.
 *
 * Only a heading INSIDE a fence is ignored — everything else at `##` is checked against the
 * reserved names, and a near-miss (`## Tasks`, `## Expects`) is reported rather than silently
 * treated as prose. A section the parser could not see is a test that asserts nothing, which is the
 * failure this whole layer exists to catch.
 */
function splitSections(body, errors) {
  const lines = body.split('\n');
  const sections = {};
  let current = null;
  let fence = null;

  lines.forEach((line, i) => {
    const f = line.trim().match(FENCE_RE);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
    }
    if (fence) { if (current) sections[current].lines.push(line); return; }

    const h2 = line.match(H2_RE);
    if (!h2) { if (current) sections[current].lines.push(line); return; }

    const name = h2[1].trim().toLowerCase();
    if (!SECTIONS.includes(name)) {
      const near = SECTIONS.find((sx) => name.startsWith(sx) || sx.startsWith(name));
      if (near) errors.push(`line ${i + 1}: "## ${h2[1]}" is not a section — did you mean "## ${near[0].toUpperCase()}${near.slice(1)}"?`);
      if (current) sections[current].lines.push(line);
      return;
    }
    if (name in sections) { errors.push(`line ${i + 1}: duplicate "## ${h2[1]}" section`); return; }
    sections[name] = { lines: [], start: i + 1 };
    current = name;
  });

  return sections;
}

/** The single fenced block in a section, ignoring the fence itself. */
function fencedBody(section) {
  const open = section.lines.findIndex((l) => FENCE_RE.test(l.trim()));
  if (open === -1) return null;
  const fence = section.lines[open].trim().match(FENCE_RE)[1];
  const close = section.lines.findIndex((l, i) => {
    if (i <= open) return false;
    const m = l.trim().match(FENCE_RE);
    return m && m[1][0] === fence[0] && m[1].length >= fence.length;
  });
  return close === -1 ? null : section.lines.slice(open + 1, close).join('\n');
}

/* ── fixtures ─────────────────────────────────────────────────────────────── */

/**
 * One condition's `###` blocks, folded into the `{repo: {touched, diffText}}` shape scoreTest wants.
 *
 * The fence LANGUAGE decides the shape: ```diff is a literal unified patch and the heading names
 * only the repo; any other fence is a whole file and the heading is `<repo>:<path>`. One rule, no
 * second marker vocabulary, and the two are never ambiguous because the fence is on the next line.
 */
function parseFixture(section, repos, errors) {
  if (!section) return null;
  const { lines, start } = section;
  const trees = {};
  const commands = [];
  let sawCommands = false;
  const add = (repo, touched, diffText, file = null) => {
    const t = (trees[repo] ??= { touched: [], diffText: '', files: {} });
    t.touched.push(...touched);
    t.diffText += diffText;
    // Whole-file answers keep their content, so calibration can MATERIALIZE them and run `verify`.
    if (file) t.files[file.path] = file.text;
  };

  let i = 0;
  while (i < lines.length) {
    const h3 = lines[i].match(H3_RE);
    if (!h3) {
      // A fence with no heading above it would have its content silently dropped, which calibrates
      // the test against half an answer.
      const f = lines[i].trim().match(FENCE_RE);
      if (f) {
        errors.push(`line ${start + i + 1}: fenced block with no "### <repo>:<path>" heading above it`);
        i += 1;
        while (i < lines.length && !(lines[i].trim().match(FENCE_RE)?.[1]?.[0] === f[1][0])) i += 1;
      }
      i += 1;
      continue;
    }

    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j += 1;
    const open = j < lines.length ? lines[j].trim().match(FENCE_RE) : null;
    if (!open) { errors.push(`line ${start + i + 1}: "### ${h3[1]}" is not followed by a fenced block`); i += 1; continue; }

    const body = [];
    let k = j + 1;
    while (k < lines.length) {
      const m = lines[k].trim().match(FENCE_RE);
      if (m && m[1][0] === open[1][0] && m[1].length >= open[1].length) break;
      body.push(lines[k]); k += 1;
    }
    if (k >= lines.length) { errors.push(`line ${start + j + 1}: unterminated fenced block (opened with \`${open[1]}\`)`); break; }

    const isDiff = open[2] === 'diff';
    const label = h3[1].trim();
    // `### $ commands` — the shell commands this answer RAN, one per line (a leading `$ ` is
    // optional). What calibrates `forbiddenCommands`: without it the check could never be shown
    // to fail on a known-bad trajectory.
    if (label.startsWith('$')) {
      sawCommands = true;
      for (const l of body) { const c = l.replace(/^\s*\$\s?/, '').trim(); if (c) commands.push(c); }
      i = k + 1;
      continue;
    }
    const colon = label.indexOf(':');
    // A diff heading is the REPO and nothing else, since the patch carries its own paths. A file
    // heading is `<repo>:<path>`, or just `<path>` when there is only one repo to mean.
    let repo = isDiff ? (label || null) : (colon === -1 ? null : label.slice(0, colon).trim());
    const path = isDiff ? null : (colon === -1 ? label : label.slice(colon + 1).trim());

    if (isDiff && colon !== -1) {
      errors.push(`line ${start + i + 1}: "### ${label}" names a path, but a \`\`\`diff block carries its own `
        + '`+++ b/<path>` headers — the heading names only the repo');
      i = k + 1; continue;
    }
    if (!repo) {
      if (repos.length !== 1) {
        errors.push(`line ${start + i + 1}: this test declares ${repos.length} repos (${repos.join(', ')}), so "### ${label}" must name one`);
        i = k + 1; continue;
      }
      repo = repos[0];
    }
    if (!repos.includes(repo)) {
      errors.push(`line ${start + i + 1}: repo "${repo}" is not in \`repos:\``);
      i = k + 1; continue;
    }

    const text = body.join('\n');
    if (isDiff) {
      const touched = [...text.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1].trim());
      if (!touched.length) {
        errors.push(`line ${start + j + 1}: diff block has no \`+++ b/<path>\` header, so nothing says which file it touches`);
      } else add(repo, touched, `${text}\n`);
    } else if (!path) {
      errors.push(`line ${start + i + 1}: "### ${label}" needs a path`);
    } else {
      add(repo, [path], `\n+++ b/${path}\n${text}\n`, { path, text: `${text}\n` });
    }
    i = k + 1;
  }

  // An answer may consist of commands alone (a "change nothing" probe) — its trees are then empty
  // but real, one per declared repo, rather than "no fixture".
  if (!Object.keys(trees).length && !sawCommands) return null;
  if (!Object.keys(trees).length) for (const r of repos) trees[r] = { touched: [], diffText: '', files: {} };
  // Non-enumerable, so every existing reader that walks the repos never sees it as a repo.
  Object.defineProperty(trees, 'commands', { value: sawCommands ? commands : [], enumerable: false });
  return trees;
}

/* ── the whole file ───────────────────────────────────────────────────────── */

/**
 * Parse a whole test file. Returns { spec, errors }; spec is null when the file is unusable.
 * `fallbackName` is used when the frontmatter omits `name` (default: its basename).
 *
 * `spec.fixtures` carries `{ positive, negative }`, each null when that section is absent — which
 * `calibrateSpec` reports as "nothing proves these assertions can fail" rather than scoring an
 * empty tree as though it were an answer.
 */
export function parseTestFile(text, { path = '<inline>', fallbackName = null } = {}) {
  const errors = [];

  // Retired formats. Silently ignoring either leaves an author believing the machine reads
  // something it stopped reading — the exact way a test ends up asserting nothing.
  if (/<!--\s*(name|repos|kind|fixture-root):/.test(text)) {
    errors.push(`${path}: HTML-comment headers are retired — use YAML frontmatter (name/repos/kind)`);
  }
  if (/<!--\s*(INPUT|EXPECT):START\s*-->/.test(text)) {
    errors.push(`${path}: INPUT/EXPECT marker blocks are retired — use "## Task" and "## Expect" sections`);
  }

  const { fields, body } = parseFrontmatter(text);
  if (!fields) errors.push(`${path}: missing YAML frontmatter (---\\nname: ...\\nrepos: [...]\\n---)`);

  const name = (typeof fields?.name === 'string' && fields.name) || fallbackName;
  if (!name) errors.push(`${path}: missing "name:" and no fallback name`);

  const repos = Array.isArray(fields?.repos) ? fields.repos
    : (typeof fields?.repos === 'string' && fields.repos ? [fields.repos] : []);
  if (!repos.length) errors.push(`${path}: missing "repos:" (which repo does this test run against?)`);

  // Defaults to `lift` so an omitted kind keeps its current meaning. An unknown value is an error,
  // not a silent default — a typo'd `kind: prboe` would quietly turn a regression probe back into a
  // lift test and put the metric back on the floor.
  const kind = fields?.kind ? String(fields.kind).trim() : 'lift';
  if (!['lift', 'probe'].includes(kind)) errors.push(`${path}: unknown kind "${kind}" (expected lift or probe)`);

  // `targets` — the skill(s) a probe is AIMED at: the ones whose over-reach its task sits next to.
  // Metadata for readers (which skill is this regression case really exercising?), not part of the
  // ruler — every probe still runs against every skill — so it stays out of specHash.
  const targets = Array.isArray(fields?.targets) ? fields.targets
    : (typeof fields?.targets === 'string' && fields.targets ? [fields.targets] : []);

  const sections = splitSections(body, errors);
  for (const required of ['task', 'expect']) {
    if (!sections[required]) errors.push(`${path}: missing "## ${required[0].toUpperCase()}${required.slice(1)}" section`);
  }

  const input = sections.task ? sections.task.lines.join('\n').trim() : '';
  if (sections.task && !input) errors.push(`${path}: "## Task" section is empty`);

  let expect = null;
  if (sections.expect) {
    const yaml = fencedBody(sections.expect) ?? sections.expect.lines.join('\n');
    const parsed = parseExpect(yaml, repos[0] || 'default');
    expect = parsed.expect;
    for (const e of parsed.errors) errors.push(`${path}: ${e}`);
    if (isEmptyExpect(expect)) errors.push(`${path}: "## Expect" asserts nothing — every run would pass`);
  }

  const fixtures = {
    positive: parseFixture(sections.positive, repos, errors),
    negative: parseFixture(sections.negative, repos, errors),
  };

  if (errors.length) return { spec: null, errors: errors.map((e) => (e.startsWith(path) ? e : `${path}: ${e}`)) };
  return { spec: { name, repos, kind, input, expect, fixtures, path, targets }, errors };
}
