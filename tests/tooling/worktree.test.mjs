/**
 * worktree.test.mjs — a test worktree must be skill-free, and must STAY skill-free across a reset.
 *
 * This guards the property the whole skill-A/B measurement rests on: if a project-level skill dir
 * survives into the worktree, the "without skill" baseline silently has the skill, and the run
 * reports a plausible, wrong lift. The reset case is here specifically because an earlier fix
 * (delete + commit the removal) failed silently on a repo whose commit hook rejects the commit,
 * and `git reset --hard` between trials then resurrected every skill.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectTree, snapshotTree } from '../../bench/lib/score.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { addSkillFreeWorktree, assertSkillFree, PROJECT_SKILL_DIRS } from '../../bench/lib/worktree.mjs';

const git = (cwd, a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

// A self-contained origin repo that COMMITS a project-level skill, so the worktree would carry it.
function repoWithCommittedSkill(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wt-origin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@local']);
  git(dir, ['config', 'user.name', 'test']);
  mkdirSync(join(dir, '.claude', 'skills', 'demo'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\nx\n');
  writeFileSync(join(dir, 'README.md'), 'real source\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'seed: source + a committed project skill']);
  return dir;
}

test('the stripped skill dirs are derived from the projection and install constants, not hardcoded', () => {
  assert.deepEqual(PROJECT_SKILL_DIRS, ['.claude/skills', '.cursor/skills', '.kiro/skills', '.github/skills', '.agents/skills']);
});

test('a committed project skill does NOT appear in the worktree, and the tree is clean', (t) => {
  const origin = repoWithCommittedSkill(t);
  assert.equal(existsSync(join(origin, '.claude/skills/demo')), true, 'origin has the committed skill');

  const { path, base, cleanup } = addSkillFreeWorktree(origin, 'HEAD', { label: 'demo' });
  t.after(cleanup);

  assert.equal(existsSync(join(path, '.claude/skills')), false, 'worktree must be skill-free');
  assert.equal(existsSync(join(path, 'README.md')), true, 'real source must still be present');
  assert.equal(git(path, ['status', '--porcelain']), '', 'no phantom deletions in the tree');

  // the reset that used to resurrect skills
  git(path, ['reset', '-q', '--hard', base]);
  git(path, ['clean', '-qfd']);
  assert.equal(existsSync(join(path, '.claude/skills')), false, 'must stay skill-free across reset');
  assert.doesNotThrow(() => assertSkillFree(path));
});

test('assertSkillFree throws loudly when a skill dir is present', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-assert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.cursor', 'skills'), { recursive: true });
  assert.throws(() => assertSkillFree(dir), /contaminated/);
});

/** A repo whose committed CLAUDE.md carries a rendered skills block — the shape every target repo
 *  had before the block was removed from the claude surface, and that AGENTS.md still has. */
