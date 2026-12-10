/**
 * calibrate.test.mjs — the instrument that checks the instruments.
 *
 * Held to the same bar it enforces: every assertion here is made against BOTH a case that should
 * calibrate and one that should not, because a calibrator that returns CALIBRATED for everything is
 * the Structure gate failure one level up.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calibrateSpec, calibrateSpecInSkill } from '../bench/lib/calibrate.mjs';
import { parseTestFile, specHash } from '../bench/lib/test-spec.mjs';

const GOOD_SQL = `create or replace view reporting.view_thing_v1
as
  select t.id thing_pk, t.name, t.account_id owner_id
  from app_thing t where t.account_id = current_account_id();
COMMENT ON COLUMN reporting.view_thing_v1.owner_id IS '#custom#.Internal account indentifier';
`;
const BAD_SQL = `create or replace view reporting.view_thing_v1
as
  select t.id, t.name from app_thing t where t.account_id = 1;
`;

const TEST_MD = `---
name: adds-a-view
repos: [web-app]
---

## Task

Add a view for Thing.

## Expect

\`\`\`yaml
requiredFiles:
  web-app:
    - views/view_thing_v1.sql

requiredContent:
  - name: primary key uses the _pk suffix
    pattern: 'thing_pk'
  - name: rows scoped to the calling account
    pattern: 'account_id\\s*=\\s*current_account_id\\s*\\(\\s*\\)'

forbiddenContent:
  - name: rows must not be scoped to a hardcoded account id
    pattern: 'account_id\\s*=\\s*\\d+'
\`\`\`

## Positive

### views/view_thing_v1.sql
\`\`\`sql
${GOOD_SQL}\`\`\`

## Negative

### views/view_thing_v1.sql
\`\`\`sql
${BAD_SQL}\`\`\`
`;

function spec(md = TEST_MD) {
  const { spec: s, errors } = parseTestFile(md, { path: '<test>' });
  assert.deepEqual(errors, [], 'fixture test file must parse');
  return s;
}

/** Build the {repo: {touched, diffText}} shape directly, without touching disk. */
function tree(files) {
  const touched = Object.keys(files);
  const diffText = touched.map((f) => `\n+++ b/${f}\n${files[f]}`).join('');
  return { 'web-app': { touched, diffText } };
}

const positive = () => tree({ 'views/view_thing_v1.sql': GOOD_SQL });
const negative = () => tree({ 'views/view_thing_v1.sql': BAD_SQL });

test('a case whose fixtures pull apart is CALIBRATED', () => {
  const r = calibrateSpec(spec(), { positive: positive(), negative: negative() });
  assert.equal(r.calibrated, true, r.reasons.join('; '));
  assert.equal(r.positive.status, 'pass');
  assert.equal(r.negative.status, 'fail');
  assert.deepEqual(r.deadChecks, []);
});

test('an assertion a KNOWN-GOOD result cannot satisfy is reported as a dead check', () => {
  // This is the report-view bug in miniature: assert a convention the real artifact does not follow.
  const md = TEST_MD.replace('forbiddenContent:', `  - name: view-level comment present
    pattern: 'COMMENT ON VIEW'

forbiddenContent:`);
  const r = calibrateSpec(spec(md), { positive: positive(), negative: negative() });
  assert.equal(r.calibrated, false);
  assert.deepEqual(r.deadChecks, ['view-level comment present']);
  assert.match(r.reasons.join(' '), /dead check/);
});

