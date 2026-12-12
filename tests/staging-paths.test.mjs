import { test } from 'node:test';
import { pruneOrphanStaging } from '../lib/staging.mjs';
import { createCandidate } from '../lib/candidates.mjs';
import { STAGING_DIR, candidatePath } from '../lib/paths.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isAllowedStagedPath, writeStagedSkill, diffStaged, isNewSkill, InvalidStagedPathError,
} from '../lib/staging.mjs';
import { stagingSkillDir, SKILLS_DIR } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

test('isAllowedStagedPath accepts exactly the shapes the design allows', () => {
  assert.equal(isAllowedStagedPath('SKILL.md'), true);
  assert.equal(isAllowedStagedPath('assets/template.md'), true);
  assert.equal(isAllowedStagedPath('references/notes.md'), true);
  assert.equal(isAllowedStagedPath('scripts/run.sh'), true);
});

test('isAllowedStagedPath rejects traversal, absolute paths, depth>1, and unknown dirs', () => {
  assert.equal(isAllowedStagedPath('../../../etc/passwd'), false);
  assert.equal(isAllowedStagedPath('/etc/passwd'), false);
  assert.equal(isAllowedStagedPath('assets/../../../etc/passwd'), false);
  assert.equal(isAllowedStagedPath('assets/sub/template.md'), false, 'depth-1 only inside assets/');
  assert.equal(isAllowedStagedPath('scripts\\evil.bat'), false, 'backslash traversal rejected');
  assert.equal(isAllowedStagedPath('notes/foo.md'), false, 'unknown top-level dir rejected');
  assert.equal(isAllowedStagedPath(''), false);
  assert.equal(isAllowedStagedPath('.'), false);
});

test('writeStagedSkill is all-or-nothing: one bad path fails the WHOLE write', () => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-skill-${randomHex(4)}`;
  assert.throws(
    () => writeStagedSkill(candidateId, skillName, [
      { path: 'SKILL.md', content: '---\nname: x\n---\nbody' },
      { path: '../../escape.md', content: 'malicious' },
    ]),
    InvalidStagedPathError,
  );
  // Nothing from the batch should have landed, including the valid SKILL.md entry.
  assert.equal(existsSync(stagingSkillDir(candidateId, skillName)), false);
});

test('writeStagedSkill refuses to write through an existing symlink', (t) => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-skill-${randomHex(4)}`;
  const dir = stagingSkillDir(candidateId, skillName);
  mkdirSync(dir, { recursive: true });
  const trap = join(dir, 'SKILL.md');
  symlinkSync('/tmp', trap);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.throws(
    () => writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content: 'x' }]),
    InvalidStagedPathError,
  );
});

test('writeStagedSkill + diffStaged: a brand-new skill name diffs as pure additions', (t) => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-new-skill-${randomHex(4)}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true }));

  assert.equal(isNewSkill(skillName), true);
  writeStagedSkill(candidateId, skillName, [
    { path: 'SKILL.md', content: '---\nname: x\n---\nbody' },
    { path: 'assets/template.md', content: 'template body' },
  ]);

  const diff = diffStaged(candidateId, skillName);
  assert.equal(diff.kind, 'new');
  assert.equal(diff.files.length, 2);
  for (const f of diff.files) assert.equal(f.status, 'added');
});

test('diffStaged against a real live skill correctly reports modified vs unchanged', (t) => {
  const existingSkillName = 'write-skill-contract'; // read-only reference — never written to
  const liveContent = readFileSync(join(SKILLS_DIR, existingSkillName, 'SKILL.md'), 'utf8');

  const candidateId = `test-${randomHex(4)}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, existingSkillName), { recursive: true, force: true }));

  writeStagedSkill(candidateId, existingSkillName, [
    { path: 'SKILL.md', content: liveContent + '\n<!-- staged revision marker -->\n' },
  ]);

  assert.equal(isNewSkill(existingSkillName), false);
  const diff = diffStaged(candidateId, existingSkillName);
  assert.equal(diff.kind, 'revised');
  const skillMdDiff = diff.files.find((f) => f.path === 'SKILL.md');
  assert.equal(skillMdDiff.status, 'modified');
  assert.match(skillMdDiff.diffText, /staged revision marker/);
});

test('pruneOrphanStaging removes staged packages whose candidate is gone, and keeps live ones', (t) => {
  const liveName = `ms-prune-live-${randomHex(4)}`;
  const live = createCandidate({ skillName: liveName, clusterId: 'c1', clusterKind: 'authoring' });
  writeStagedSkill(live.id, liveName, [{ path: 'SKILL.md', content: 'live' }]);

  // An orphan: staged, then its candidate record deleted — exactly what a half-cleaned test leaves.
  const orphanName = `ms-prune-orphan-${randomHex(4)}`;
  const orphan = createCandidate({ skillName: orphanName, clusterId: 'c1', clusterKind: 'authoring' });
  writeStagedSkill(orphan.id, orphanName, [{ path: 'SKILL.md', content: 'orphan' }]);
  rmSync(candidatePath(orphan.id), { force: true });

  t.after(() => {
    rmSync(candidatePath(live.id), { force: true });
    rmSync(join(STAGING_DIR, live.id), { recursive: true, force: true });
    rmSync(join(STAGING_DIR, orphan.id), { recursive: true, force: true });
  });

  const removed = pruneOrphanStaging();

  assert.ok(removed.includes(orphan.id), 'the orphan is reclaimed');
  assert.equal(existsSync(join(STAGING_DIR, orphan.id)), false);
  assert.equal(removed.includes(live.id), false, 'a live candidate keeps its staged package');
  assert.equal(existsSync(join(STAGING_DIR, live.id)), true);
});

test('writeStagedSkill stamps lastReviewed with the staging date, overwriting a model-written value', () => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-skill-${randomHex(4)}`;
  const md = '---\nname: x\nmetadata:\n  skillport:\n    category: testing\n    lastReviewed: "2025-06-01"\n---\nbody';
  const noField = '---\nname: y\nmetadata:\n  skillport:\n    category: testing\n---\nbody';
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const file = join(stagingSkillDir(candidateId, skillName), 'SKILL.md');
  try {
    writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content: md }]);
    const out = readFileSync(file, 'utf8');
    assert.match(out, new RegExp(`lastReviewed: "${today}"`));
    assert.doesNotMatch(out, /2025-06-01/);
    writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content: noField }]);
    assert.match(readFileSync(file, 'utf8'), new RegExp(`    lastReviewed: "${today}"\\n---`));
  } finally {
    rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true });
  }
});
