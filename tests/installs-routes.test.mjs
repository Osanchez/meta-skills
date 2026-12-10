/**
 * installs-routes.test.mjs — the hub's install routes over a real HTTP server, against a sandbox
 * home and source tree. The install logic itself is covered in scripts/ai/tests/installs.test.mjs;
 * this checks the HTTP contract the Install dialog depends on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter } from '../web/router.mjs';
import { registerInstallRoutes, INSTALL_LOCK } from '../web/routes/installs.mjs';
import { acquireLock } from '../lib/locks.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ms-installs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const skillsSrc = join(root, 'skills');
  const workflowsSrc = join(root, 'workflows');
  const modsSrc = join(root, 'mods');
  mkdirSync(home);
  mkdirSync(join(skillsSrc, 'demo'), { recursive: true });
  writeFileSync(join(skillsSrc, 'demo', 'SKILL.md'), '---\nname: demo\n---\nbody\n');
  mkdirSync(workflowsSrc);
  writeFileSync(join(workflowsSrc, 'flow.workflow.json'), '{"name":"flow","steps":[]}');
  const repo = { key: 'one', root: join(root, 'one') };
  mkdirSync(repo.root);
  const cli = async () => ({ ok: false, code: 'ENOENT', stdout: '', stderr: '', error: 'no claude here' });
  return { home, skillsSrc, workflowsSrc, modsSrc, repo, ctx: { home, skillsSrc, workflowsSrc, modsSrc, cli, repos: async () => [repo] } };
}

async function serve(t, ctx) {
  const router = createRouter();
  registerInstallRoutes(router, { ctx });
  const server = createServer(async (req, res) => { if (!(await router.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { base, post };
}

test('status, install to picked harnesses, the list summary, then uninstall from all', async (t) => {
  const f = fixture(t);
  const { base, post } = await serve(t, f.ctx);

  const before = await (await fetch(`${base}/api/installs/skill/demo`)).json();
  assert.deepEqual(before.targets.filter((x) => x.scope === 'user').map((x) => x.state), ['absent', 'absent', 'absent', 'absent', 'absent']);
  // The fixture's one repo is offered once per harness, by its project folder.
  assert.deepEqual(before.targets.filter((x) => x.scope === 'repo').map((x) => x.id), ['one:claude-code', 'one:kiro', 'one:cursor', 'one:copilot', 'one:codex']);

  const r = await post('/api/installs/skill/demo', { action: 'install', targets: ['kiro', 'copilot'] });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(body.status.targets.filter((x) => x.state === 'installed').map((x) => x.id), ['kiro', 'copilot']);
  assert.ok(existsSync(join(f.home, '.kiro/skills/demo/SKILL.md')));

  const sum = await (await fetch(`${base}/api/installs/skills`)).json();
  assert.deepEqual(sum.skills.demo.installed, ['kiro', 'copilot']);

  const un = await (await post('/api/installs/skill/demo', { action: 'uninstall', targets: 'all' })).json();
  assert.ok(un.status.targets.every((x) => x.state === 'absent'));
});

test('workflow targets are the resolved repos', async (t) => {
  const f = fixture(t);
  const { base, post } = await serve(t, f.ctx);
  const st = await (await fetch(`${base}/api/installs/workflow/flow`)).json();
  assert.deepEqual(st.targets.map((x) => [x.id, x.state]), [['one', 'absent']]);
  const r = await (await post('/api/installs/workflow/flow', { action: 'install', targets: ['one'] })).json();
  assert.equal(r.status.targets[0].state, 'installed');
  assert.ok(existsSync(join(f.repo.root, '.kiro/workflows/flow.workflow.json')));
});

test('bad requests are refused with the right status', async (t) => {
  const f = fixture(t);
  const { base, post } = await serve(t, f.ctx);
  assert.equal((await fetch(`${base}/api/installs/agent/demo`)).status, 404);
  assert.equal((await fetch(`${base}/api/installs/skill/nope`)).status, 404);
  assert.equal((await post('/api/installs/skill/demo', { action: 'delete', targets: 'all' })).status, 400);
  assert.equal((await post('/api/installs/skill/demo', { action: 'install', targets: [] })).status, 400);
  assert.equal((await post('/api/installs/skill/demo', { action: 'install', targets: ['emacs'] })).status, 400);
});

test('a held install lock answers 409 instead of racing the auto-update', async (t) => {
  const f = fixture(t);
  const { post } = await serve(t, f.ctx);
  const lock = acquireLock(INSTALL_LOCK);
  try {
    assert.equal((await post('/api/installs/skill/demo', { action: 'install', targets: 'all' })).status, 409);
    assert.equal((await post('/api/installs/update', {})).status, 409);
  } finally {
    lock.release();
  }
  // The update runs against the sandbox home, never the real one.
  await post('/api/installs/skill/demo', { action: 'install', targets: ['cursor'] });
  writeFileSync(join(f.skillsSrc, 'demo', 'SKILL.md'), '---\nname: demo\n---\nnew body\n');
  const up = await post('/api/installs/update', {});
  assert.equal(up.status, 200);
  assert.deepEqual((await up.json()).changes.map((c) => [c.name, c.target, c.action]), [['demo', 'cursor', 'updated']]);
});
