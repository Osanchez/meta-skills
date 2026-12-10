/**
 * repos-routes.test.mjs — the Settings page's repo routes over a real HTTP server, against a sandbox
 * checkout and home folder. The resolution rules live in scripts/ai/tests/repo-settings.test.mjs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter } from '../web/router.mjs';
import { registerRepoRoutes } from '../web/routes/repos.mjs';

async function serve(t) {
  const base = mkdtempSync(join(tmpdir(), 'ms-repos-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'devtools');
  const home = join(base, 'home');
  mkdirSync(join(root, '.ai-shared/context'), { recursive: true });
  mkdirSync(join(home, 'zz-found', '.git'), { recursive: true });
  writeFileSync(join(root, '.ai-shared/context/repos.yaml'), 'repos:\n  zz-found:\n    root: /nope\n');
  const router = createRouter();
  registerRepoRoutes(router, { opts: { root, home, env: {} } });
  const server = createServer(async (req, res) => { if (!(await router.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, body) => fetch(`${url}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { root, home, call };
}

test('a missing repo is reported with a home-folder suggestion, then fixed by PUT', async (t) => {
  const s = await serve(t);
  const before = await (await s.call('GET', '/api/repos')).json();
  assert.equal(before.repos[0].status, 'missing');
  assert.deepEqual(before.repos[0].suggestions, [join(s.home, 'zz-found')]);
  const put = await s.call('PUT', '/api/repos/zz-found', { path: join(s.home, 'zz-found') });
  assert.equal(put.status, 200);
  assert.match(readFileSync(join(s.root, '.ai-shared/personal/repo-roots.env'), 'utf8'), /^METASKILLS_REPO_ROOT_ZZ_FOUND=/m);
  assert.equal((await (await s.call('GET', '/api/repos')).json()).repos[0].status, 'found');
  assert.equal((await s.call('DELETE', '/api/repos/zz-found?mode=reset')).status, 200);
  assert.equal((await (await s.call('GET', '/api/repos')).json()).repos[0].status, 'missing');
});

test('add, browse and remove a personal repo; bad input gets the right status', async (t) => {
  const s = await serve(t);
  mkdirSync(join(s.home, 'side', '.git'), { recursive: true });
  const browse = await (await s.call('GET', '/api/repos/browse')).json();
  assert.deepEqual(browse.entries.map((e) => e.name).sort(), ['side', 'zz-found']);
  assert.equal((await s.call('GET', `/api/repos/browse?path=${encodeURIComponent('/')}`)).status, 403);
  assert.equal((await s.call('POST', '/api/repos', { key: 'side', path: join(s.home, 'side') })).status, 200);
  assert.equal((await s.call('POST', '/api/repos', { key: 'side', path: join(s.home, 'side') })).status, 409);
  assert.equal((await s.call('POST', '/api/repos', { key: 'x', path: join(s.home, 'nope') })).status, 404);
  assert.equal((await s.call('PUT', '/api/repos/zz-found', { path: 'relative' })).status, 400);
  const list = (await (await s.call('GET', '/api/repos')).json()).repos;
  assert.deepEqual(list.map((r) => [r.key, r.origin]), [['zz-found', 'registry'], ['side', 'added']]);
  assert.equal((await s.call('DELETE', '/api/repos/side')).status, 200);
  assert.equal((await s.call('DELETE', '/api/repos/zz-found')).status, 404, 'a registry repo is reset, never removed');
});
