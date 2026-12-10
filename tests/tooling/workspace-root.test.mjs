/**
 * workspace-root.test.mjs — the root folder setting: defaults to ~, stores paths inside the home
 * folder as ~/..., refuses folders that do not exist, and falls back to ~ if the saved one is gone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { workspaceRoot, describeWorkspaceRoot, setWorkspaceRoot, storedWorkspaceRoot, WorkspaceRootError } from '../../tooling/workspace-root.mjs';

function sandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'wsroot-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(base, 'devtools');
  mkdirSync(join(home, 'code'), { recursive: true });
  mkdirSync(root);
  return { base, home, root, env: {} };
}

test('defaults to the home folder with nothing saved', (t) => {
  const s = sandbox(t);
  assert.equal(storedWorkspaceRoot(s), '~');
  assert.equal(workspaceRoot(s), s.home);
  assert.equal(describeWorkspaceRoot(s).isHome, true);
});

test('a folder inside home is saved as ~/..., so the setting reads the same on another machine', (t) => {
  const s = sandbox(t);
  const out = setWorkspaceRoot(join(s.home, 'code'), s);
  assert.equal(out.stored, '~/code');
  assert.deepEqual(JSON.parse(readFileSync(join(s.root, '.ai-shared/personal/workspace.json'), 'utf8')), { root: '~/code' });
  assert.equal(workspaceRoot(s), join(s.home, 'code'));
  assert.equal(setWorkspaceRoot('~', s).stored, '~');
});

test('a folder outside home is saved as its absolute path', (t) => {
  const s = sandbox(t);
  const outside = join(s.base, 'work');
  mkdirSync(outside);
  assert.equal(setWorkspaceRoot(outside, s).stored, outside);
  assert.equal(workspaceRoot(s), outside);
});

test('a missing or relative folder is refused, and a saved folder that disappears falls back to ~', (t) => {
  const s = sandbox(t);
  assert.throws(() => setWorkspaceRoot(join(s.home, 'nope'), s), (e) => e instanceof WorkspaceRootError && e.status === 404);
  assert.throws(() => setWorkspaceRoot('relative/dir', s), WorkspaceRootError);
  const gone = join(s.home, 'gone');
  mkdirSync(gone);
  setWorkspaceRoot(gone, s);
  rmSync(gone, { recursive: true });
  assert.equal(workspaceRoot(s), s.home);
  assert.equal(describeWorkspaceRoot(s).missing, true);
});

test('METASKILLS_WORKSPACE_ROOT wins over the saved setting', (t) => {
  const s = sandbox(t);
  setWorkspaceRoot(join(s.home, 'code'), s);
  const env = { METASKILLS_WORKSPACE_ROOT: s.base };
  assert.equal(workspaceRoot({ ...s, env }), s.base);
  assert.equal(describeWorkspaceRoot({ ...s, env }).overridden, true);
});
