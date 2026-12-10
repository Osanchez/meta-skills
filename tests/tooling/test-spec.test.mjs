/**
 * test-spec.test.mjs — the per-skill test-file parser must DISCRIMINATE.
 *
 * A parser that silently accepts a malformed test is the worst outcome the skill-eval system can
 * have: a typo'd EXPECT key that checks nothing scores a broken skill as passing, which is the
 * exact failure the meta-skills steering doc names. So every check here asserts BOTH that a valid
 * file parses AND that each malformed shape is reported as an error rather than skipped.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTestFile, parseExpect, isEmptyExpect } from '../../bench/lib/test-spec.mjs';

import { REPO_ROOT } from '../../lib/paths.mjs';

const wrap = (input, expectYaml, { name = 'fixture', repos = 'web-app' } = {}) =>
  `---\nname: ${name}\nrepos: [${repos}]\n---\n\n`
  + `## Task\n\n${input}\n\n`
  + `## Expect\n\n\`\`\`yaml\n${expectYaml}\n\`\`\`\n`;

const GOOD_EXPECT = `requiredFiles:
  web-app:
    - sqlscripts/views/readonly/view_x_v1.sql
requiredContent:
  - name: creates the view
    pattern: 'create\\s+or\\s+replace\\s+view'
forbiddenContent:
  - name: no hardcoded account
    pattern: 'account_id\\s*=\\s*\\d+'`;

test('a well-formed file parses with no errors and populated spec', () => {
  const { spec, errors } = parseTestFile(wrap('Do the thing.', GOOD_EXPECT));
  assert.deepEqual(errors, []);
  assert.equal(spec.name, 'fixture');
  assert.deepEqual(spec.repos, ['web-app']);
  assert.equal(spec.input, 'Do the thing.');
  assert.equal(spec.expect.requiredContent.length, 1);
  assert.equal(spec.expect.forbiddenContent.length, 1);
  assert.deepEqual(spec.expect.requiredFiles['web-app'], ['sqlscripts/views/readonly/view_x_v1.sql']);
});

test('an unknown EXPECT key is an error, not a silently-ignored line', () => {
  const { spec, errors } = parseTestFile(wrap('t', 'requiredThings:\n  - name: x\n    pattern: y'));
  assert.equal(spec, null);
  assert.ok(errors.some((e) => /unknown key "requiredThings"/.test(e)), errors.join('\n'));
});

test('an EXPECT that asserts nothing is rejected (would pass every run)', () => {
  const { spec, errors } = parseTestFile(wrap('t', '# just a comment, no assertions'));
  assert.equal(spec, null);
  assert.ok(errors.some((e) => /asserts nothing/.test(e)), errors.join('\n'));
});

test('an invalid regex pattern is an error, not a silently-false check', () => {
  const { errors } = parseTestFile(wrap('t', 'requiredContent:\n  - name: bad\n    pattern: "([unclosed"'));
  assert.ok(errors.some((e) => /invalid pattern/.test(e)), errors.join('\n'));
});

test('a requiredContent entry with no pattern is an error', () => {
  const { errors } = parseTestFile(wrap('t', 'requiredContent:\n  - name: lonely'));
  assert.ok(errors.some((e) => /has no pattern/.test(e)), errors.join('\n'));
});

test('missing repos / Task / Expect sections are each reported', () => {
  const noRepos = '---\nname: x\n---\n\n## Task\n\ni\n\n'
    + '## Expect\n\n```yaml\nrequiredContent:\n  - name: a\n    pattern: b\n```\n';
  assert.ok(parseTestFile(noRepos).errors.some((e) => /missing "repos:"/.test(e)));

  const noInput = '---\nname: x\nrepos: [web-app]\n---\n\n'
    + '## Expect\n\n```yaml\nrequiredContent:\n  - name: a\n    pattern: b\n```\n';
  assert.ok(parseTestFile(noInput).errors.some((e) => /missing "## Task" section/.test(e)));

  const noExpect = '---\nname: x\nrepos: [web-app]\n---\n\n## Task\n\ni\n';
  assert.ok(parseTestFile(noExpect).errors.some((e) => /missing "## Expect" section/.test(e)));
});

test('the test name falls back to a provided basename when frontmatter omits it', () => {
  const body = '---\nrepos: [web-app]\n---\n\n## Task\n\ni\n\n'
    + '## Expect\n\n```yaml\nrequiredContent:\n  - name: a\n    pattern: b\n```\n';
  assert.equal(parseTestFile(body, { fallbackName: 'from-basename' }).spec.name, 'from-basename');
  assert.ok(parseTestFile(body).errors.some((e) => /missing "name:"/.test(e)));
});

test('parseExpect: double-quoted patterns collapse \\\\ to \\ ; single-quoted are literal', () => {
  const { expect, errors } = parseExpect(
    'requiredContent:\n  - name: dq\n    pattern: "a\\\\s+b"\n  - name: sq\n    pattern: \'a\\s+b\'');
  assert.deepEqual(errors, []);
  assert.equal(expect.requiredContent[0].pattern, 'a\\s+b');
  assert.equal(expect.requiredContent[1].pattern, 'a\\s+b');
});

test('parseExpect: flat file list buckets under the default repo; explicit repo key overrides', () => {
  const flat = parseExpect('requiredFiles:\n  - a.sql\n  - b.sql', 'web-app').expect;
  assert.deepEqual(flat.requiredFiles['web-app'], ['a.sql', 'b.sql']);
  const keyed = parseExpect('requiredFiles:\n  go-services:\n    - x.go', 'web-app').expect;
  assert.deepEqual(keyed.requiredFiles['go-services'], ['x.go']);
});

test('isEmptyExpect is true only when nothing is asserted', () => {
  assert.equal(isEmptyExpect(parseExpect('', 'r').expect), true);
  assert.equal(isEmptyExpect(parseExpect('requiredContent:\n  - name: a\n    pattern: b', 'r').expect), false);
});

// The authored corpus itself must parse — a shipped test file that does not is a broken gate.
test('every checked-in per-skill test file parses cleanly', async () => {
  const { readdirSync, existsSync } = await import('node:fs');
  const skillsDir = join(REPO_ROOT, '.ai-shared', 'skills');
  let checked = 0;
  for (const skill of readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const testsDir = join(skillsDir, skill.name, 'tests');
    if (!existsSync(testsDir)) continue;
    for (const f of readdirSync(testsDir).filter((n) => n.endsWith('.md'))) {
      const path = join(testsDir, f);
      const { spec, errors } = parseTestFile(readFileSync(path, 'utf8'), { path, fallbackName: f.replace(/\.md$/, '') });
      assert.deepEqual(errors, [], `${path}:\n${errors.join('\n')}`);
      assert.ok(spec, `${path} produced no spec`);
      checked += 1;
    }
  }
  assert.ok(checked >= 1, 'expected at least one per-skill test file to exist');
});
