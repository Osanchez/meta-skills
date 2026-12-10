/**
 * skill-ownership.test.mjs — owner/contributors derivation.
 *
 * Ownership is derived from git rather than stored, so the frontmatter override and the
 * "which source did this come from" reporting are the parts that must not silently lie.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skillOwnership, skillHistory, fileLastChanged } from '../lib/skill-ownership.mjs';

test('derives owner and contributors from real git history', () => {
  const o = skillOwnership('.ai-shared/skills/write-skill-contract');
  assert.ok(o.owner, 'a committed skill has an owner');
  assert.equal(o.ownerSource, 'git');
  assert.equal(o.uncommitted, false);
  assert.ok(o.commitCount > 0);
  assert.ok(o.createdAt && o.lastModifiedAt);
  assert.equal(o.contributors.includes(o.owner), false, 'the owner is not also listed as a contributor');
});

test('frontmatter declares a handover and overrides git', () => {
  const content = `---
name: demo
owner: Ada Lovelace
contributors: [Grace Hopper, Alan Turing]
---
body`;
  const o = skillOwnership('.ai-shared/skills/write-skill-contract', content);
  assert.equal(o.owner, 'Ada Lovelace');
  assert.equal(o.ownerSource, 'frontmatter');
  assert.deepEqual(o.contributors, ['Grace Hopper', 'Alan Turing']);
  assert.equal(o.contributorsSource, 'frontmatter');
});

test('owner and contributors override independently', () => {
  const o = skillOwnership('.ai-shared/skills/write-skill-contract', '---\nname: demo\nowner: Ada Lovelace\n---\nbody');
  assert.equal(o.ownerSource, 'frontmatter');
  assert.equal(o.contributorsSource, 'git', 'declaring only an owner must not fabricate a contributors list');
});

test('a path with no git history reports uncommitted rather than guessing', () => {
  const o = skillOwnership('.ai-shared/skills/__does_not_exist__');
  assert.equal(o.uncommitted, true);
  assert.equal(o.owner, null);
  assert.equal(o.ownerSource, 'unknown');
  assert.deepEqual(o.contributors, []);
});

test('skillHistory returns commits newest-first with revision numbers and diff stats', () => {
  const h = skillHistory('.ai-shared/skills/write-skill-contract');
  assert.ok(h.length > 0, 'a committed skill has history');
  // Newest first, revision counts from the end (oldest = 1).
  assert.equal(h[0].revision, h.length);
  assert.equal(h[h.length - 1].revision, 1);
  for (const c of h) {
    assert.ok(c.sha && c.date && c.author && typeof c.subject === 'string');
    assert.equal(typeof c.added, 'number');
    assert.equal(typeof c.removed, 'number');
  }
});

test('skillHistory on an unknown path is empty, not an error', () => {
  assert.deepEqual(skillHistory('.ai-shared/skills/__nope__'), []);
});

test('fileLastChanged reports the last commit PER FILE, not per package', () => {
  const m = fileLastChanged('.ai-shared/skills/write-skill-contract');
  assert.ok(m['SKILL.md'], 'the package root file is keyed relative to the skill dir');
  const f = m['SKILL.md'];
  assert.ok(f.sha && f.date && f.author, 'a committed file carries who and when');
  assert.equal(typeof f.subject, 'string');
  assert.equal(f.uncommitted, false);

  // The point of doing this per file rather than reusing skillOwnership: a package whose files were
  // touched by different commits must report different answers, otherwise the field is just the
  // skill's own lastModifiedAt wearing a per-file label.
  const shas = new Set(Object.values(m).map((v) => v.sha));
  assert.ok(shas.size > 1, 'this package has files from more than one commit');

  // Every key is skill-relative and forward-slashed — the shape the package explorer looks up by.
  for (const k of Object.keys(m)) {
    assert.equal(k.startsWith('/'), false);
    assert.equal(k.includes('\\'), false);
    assert.equal(k.startsWith('.ai-shared/'), false, 'keys are relative to the skill, not the repo');
  }
});

test('fileLastChanged on a path with no history is empty, not an error', () => {
  assert.deepEqual(fileLastChanged('.ai-shared/skills/__nope__'), {});
});

test('a file changed on disk is flagged rather than credited to its last committer', async () => {
  const { writeFileSync, unlinkSync } = await import('node:fs');
  const { REPO_ROOT } = await import('../lib/paths.mjs');
  const { join } = await import('node:path');
  // An UNTRACKED file: git has no author for it at all, and the honest answer is the flag alone.
  const rel = '.ai-shared/skills/write-skill-contract/__dirty_probe__.md';
  const abs = join(REPO_ROOT, rel);
  writeFileSync(abs, 'probe\n');
  try {
    const m = fileLastChanged('.ai-shared/skills/write-skill-contract');
    const e = m['__dirty_probe__.md'];
    assert.ok(e, 'an untracked file still appears — it is part of the package on disk');
    assert.equal(e.uncommitted, true);
    assert.equal(e.author, null, 'no author is invented for a change git has never seen');
  } finally {
    unlinkSync(abs);
  }
});

test('a skill with no commits still has a last-changed date, marked as a working-tree change', async () => {
  const { mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { REPO_ROOT } = await import('../lib/paths.mjs');
  const { join } = await import('node:path');
  // A brand-new, untracked skill: before this, lastModifiedAt was null and it sorted below every
  // committed skill in the "Changed" column, so the newest work looked like the oldest.
  const rel = '.ai-shared/skills/__new_skill_probe__';
  mkdirSync(join(REPO_ROOT, rel), { recursive: true });
  writeFileSync(join(REPO_ROOT, rel, 'SKILL.md'), '---\nname: probe\n---\n');
  try {
    const o = skillOwnership(rel);
    assert.equal(o.uncommitted, true);
    assert.equal(o.lastModifiedAt, null, 'there is still no commit, and none is invented');
    // The owner falls back the same way the date does: whoever has it on disk, labelled as such.
    const { execFileSync } = await import('node:child_process');
    const me = execFileSync('git', ['config', 'user.name'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim() || null;
    assert.equal(o.owner, me);
    assert.equal(o.ownerSource, me ? 'local-git-user' : 'unknown', 'never reported as git history');
    assert.equal(o.pendingChanges, 1);
    assert.ok(o.pendingChangeAt, 'the file write time is reported');
    assert.equal(o.lastChangedAt, o.pendingChangeAt);
    assert.equal(o.lastChangedSource, 'working-tree');
  } finally {
    rmSync(join(REPO_ROOT, rel), { recursive: true, force: true });
  }
});

test('a committed skill with nothing pending reports its commit as the last change', () => {
  const o = skillOwnership('.ai-shared/skills/write-skill-contract');
  if (o.pendingChanges) return; // a developer editing write-skill-contract right now makes this case moot
  assert.equal(o.lastChangedAt, o.lastModifiedAt);
  assert.equal(o.lastChangedSource, 'commit');
  assert.equal(o.pendingChangeAt, null);
});

test('a committed skill reports its last commit, even with newer edits on disk', async () => {
  const { writeFileSync, unlinkSync } = await import('node:fs');
  const { REPO_ROOT } = await import('../lib/paths.mjs');
  const { join } = await import('node:path');
  const rel = '.ai-shared/skills/write-skill-contract/__pending_probe__.md';
  writeFileSync(join(REPO_ROOT, rel), 'probe\n');
  try {
    const o = skillOwnership('.ai-shared/skills/write-skill-contract');
    assert.ok(o.pendingChanges >= 1);
    assert.equal(o.lastChangedAt, o.lastModifiedAt, 'git time wins; the disk time is only the fallback');
    assert.equal(o.lastChangedSource, 'commit');
  } finally {
    unlinkSync(join(REPO_ROOT, rel));
  }
});
