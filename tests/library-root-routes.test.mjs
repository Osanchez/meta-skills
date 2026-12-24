/** The library-folder routes over HTTP: what the Settings card shows, and the code each refusal carries. */
import { DOMAIN_LIBRARY, DOMAIN_ORIGIN, createDomainLibrary, writeFiles, skillMd } from './helpers/domain-library.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { createRouter } = await import('../web/router.mjs');
const { registerSettingsRoutes } = await import('../web/routes/settings.mjs');
const { LIBRARY_SETTINGS_PATH, SUPPORT_ROOT } = await import('../lib/roots.mjs');

const settings = () => (existsSync(LIBRARY_SETTINGS_PATH) ? readFileSync(LIBRARY_SETTINGS_PATH, 'utf8') : null);

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ms-libroutes-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Serve the routes with the environment override off, unless asked, and no saved folder. */
async function serve(t, { envOverride = false } = {}) {
  rmSync(LIBRARY_SETTINGS_PATH, { force: true });
  if (!envOverride) {
    delete process.env.METASKILLS_LIBRARY_ROOT;
    t.after(() => { process.env.METASKILLS_LIBRARY_ROOT = DOMAIN_LIBRARY; });
  }
  const router = createRouter();
  registerSettingsRoutes(router);
  const server = createServer(async (req, res) => { if (!(await router.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/library-root`;
  const read = async (res) => ({ status: res.status, body: await res.json() });
  return {
    get: async () => read(await fetch(url)),
    put: async (body) => read(await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })),
    putRaw: async (body) => read(await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body })),
  };
}

test('GET describes a domain library: layout, domains, clashes, git state and the private folder', async (t) => {
  const { get } = await serve(t, { envOverride: true });
  const { status, body } = await get();
  assert.equal(status, 200);
  assert.equal(body.envOverride, true);
  assert.equal(body.missingRoot, null);
  assert.deepEqual(body.active, {
    path: DOMAIN_LIBRARY, exists: true, git: true, hasLibrary: true, layout: 'domain', canCreate: false, skills: 3,
    domains: [{ name: 'game-development', skills: 1 }, { name: 'general', skills: 2 }],
    clashes: [], supportDir: SUPPORT_ROOT, origin: DOMAIN_ORIGIN,
    gitState: { branch: 'main', dirty: false, ahead: 0, behind: 0 },
  });

  const clash = join(DOMAIN_LIBRARY, 'game-development', 'skills', 'write-brief');
  t.after(() => rmSync(clash, { recursive: true, force: true }));
  writeFiles(clash, { 'SKILL.md': skillMd('write-brief') });
  const { active } = (await get()).body;
  assert.deepEqual(active.clashes, [{ name: 'write-brief', domains: ['game-development', 'general'] }]);
  assert.equal(active.gitState.dirty, true);
});

test('PUT saves a domain repo as it is and says a restart is needed', async (t) => {
  const { get, put } = await serve(t);
  const { dir } = createDomainLibrary(join(tempDir(t), 'skills-repo'));
  const { status, body } = await put({ root: dir });
  assert.equal(status, 200);
  assert.deepEqual([body.stored, body.restartRequired, body.next.path, body.next.layout], [dir, true, dir, 'domain']);
  assert.equal(existsSync(join(dir, '.ai-shared')), false);
  assert.deepEqual((await get()).body, body);
});

test('a saved folder that is gone is named', async (t) => {
  const { get, put } = await serve(t);
  const { dir } = createDomainLibrary(join(tempDir(t), 'skills-repo'));
  await put({ root: dir });
  rmSync(dir, { recursive: true });
  assert.equal((await get()).body.missingRoot, dir);
});

test('each refusal carries its code and saves nothing', async (t) => {
  const { put } = await serve(t);
  const dir = tempDir(t);
  const empty = join(dir, 'empty');
  mkdirSync(empty);
  const full = join(dir, 'full');
  writeFiles(full, { 'index.js': 'x' });
  for (const [root, status, code] of [
    ['relative/path', 400, 'not-absolute'],
    [join(dir, 'gone'), 404, 'missing'],
    [empty, 422, 'no-library'],
    [full, 422, 'not-empty'],
  ]) {
    const r = await put({ root });
    assert.deepEqual([r.status, r.body.code], [status, code], root);
    assert.ok(r.body.error);
    assert.equal(r.body.canCreate, code === 'no-library', root);
  }
  assert.equal(settings(), null);
});

test('a repo with skills by domain never gets no-library, the code "Create empty library here" hangs on', async (t) => {
  const { put } = await serve(t);
  const { dir } = createDomainLibrary(join(tempDir(t), 'skills-repo'));
  const inside = ['general', 'general/skills', 'general/skills/write-brief', 'tests'].map((p) => join(dir, p));
  for (const root of inside) {
    for (const init of [false, true]) {
      const r = await put({ root, init });
      assert.deepEqual([r.status, r.body.code], [422, 'inside-repo'], root);
      assert.ok(r.body.error.includes(dir), 'names the folder to pick instead');
    }
  }
  const r = await put({ root: dir, init: true });
  assert.deepEqual([r.status, r.body.code], [409, 'has-skills']);
  for (const p of [dir, ...inside]) assert.equal(existsSync(join(p, '.ai-shared')), false, p);
  assert.equal(settings(), null);
});

test('init creates a library in an empty folder', async (t) => {
  const { put } = await serve(t);
  const dir = join(tempDir(t), 'new-library');
  mkdirSync(dir);
  const { status, body } = await put({ root: dir, init: true });
  assert.equal(status, 200);
  assert.deepEqual([body.next.path, body.next.layout, body.next.git], [dir, 'ai-shared', true]);
});

test('a missing, malformed or empty body is 400 and keeps the saved folder; null goes back to the default', async (t) => {
  const { put, putRaw } = await serve(t);
  const { dir } = createDomainLibrary(join(tempDir(t), 'skills-repo'));
  await put({ root: dir });
  const saved = settings();
  for (const raw of [undefined, '', '{"root":', '{}', '[]', 'null', '"text"', '{"init":true}', '{"root":""}', '{"root":"  "}', '{"root":7}']) {
    const r = await putRaw(raw);
    assert.equal(r.status, 400, String(raw));
    assert.ok(r.body.error);
    assert.equal(settings(), saved, String(raw));
  }
  const r = await put({ root: null });
  assert.deepEqual([r.status, r.body.stored], [200, null]);
});

test('creating a library in a folder that can not be written is 403, not an internal error', { skip: process.getuid?.() === 0 && 'root can write anywhere' }, async (t) => {
  const { put } = await serve(t);
  const dir = tempDir(t);
  chmodSync(dir, 0o555);
  const r = await put({ root: dir, init: true });
  assert.deepEqual([r.status, r.body.code, r.body.canCreate], [403, 'not-writable', false]);
  assert.equal(settings(), null);
});
