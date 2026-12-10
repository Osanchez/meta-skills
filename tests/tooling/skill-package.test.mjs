/**
 * skill-package.test.mjs — a skill's tests/ must never travel with the distributed package.
 *
 * This exists because the leak it prevents is invisible and self-flattering: `openskills install`
 * and the IDE projection both copy a skill directory recursively, so an unfiltered copy puts the
 * test files — which contain every path and regex the run is graded on — inside the installed
 * skill, where the agent under test can read them. It would only leak in the WITH-skill condition,
 * so it would inflate measured lift in the direction that makes a skill look good.
 *
 * The exclusion must apply to the content hash and the copy together. Excluding it from only one
 * makes check-generated.mjs report every skill as drifted, so both are asserted here.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isExcludedFromPackage, packageCopyFilter, SKILL_PACKAGE_EXCLUDE } from '../../tooling/skill-package.mjs';
import { hashSkillDir } from '../../tooling/generate-skills.mjs';

function skillDir(t) {
  const root = mkdtempSync(join(tmpdir(), 'skill-pkg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'demo-skill');
  mkdirSync(join(dir, 'references'), { recursive: true });
  mkdirSync(join(dir, 'assets'), { recursive: true });
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo-skill\n---\nbody\n');
  writeFileSync(join(dir, 'references', 'notes.md'), 'reference content\n');
  writeFileSync(join(dir, 'assets', 'template.md'), 'asset content\n');
  writeFileSync(join(dir, 'tests', 'a-test.md'), 'ANSWER_KEY_REGEX_THAT_MUST_NOT_SHIP\n');
  return { root, dir };
}

test('tests/ and eval-contract.md are the excluded entries; real skill content is not', () => {
  // Both are the grader's instrument, never something an agent using the skill should read.
  assert.deepEqual(SKILL_PACKAGE_EXCLUDE, ['tests', 'eval-contract.md']);
  assert.equal(isExcludedFromPackage('eval-contract.md'), true);
  assert.equal(isExcludedFromPackage('references/eval-contract.md'), false);
  assert.equal(isExcludedFromPackage('tests'), true);
  assert.equal(isExcludedFromPackage('tests/a-test.md'), true);
  assert.equal(isExcludedFromPackage('tests/nested/deep.md'), true);
  assert.equal(isExcludedFromPackage('SKILL.md'), false);
  assert.equal(isExcludedFromPackage('references/notes.md'), false);
  assert.equal(isExcludedFromPackage('assets/template.md'), false);
  // A file merely NAMED tests.md, or a nested dir called tests, is not a top-level package entry.
  assert.equal(isExcludedFromPackage('tests.md'), false);
  assert.equal(isExcludedFromPackage('references/tests/x.md'), false);
});

test('a recursive copy with the filter drops tests/ and keeps everything else', (t) => {
  const { root, dir } = skillDir(t);
  const dest = join(root, 'installed');
  cpSync(dir, dest, { recursive: true, filter: packageCopyFilter(dir) });

  assert.equal(existsSync(join(dest, 'tests')), false, 'tests/ must not reach the installed copy');
  assert.equal(existsSync(join(dest, 'SKILL.md')), true);
  assert.equal(existsSync(join(dest, 'references', 'notes.md')), true, 'references/ must still ship');
  assert.equal(existsSync(join(dest, 'assets', 'template.md')), true, 'assets/ must still ship');
});

test('the content hash ignores tests/, so source and projected copy stay comparable', async (t) => {
  const { root, dir } = skillDir(t);
  const dest = join(root, 'projected');
  cpSync(dir, dest, { recursive: true, filter: packageCopyFilter(dir) });

  const before = await hashSkillDir(dir);
  assert.equal(before, await hashSkillDir(dest), 'source and filtered copy must hash identically');

  // Editing a test must not change the package hash — otherwise every test edit reports as drift.
  writeFileSync(join(dir, 'tests', 'a-test.md'), 'a completely different answer key\n');
  assert.equal(await hashSkillDir(dir), before, 'editing tests/ must not change the package hash');

  // Editing real content must still change it, or the hash is not checking anything.
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo-skill\n---\nchanged\n');
  assert.notEqual(await hashSkillDir(dir), before, 'editing SKILL.md must change the package hash');
});
