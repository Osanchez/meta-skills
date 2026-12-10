/**
 * skill-repos.test.mjs — every skill of ours names the repos it works in (or `all`), and `all`
 * means any registered repo for installs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateSkillPackage } from '../../tooling/validate.mjs';
import { supportsRepo, ANY_REPO } from '../../tooling/installs-lib.mjs';

function skill(t, reposBlock) {
  const dir = mkdtempSync(join(tmpdir(), 'skill-repos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'write-thing');
  mkdirSync(pkg);
  writeFileSync(join(pkg, 'SKILL.md'), `---\nname: write-thing\ndescription: |\n  Writes a thing.\nmetadata:\n  skillport:\n${reposBlock}    category: engineering\n---\n\n# Write thing\n`);
  return pkg;
}

const repoErrors = (r) => r.errors.filter((e) => e.includes('skillport.repos'));

test('a skill without metadata.skillport.repos fails validation, a third-party one does not', async (t) => {
  const pkg = skill(t, '');
  assert.equal(repoErrors(await validateSkillPackage(pkg, 'write-thing')).length, 1);
  assert.equal(repoErrors(await validateSkillPackage(pkg, 'write-thing', { external: true })).length, 0);
});

test('`all` and no tag allow any repo; named repos allow only themselves', () => {
  assert.equal(supportsRepo([ANY_REPO], 'go-services'), true);
  assert.equal(supportsRepo([], 'go-services'), true);
  assert.equal(supportsRepo(['web-app'], 'web-app'), true);
  assert.equal(supportsRepo(['web-app'], 'go-services'), false);
});
