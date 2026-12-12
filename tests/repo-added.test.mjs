import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveRepoPath } from '../tooling/repo-path.mjs';
import { addSkillFreeWorktree } from '../bench/lib/worktree.mjs';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'rp-'));
  const added = join(root, 'elsewhere'); mkdirSync(added);
  mkdirSync(join(root, '.ai-shared/personal'), { recursive: true });
  writeFileSync(join(root, '.ai-shared/personal/repos.added.json'), JSON.stringify({ repos: [{ key: 'flowestra', path: added }] }));
  return { root, added };
}

test('resolveRepoPath: a repo added on the Settings page resolves', () => {
  const { root, added } = setup();
  try {
    const hit = resolveRepoPath('flowestra', { root, env: {} });
    assert.equal(hit?.path, added);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resolveRepoPath: an explicit env override still beats an added repo', () => {
  const { root } = setup();
  const envPath = join(root, 'fromenv'); mkdirSync(envPath);
  try {
    const hit = resolveRepoPath('flowestra', { root, env: { METASKILLS_REPO_ROOT_FLOWESTRA: envPath } });
    assert.equal(hit?.path, envPath);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('addSkillFreeWorktree: a repo with no origin raises no "No such remote" noise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-'));
  const run = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  let wt;
  try {
    run('init', '-q'); run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const orig = process.stderr.write.bind(process.stderr); let seen = '';
    process.stderr.write = (c, ...r) => { seen += c; return true; };
    try { wt = addSkillFreeWorktree(dir); } finally { process.stderr.write = orig; }
    assert.ok(!/No such remote/.test(seen));
  } finally { wt?.cleanup?.(); rmSync(dir, { recursive: true, force: true }); }
});