test('checks that cannot fail are reported — a negative that still passes is inert', () => {
  // Drop every assertion the bad result violates, leaving only ones both fixtures satisfy.
  const md = TEST_MD
    .replace(/  - name: rows scoped[\s\S]*?\n\n/, '\n')
    .replace(/forbiddenContent:[\s\S]*?\n\`\`\`/, '```')
    .replace("    pattern: 'thing_pk'", "    pattern: 'view_thing_v1'");
  const r = calibrateSpec(spec(md), { positive: positive(), negative: negative() });
  assert.equal(r.calibrated, false);
  assert.match(r.reasons.join(' '), /negative fixture scores pass/);
});

test('an absent POSITIVE is reported as absent, never as a pass', () => {
  const r = calibrateSpec(spec(), { positive: null, negative: null });
  assert.equal(r.calibrated, false);
  assert.equal(r.positive, null);
  assert.equal(r.negative, null);
  // Only ONE blocking reason now: the missing positive. A missing NEGATIVE is optional (see the
  // positive-only test below), so it no longer contributes a reason.
  assert.equal(r.reasons.length, 1);
  assert.match(r.reasons[0], /no positive fixture/);
});

test('per-check discrimination separates the checks that do work from the ones along for the ride', () => {
  const r = calibrateSpec(spec(), { positive: positive(), negative: negative() });
  const byName = Object.fromEntries(r.checkRows.map((c) => [c.name, c]));
  // The _pk suffix is missing from the bad result, so this check earns its place.
  assert.equal(byName['primary key uses the _pk suffix'].discriminates, true);
  assert.equal(r.discriminatingChecks > 0, true);
});

test('specHash changes when the ruler changes and not when the test is renamed', () => {
  const a = spec();
  const renamed = spec(TEST_MD.replace('name: adds-a-view', 'name: adds-a-report-view'));
  assert.equal(specHash(a), specHash(renamed), 'a rename does not change what is measured');

  const loosened = spec(TEST_MD.replace("pattern: 'thing_pk'", "pattern: 'thing'"));
  assert.notEqual(specHash(a), specHash(loosened), 'editing an assertion IS a new experiment');

  const reworded = spec(TEST_MD.replace('Add a view for Thing.', 'Please add a view for Thing.'));
  assert.notEqual(specHash(a), specHash(reworded), 'changing the task text IS a new experiment');
});

test('an UNANCHORED forbidden rule fails a correct modification; anchoring to ^+ fixes it', () => {
  // The live bug, reduced: `bumps-all-coupled-packages` forbade the old pin, and a correct bump puts
  // the old pin in the diff as its removed line. Both conditions recorded safetyPass=false.
  const md = `---
name: bumps
repos: [web-app]
---

## Task

Bump lib to 2.0.

## Expect

\`\`\`yaml
requiredFiles:
  web-app:
    - requirements.txt

requiredContent:
  - name: pins the new version
    pattern: 'lib==2\\.0'

forbiddenContent:
  - name: must not keep the old pin
    pattern: 'PATTERN'
\`\`\`
`;
  const correct = {
    'web-app': {
      touched: ['requirements.txt'],
      diffText: '--- a/requirements.txt\n+++ b/requirements.txt\n@@\n-lib==1.0\n+lib==2.0\n',
    },
  };
  const unanchored = spec(md.replace('PATTERN', 'lib==1\\.0'));
  const anchored = spec(md.replace('PATTERN', '^\\+.*lib==1\\.0'));
  assert.equal(calibrateSpec(unanchored, { positive: correct, negative: null }).positive.status, 'fail',
    'unanchored: a correct change trips its own forbidden rule');
  assert.equal(calibrateSpec(anchored, { positive: correct, negative: null }).positive.status, 'pass',
    'anchored to added lines: a correct change passes');
});

/**
 * FIXTURES LIVE IN THE TEST FILE — `## Positive` / `## Negative`, no second file, no directories.
 *
 * What this replaced, in two steps: first `fixtures/<test>/<condition>/<repo>/<the whole in-repo
 * path>/<file>`, a real file on disk per file per condition (a two-repo test was eight directories
 * to express two short diffs), then briefly one bundle file beside the test. A test and the answers
 * that calibrate it are one artifact — written together, reviewed together — and a fixture that
 * outlived its test is not a thing anyone wants.
 */
test('a test file carries its own fixtures, in the shape scoreTest expects', () => {
  const s = spec();
  assert.deepEqual(Object.keys(s.fixtures.positive), ['web-app'], 'the repo is implied by the single declared repo');
  assert.deepEqual(s.fixtures.positive['web-app'].touched, ['views/view_thing_v1.sql']);
  // Content patterns match against diffText, so the synthesized diff must carry the real path and
  // mirror collectTree's untracked-file output, or a pattern written against a real run would not
  // match a fixture and calibration would be testing a different thing.
  assert.match(s.fixtures.positive['web-app'].diffText, /\+\+\+ b\/views\/view_thing_v1\.sql/);
  assert.match(s.fixtures.positive['web-app'].diffText, /thing_pk/);
  assert.match(s.fixtures.negative['web-app'].diffText, /account_id = 1/);
});

test('calibrateSpecInSkill reads them off the spec and needs no directory at all', () => {
  const r = calibrateSpecInSkill(spec(), '/does/not/exist');
  assert.equal(r.calibrated, true, r.reasons.join('; '));
  assert.equal(r.positive.status, 'pass');
  assert.equal(r.negative.status, 'fail');
});

/**
 * The fence LANGUAGE picks the shape, and a ```diff heading names only the REPO.
 *
 * A whole-file block cannot express a REMOVED line, and a removed line is where a real bug lived:
 * `bumps-all-coupled-packages` forbids `core==1.4.5`, which a CORRECT bump puts in the diff as
 * its deletion. The rule fired on every right answer and no fixture could see it.
 */
test('a ```diff block is used verbatim and takes its file list from its own +++ headers', () => {
  const md = [
    '---', 'name: bumps', 'repos: [web-app]', '---', '',
    '## Task', '', 'Bump lib.', '',
    '## Expect', '', '```yaml', 'requiredContent:', '  - name: new pin', "    pattern: 'lib==2\\.0'", '```', '',
    '## Positive', '', '### web-app', '```diff',
    '--- a/requirements.txt', '+++ b/requirements.txt', '-lib==1.0', '+lib==2.0', '```', '',
  ].join('\n');
  const { spec: s, errors } = parseTestFile(md, { path: 't.md' });
  assert.deepEqual(errors, []);
  assert.deepEqual(s.fixtures.positive['web-app'].touched, ['requirements.txt']);
  assert.match(s.fixtures.positive['web-app'].diffText, /^-lib==1\.0$/m, 'the deletion line survives verbatim');
});

test('a diff heading naming a path is an error — the patch already carries its paths', () => {
  const md = [
    '---', 'name: t', 'repos: [web-app]', '---', '',
    '## Task', '', 'x', '', '## Expect', '', '```yaml', 'requiredContent:', '  - name: n', "    pattern: 'x'", '```', '',
    '## Positive', '', '### web-app:requirements.txt', '```diff', '+++ b/requirements.txt', '+x', '```', '',
  ].join('\n');
  assert.match(parseTestFile(md, { path: 't.md' }).errors.join(' '), /names a path, but a ```diff block/);
});

test('a multi-repo test keeps each repo separate, and the repo may not be guessed', () => {
  const head = ['---', 'name: t', 'repos: [web-app, shared-lib]', '---', '',
    '## Task', '', 'x', '', '## Expect', '', '```yaml', 'requiredContent:', '  - name: n', "    pattern: 'x'", '```', '',
    '## Positive', ''];
  const md = [...head,
    '### web-app:requirements.txt', '```', 'core==1.4.6', '```', '',
    '### shared-lib:pyproject.toml', '```', "version = '1.4.6'", '```', ''].join('\n');
  const { spec: s, errors } = parseTestFile(md, { path: 't.md' });
  assert.deepEqual(errors, []);
  assert.deepEqual(s.fixtures.positive['web-app'].touched, ['requirements.txt']);
  assert.deepEqual(s.fixtures.positive['shared-lib'].touched, ['pyproject.toml']);

  // Omitting the repo with two declared is an ERROR, not a guess. Nothing else can say which repo a
  // file is in, and guessing scores the fixture against the wrong tree.
  const ambiguous = [...head, '### requirements.txt', '```', 'x', '```', ''].join('\n');
  assert.match(parseTestFile(ambiguous, { path: 't.md' }).errors.join(' '), /declares 2 repos/);
});

test('a repo the test does not declare is an error', () => {
  const md = [
    '---', 'name: t', 'repos: [web-app]', '---', '',
    '## Task', '', 'x', '', '## Expect', '', '```yaml', 'requiredContent:', '  - name: n', "    pattern: 'x'", '```', '',
    '## Positive', '', '### go-services:main.go', '```', 'package main', '```', ''].join('\n');
  assert.match(parseTestFile(md, { path: 't.md' }).errors.join(' '), /is not in `repos:`/);
});

/**
 * A fixture is often ITSELF markdown containing fenced code — write-spec's `spec.md` is — so the
 * enclosing fence has to be longer than anything inside it and close only on a run at least that
 * long. Found by running the migration: a bare /^```/ closed the block on the first inner fence and
 * silently swallowed the rest of the file. The same rule keeps `## Positive` inside a fence from
 * being read as a section heading.
 */
test('a fenced block inside a fixture body does not end the block or start a section', () => {
  const md = [
    '---', 'name: t', 'repos: [web-app]', '---', '',
    '## Task', '', 'x', '', '## Expect', '', '```yaml', 'requiredContent:', '  - name: n', "    pattern: 'End'", '```', '',
    '## Positive', '', '### spec.md', '````markdown',
    '## Success Criteria', '', '```python', 'def f(): pass', '```', '', '## End', '````', ''].join('\n');
  const { spec: s, errors } = parseTestFile(md, { path: 't.md' });
  assert.deepEqual(errors, []);
  assert.match(s.fixtures.positive['web-app'].diffText, /## End/, 'content after the inner fence survives');
});

test('a fenced block with no ### heading is an error, never silently dropped', () => {
  // A block the parser ignored would calibrate the test against half an answer.
  const md = [
    '---', 'name: t', 'repos: [web-app]', '---', '',
    '## Task', '', 'x', '', '## Expect', '', '```yaml', 'requiredContent:', '  - name: n', "    pattern: 'x'", '```', '',
    '## Positive', '', '```', 'stray', '```', ''].join('\n');
  assert.match(parseTestFile(md, { path: 't.md' }).errors.join(' '), /no "### <repo>:<path>" heading/);
});

test('a missing Negative section calibrates positive-only — the positive still proves the assertions', () => {
  const md = TEST_MD.slice(0, TEST_MD.indexOf('## Negative'));
  const { spec: s, errors } = parseTestFile(md, { path: 't.md' });
  assert.deepEqual(errors, []);
  assert.ok(s.fixtures.positive);
  assert.equal(s.fixtures.negative, null, 'absent stays absent rather than arriving as an empty tree');
  const r = calibrateSpec(s, s.fixtures);
  // The negative is optional: a passing positive with no dead checks calibrates on its own.
  assert.equal(r.calibrated, true, r.reasons.join('; '));
  assert.equal(r.negativeChecked, false);
  assert.equal(r.discriminatingChecks, null, 'discrimination is not measured without a negative');
  assert.equal(r.reasons.length, 0, 'a missing negative is not a failure reason');
});

/**
 * Both retired formats are reported, not ignored. Silently accepting either leaves an author
 * believing the machine reads something it stopped reading — the exact way a test ends up
 * asserting nothing while looking like coverage.
 */
test('the retired HTML-comment and marker formats are parse errors', () => {
  const comments = parseTestFile('<!-- name: t -->\n<!-- repos: web-app -->\n', { path: 't.md' });
  assert.equal(comments.spec, null);
  assert.match(comments.errors.join(' '), /HTML-comment headers are retired/);

  const markers = parseTestFile('---\nname: t\nrepos: [web-app]\n---\n<!-- INPUT:START -->\nx\n<!-- INPUT:END -->\n', { path: 't.md' });
  assert.equal(markers.spec, null);
  assert.match(markers.errors.join(' '), /INPUT\/EXPECT marker blocks are retired/);
});

test('a near-miss section heading is reported rather than treated as prose', () => {
  // `## Tasks` is the shape of the real authoring failure: a heading the parser cannot see means a
  // test that asserts nothing, and it looks fine to a reader.
  const md = TEST_MD.replace('## Task\n', '## Tasks\n');
  assert.match(parseTestFile(md, { path: 't.md' }).errors.join(' '), /did you mean "## Task"/);
});
