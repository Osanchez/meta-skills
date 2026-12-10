/**
 * discover.test.mjs — per-skill test discovery must count real tests and surface parse errors,
 * never silently drop a malformed file (a test that checks nothing is the failure this guards).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { discoverSkillTests, discoverSkillTestsFor } from '../../bench/lib/discover.mjs';

import { REPO_ROOT } from '../../lib/paths.mjs';

const VALID = `---\nname: t\nrepos: [web-app]\n---\n\n`
  + `## Task\n\ndo it\n\n`
  + `## Expect\n\n\`\`\`yaml\nrequiredContent:\n  - name: a\n    pattern: alpha\n\`\`\`\n`;
const BROKEN = `---\nname: b\nrepos: [web-app]\n---\n\n`
  + `## Task\n\ni\n\n`
  + `## Expect\n\n\`\`\`yaml\nbogusKey:\n  - name: a\n    pattern: b\n\`\`\`\n`;

test('discoverSkillTestsFor: valid file → spec; broken file → error, not a dropped spec', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-disc-'));
  try {
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'tests', 'ok.md'), VALID);
    writeFileSync(join(dir, 'tests', 'bad.md'), BROKEN);
    const r = discoverSkillTestsFor(dir);
    assert.equal(r.specs.length, 1);
    assert.equal(r.specs[0].name, 't');
    assert.ok(r.errors.length >= 1);
    assert.ok(r.errors.some((e) => /unknown key/.test(e)));
    assert.equal(r.files.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('discoverSkillTestsFor: a skill with no tests/ dir is empty, not an error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-disc-'));
  try {
    const r = discoverSkillTestsFor(dir);
    assert.deepEqual(r, { specs: [], errors: [], files: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('discoverSkillTests: omits skills without tests/, includes those with', () => {
  const root = mkdtempSync(join(tmpdir(), 'app-disc-root-'));
  try {
    mkdirSync(join(root, 'with', 'tests'), { recursive: true });
    writeFileSync(join(root, 'with', 'tests', 'ok.md'), VALID);
    mkdirSync(join(root, 'without'), { recursive: true });
    const r = discoverSkillTests(root);
    assert.deepEqual(r.map((x) => x.skill), ['with']);
    assert.equal(r[0].specs.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the live corpus discovers write-regression-probe with a clean test and no parse errors', () => {
  const r = discoverSkillTests(join(REPO_ROOT, '.ai-shared', 'skills'));
  const dv = r.find((x) => x.skill === 'write-regression-probe');
  assert.ok(dv, 'write-regression-probe should have a tests/ dir');
  assert.equal(dv.errors.length, 0, dv.errors.join('\n'));
  assert.ok(dv.specs.length >= 1);
  for (const s of r) assert.equal(s.errors.length, 0, `${s.skill}: ${s.errors.join('\n')}`);
});
