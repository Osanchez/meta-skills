/**
 * repo-access.test.mjs — authoring's read scope, and the "moved repo" detection that makes it safe.
 *
 * The point of routing through scripts/repo-path.mjs is that a MOVED repo (an explicit override that
 * points nowhere) is reported as such rather than silently dropped, so a stale checkout surfaces in
 * the UI instead of quietly producing a worse skill.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveConfiguredRepos } from '../tooling/repo-path.mjs';
import { writeFileSync } from 'node:fs';
import { authoringRepoAccess, readableRepos, selectRepos } from '../lib/repo-access.mjs';
import { resolveJob } from '../lib/providers/registry.mjs';
import { addRepo } from '../tooling/repo-settings.mjs';

test('resolveConfiguredRepos: an explicit override to a gone path is "moved", not just absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'ra-'));
  const real = join(root, 'web-app'); mkdirSync(real);
  try {
    const env = {
      METASKILLS_REPO_ROOT_WEB_APP: real,                    // exists -> available
      METASKILLS_REPO_ROOT_SHARED_LIB: join(root, 'gone'),    // explicit + missing -> moved
    };
    const { available, missing } = resolveConfiguredRepos({ names: ['web-app', 'shared-lib', 'app-manager'], env, root });
    assert.deepEqual(available.map((r) => r.name), ['web-app']);
    const moved = missing.find((m) => m.name === 'shared-lib');
    assert.equal(moved.reason, 'moved', 'a stated path that is gone is MOVED');
    assert.equal(moved.configuredPath, join(root, 'gone'));
    const absent = missing.find((m) => m.name === 'app-manager');
    assert.equal(absent.reason, 'not-checked-out', 'no override + no default = ordinary absence');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const READABLE = { available: [
  { name: 'web-app', path: '/r/web-app', source: 'x' }, { name: 'shared-lib', path: '/r/lib-checkout', source: 'x' }, { name: 'other', path: '/r/other', source: 'x' },
], missing: [] };
const cfg = (explore, extra = {}) => ({ authoring: { explore }, ...extra });

test('authoringRepoAccess: disabled exploration is unsupported with a stated reason, never a silent empty', () => {
  for (const c of [{ authoring: {} }, cfg({ enabled: false }), undefined]) {
    const a = authoringRepoAccess(c, { readable: READABLE });
    assert.equal(a.supported, false);
    assert.equal(a.skipReason, 'disabled');
    assert.match(a.reason, /session transcript only/);
    assert.deepEqual(a.available, []);
  }
});

test('authoringRepoAccess: enabled + a tool-capable explorer model is supported (provider from resolveJob author)', () => {
  const a = authoringRepoAccess(cfg({ enabled: true, repos: 'all' }), { readable: READABLE });
  assert.equal(a.supported, true);
  assert.equal(a.provider, resolveJob('author', cfg({ enabled: true })).provider);
  assert.equal(a.available.length, 3);
  // A legacy authoring.provider value is ignored: only the registry job decides.
  assert.equal(authoringRepoAccess({ authoring: { provider: 'claude-code', explore: { enabled: true } } }, { readable: READABLE }).supported, true);
});

test('authoringRepoAccess: a model flagged tools:false is skipped as model_no_tools', () => {
  const c = {
    models: { author: { provider: 'openrouter', model: 'x/no-tools' } },
    providers: { openrouter: { models: [{ id: 'x/no-tools', tools: false }] } },
    authoring: { explore: { enabled: true, model: 'x/no-tools' } },
  };
  const a = authoringRepoAccess(c, { readable: READABLE });
  assert.equal(a.supported, false);
  assert.equal(a.skipReason, 'model_no_tools');
});

test('selectRepos: "sessions" keeps repos the sessions ran in (by key or checkout dir name), else all; "all"; a list', () => {
  const av = READABLE.available;
  assert.deepEqual(selectRepos(av, [{ repoName: 'web-app' }, { repoName: 'lib-checkout' }], 'sessions').map((r) => r.name), ['web-app', 'shared-lib']);
  assert.deepEqual(selectRepos(av, [{ repoName: 'unknown-repo' }], 'sessions').map((r) => r.name), ['web-app', 'shared-lib', 'other']);
  assert.deepEqual(selectRepos(av, [], undefined).length, 3, 'default is sessions, falling back to all');
  assert.equal(selectRepos(av, [{ repoName: 'other' }], 'all').length, 3);
  assert.deepEqual(selectRepos(av, [{ repoName: 'other' }], ['Shared-Lib']).map((r) => r.name), ['shared-lib']);
  const a = authoringRepoAccess(cfg({ enabled: true }), { readable: READABLE, sessions: [{ repoName: 'other' }] });
  assert.deepEqual(a.available.map((r) => r.name), ['other']);
});

test('readableRepos: every repo on the Repositories list that is found, added ones included', () => {
  const base = mkdtempSync(join(tmpdir(), 'ra-list-'));
  try {
    const root = join(base, 'devtools');
    const home = join(base, 'home');
    mkdirSync(join(root, '.ai-shared/context'), { recursive: true });
    mkdirSync(join(home, 'side', '.git'), { recursive: true });
    mkdirSync(join(home, 'zz-reg'), { recursive: true });
    writeFileSync(join(root, '.ai-shared/context/repos.yaml'), `repos:\n  zz-reg:\n    root: ${join(home, 'zz-reg')}\n  zz-gone:\n    root: /not/here\n`);
    addRepo({ key: 'side', path: join(home, 'side') }, { root, home });
    const { available, missing } = readableRepos({ root, home, env: {} });
    assert.deepEqual(available.map((r) => r.name), ['zz-reg', 'side'], 'a repo you added is readable too');
    assert.deepEqual(missing, [{ name: 'zz-gone', reason: 'not-checked-out' }]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('authoringRepoAccess: repo-read authoring is unsupported for every provider, with the generalized reason', () => {
  for (const provider of ['anthropic', 'gemini', 'openrouter', 'claude-code', 'kiro-cli']) {
    const a = authoringRepoAccess({ authoring: { repoAccess: true } }, provider);
    assert.equal(a.supported, false, provider);
    assert.match(a.reason, /drafting works from the session transcript only/i);
    assert.deepEqual(a.available, []);
  }
});