function repoWithSkillsBlock(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wt-block-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@local']);
  git(dir, ['config', 'user.name', 'test']);
  writeFileSync(join(dir, 'CLAUDE.md'), [
    '# CLAUDE.md', '', '## Build', 'Run `make all` — legitimate repo guidance that must SURVIVE.', '',
    '<skills_system priority="1">', '<available_skills>', '<skill>',
    '<name>report-view</name>',
    '<description>SQL views in sqlscripts/views/readonly/ ... report_owner ...</description>',
    '</skill>', '</available_skills>', '</skills_system>', '',
  ].join('\n'));
  writeFileSync(join(dir, 'README.md'), 'real source\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'seed: bootstrap doc carrying a skills block']);
  return dir;
}

test('a committed skills block is stripped from the worktree, and the diff stays clean', (t) => {
  // The block embeds each skill's full DESCRIPTION — for report-view, its target directories and the
  // report_owner role. Left in place the control arm is handed the very facts the skill supplies,
  // compressing measurable lift toward zero.
  const origin = repoWithSkillsBlock(t);
  const wt = addSkillFreeWorktree(origin, 'HEAD', { label: 'blk' });
  t.after(() => wt.cleanup());

  const text = readFileSync(join(wt.path, 'CLAUDE.md'), 'utf8');
  assert.ok(!text.includes('<available_skills>'), 'the block must be gone');
  assert.ok(!text.includes('report_owner'), 'the leaked facts must be gone with it');
  // Surgical, not wholesale: the rest of the file is context the agent would legitimately have.
  assert.match(text, /Run `make all`/);

  // And the strip itself must not be credited to the agent — these are TRACKED files, so the edit
  // lands in `git diff HEAD`. The runners score against a snapshot taken after preparation.
  const baseline = snapshotTree(wt.path);
  assert.deepEqual(collectTree(wt.path, baseline).touched, []);
});

test('assertSkillFree refuses a worktree whose bootstrap doc still carries a block', (t) => {
  const origin = repoWithSkillsBlock(t);
  const wt = addSkillFreeWorktree(origin, 'HEAD', { label: 'blk2' });
  t.after(() => wt.cleanup());

  // Put one back, as a `git reset --hard` between trials would.
  writeFileSync(join(wt.path, 'CLAUDE.md'), '<available_skills>\n<name>x</name>\n</available_skills>\n');
  assert.throws(() => assertSkillFree(wt.path), /still carries an <available_skills> block/);
});

test('a skills block in a harness steering DIR is stripped too — Kiro reads .kiro/steering, not CLAUDE.md', (t) => {
  // Only root docs used to be stripped, so `.kiro/steering/global.md` handed Kiro's CONTROL arm every
  // skill's description while Claude's control arm saw none: a contamination of one harness only.
  const origin = repoWithSkillsBlock(t);
  const block = '<available_skills>\n<skill><name>report-view</name><description>report_owner</description></skill>\n</available_skills>\n';
  for (const rel of ['.kiro/steering/global.md', '.cursor/rules/000-global.mdc']) {
    mkdirSync(join(origin, rel, '..'), { recursive: true });
    writeFileSync(join(origin, rel), `keep this\n${block}`);
  }
  git(origin, ['add', '-A']);
  git(origin, ['commit', '-qm', 'steering with blocks']);
  const wt = addSkillFreeWorktree(origin, 'HEAD', { label: 'steer' });
  t.after(() => wt.cleanup());
  for (const rel of ['.kiro/steering/global.md', '.cursor/rules/000-global.mdc']) {
    const text = readFileSync(join(wt.path, rel), 'utf8');
    assert.ok(!text.includes('report_owner'), `${rel} still leaks a description`);
    assert.match(text, /keep this/);
  }
});

test('hide: the skill under test\'s SOURCE folder is not in the worktree; harness edits are not uncommitted changes', (t) => {
  const origin = repoWithSkillsBlock(t);
  mkdirSync(join(origin, '.ai-shared', 'skills', 'ship-it'), { recursive: true });
  writeFileSync(join(origin, '.ai-shared', 'skills', 'ship-it', 'SKILL.md'), '# the answer\n');
  mkdirSync(join(origin, '.ai-shared', 'skills', 'other'), { recursive: true });
  writeFileSync(join(origin, '.ai-shared', 'skills', 'other', 'SKILL.md'), '# other\n');
  git(origin, ['add', '-A']);
  git(origin, ['commit', '-qm', 'skills']);
  const wt = addSkillFreeWorktree(origin, 'HEAD', { label: 'hide', hide: ['.ai-shared/skills/ship-it'] });
  t.after(() => wt.cleanup());
  assert.equal(existsSync(join(wt.path, '.ai-shared', 'skills', 'ship-it')), false, 'the control arm cannot read the skill from the repo');
  assert.ok(existsSync(join(wt.path, '.ai-shared', 'skills', 'other', 'SKILL.md')), 'the rest of the repo is untouched');
  // CLAUDE.md was stripped, but the agent's `git status` is clean.
  assert.equal(git(wt.path, ['status', '--porcelain']).trim(), '');
  // ...and an agent edit to the stripped file is still scored.
  const baseline = snapshotTree(wt.path);
  writeFileSync(join(wt.path, 'CLAUDE.md'), 'agent rewrote this\n');
  assert.deepEqual(collectTree(wt.path, baseline).touched, ['CLAUDE.md']);
});

test('a trial checkout is a CLONE: a branch made in it never reaches the source repo', (t) => {
  const origin = repoWithSkillsBlock(t);
  const wt = addSkillFreeWorktree(origin, 'HEAD', { label: 'iso' });
  t.after(() => wt.cleanup());
  git(wt.path, ['checkout', '-q', '-b', 'PROJ-123-fix']);
  git(wt.path, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'x']);
  assert.equal(git(origin, ['branch', '--list', 'PROJ-123-fix']).trim(), '', 'the source repo has no such branch');
  assert.equal(git(origin, ['worktree', 'list']).trim().split('\n').length, 1, 'nothing registered in the source repo');
});

test('a product-repo checkout gets .ai-shared/integrations ONLY — no skills, no personal — and it is never a change', (t) => {
  const origin = repoWithSkillsBlock(t);
  const wt = addSkillFreeWorktree(origin, 'HEAD', { label: 'integ' });
  t.after(() => wt.cleanup());
  assert.ok(existsSync(join(wt.path, '.ai-shared', 'integrations', 'jira_tool.py')));
  assert.equal(existsSync(join(wt.path, '.ai-shared', 'skills')), false);
  assert.equal(existsSync(join(wt.path, '.ai-shared', 'personal')), false);
  assert.equal(git(wt.path, ['status', '--porcelain']).trim(), '');
  assert.deepEqual(collectTree(wt.path, snapshotTree(wt.path)).touched, []);
});
