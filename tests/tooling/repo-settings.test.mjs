/**
 * repo-settings.test.mjs — repo locations for the hub's Settings page, in a sandbox checkout.
 *
 * Keys are deliberately names no real machine has under ~ (zz-*): repo-path's last default is
 * ~/<name> in the REAL home directory, and a test must not depend on what is cloned there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  repoLocations, installRepos, setRepoPath, clearRepoPath, addRepo, removeRepo, browseDirs, envKeyFor, RepoSettingsError,
} from '../../tooling/repo-settings.mjs';

function sandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'repo-settings-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'devtools');
  const home = join(base, 'home');
  mkdirSync(join(root, '.ai-shared/context'), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(root, '.ai-shared/context/repos.yaml'), 'repos:\n  zz-alpha:\n    root: ~/nowhere/zz-alpha\n  zz-beta:\n    root: /definitely/not/here\n');
  const gitDir = (p) => { mkdirSync(join(p, '.git'), { recursive: true }); return p; };
  return { base, root, home, env: {}, gitDir };
}

test('a repo found nowhere is missing, with suggestions from the home folder', (t) => {
  const s = sandbox(t);
  s.gitDir(join(s.home, 'zz-alpha'));
  const locs = repoLocations(s);
  const alpha = locs.find((r) => r.key === 'zz-alpha');
  assert.equal(alpha.status, 'missing');
  assert.deepEqual(alpha.suggestions, [join(s.home, 'zz-alpha')]);
  assert.ok(alpha.tried.length >= 1);
  assert.deepEqual(installRepos(s), []);
});

test('setting a location writes the personal env file without touching its other lines', (t) => {
  const s = sandbox(t);
  const where = s.gitDir(join(s.home, 'code', 'alpha'));
  mkdirSync(join(s.root, '.ai-shared/personal'), { recursive: true });
  const envFile = join(s.root, '.ai-shared/personal/repo-roots.env');
  writeFileSync(envFile, '# daemon settings\nCONTEXT_MCP_PORT=8778\nMETASKILLS_REPO_ROOT_ZZ_BETA=/old\n');
  setRepoPath('zz-alpha', where, s);
  const text = readFileSync(envFile, 'utf8');
  assert.match(text, /^CONTEXT_MCP_PORT=8778$/m, 'other settings survive');
  assert.match(text, new RegExp(`^METASKILLS_REPO_ROOT_ZZ_ALPHA=${where}$`, 'm'));
  assert.ok(text.indexOf('ZZ_ALPHA') > text.indexOf('ZZ_BETA'), 'kept with the other repo roots');
  assert.equal(s.env[envKeyFor('zz-alpha')], where);
  const alpha = repoLocations(s).find((r) => r.key === 'zz-alpha');
  assert.equal(alpha.status, 'found');
  assert.equal(alpha.path, where);
  assert.equal(alpha.override, where);

  clearRepoPath('zz-alpha', s);
  assert.doesNotMatch(readFileSync(envFile, 'utf8'), /ZZ_ALPHA/);
  assert.equal(s.env[envKeyFor('zz-alpha')], undefined);
  assert.equal(repoLocations(s).find((r) => r.key === 'zz-alpha').status, 'missing');
});

test('an explicit path that disappears reads moved, not missing', (t) => {
  const s = sandbox(t);
  mkdirSync(join(s.root, '.ai-shared/personal'), { recursive: true });
  writeFileSync(join(s.root, '.ai-shared/personal/repo-roots.env'), 'METASKILLS_REPO_ROOT_ZZ_BETA=/gone/away\n');
  const beta = repoLocations(s).find((r) => r.key === 'zz-beta');
  assert.equal(beta.status, 'moved');
  assert.equal(beta.path, '/gone/away');
});

test('bad paths are refused', (t) => {
  const s = sandbox(t);
  assert.throws(() => setRepoPath('zz-alpha', 'relative/path', s), RepoSettingsError);
  assert.throws(() => setRepoPath('zz-alpha', join(s.home, 'nope'), s), (e) => e.status === 404);
  assert.throws(() => setRepoPath('zz-nobody', s.home, s), (e) => e.status === 404);
});

test('added repos are personal install targets, named uniquely, and removable', (t) => {
  const s = sandbox(t);
  const mine = s.gitDir(join(s.home, 'side-project'));
  const r = addRepo({ key: 'side-project', path: '~/side-project' }, s);
  assert.equal(r.path, mine);
  assert.equal(r.git, true);
  const saved = JSON.parse(readFileSync(join(s.root, '.ai-shared/personal/repos.added.json'), 'utf8'));
  assert.equal(saved.repos[0].key, 'side-project');
  assert.deepEqual(installRepos(s).map((x) => [x.key, x.origin]), [['side-project', 'added']]);
  assert.throws(() => addRepo({ key: 'side-project', path: mine }, s), (e) => e.status === 409);
  assert.throws(() => addRepo({ key: 'zz-alpha', path: mine }, s), (e) => e.status === 409, 'registry names are taken');
  assert.throws(() => addRepo({ key: 'Bad Name', path: mine }, s), RepoSettingsError);
  assert.throws(() => removeRepo('zz-alpha', s), (e) => e.status === 404, 'registry repos are not removable');
  removeRepo('side-project', s);
  assert.deepEqual(installRepos(s), []);
});

test('browsing lists folders inside the home folder only', (t) => {
  const s = sandbox(t);
  s.gitDir(join(s.home, 'b-repo'));
  mkdirSync(join(s.home, 'a-plain'));
  mkdirSync(join(s.home, '.hidden'));
  const listing = browseDirs(s.home, s);
  assert.deepEqual(listing.entries.map((e) => [e.name, e.git]), [['b-repo', true], ['a-plain', false]]);
  assert.equal(listing.parent, null);
  assert.equal(browseDirs(join(s.home, 'a-plain'), s).parent, listing.path);
  assert.throws(() => browseDirs(s.base, s), (e) => e.status === 403);
  assert.ok(existsSync(listing.path));
});
