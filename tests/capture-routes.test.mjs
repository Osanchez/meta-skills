/**
 * The recording API: what the Settings page reads, the switch per folder, and a scan on demand. The
 * sessions are invented and written to a temp folder, so the real scanner fills the index.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createApp } from '../web/server.mjs';
import { createRouter } from '../web/router.mjs';
import { captureHealth, registerCaptureRoutes } from '../web/routes/capture.mjs';
import { readAudit } from '../lib/audit.mjs';
import { CAPTURE_FOLDERS_PATH } from '../lib/capture/folders.mjs';
import { scanSessions } from '../lib/capture/scan.mjs';
import { acquireLock } from '../lib/locks.mjs';
import { STATE_DIR } from '../lib/paths.mjs';
import { deleteSession, listSessions } from '../lib/session-store/index.mjs';
import { agentStateText, captureHealthText, CAPTURE_ERROR_TERMS, sourceLabel } from '../web/app/src/reviewTerms.js';

const HOUR = 60 * 60 * 1000;
const locations = [
  { key: 'demo', origin: 'added', override: null, path: '/work/demo' },
  { key: 'found', origin: 'registry', override: null, path: '/work/found' },
];

let home;
beforeEach(async (t) => {
  home = mkdtempSync(join(tmpdir(), 'capture-routes-'));
  const before = process.env.METASKILLS_HARNESS_HOME;
  process.env.METASKILLS_HARNESS_HOME = home; // the job and the header read the agents' folders from here
  t.after(() => {
    if (before === undefined) delete process.env.METASKILLS_HARNESS_HOME; else process.env.METASKILLS_HARNESS_HOME = before;
    rmSync(home, { recursive: true, force: true });
  });
  for (const s of await listSessions()) await deleteSession(s.sessionId);
  rmSync(join(STATE_DIR, 'capture'), { recursive: true, force: true });
});

function claude(id, cwd, ago = 2 * HOUR) {
  const at = Date.now() - ago;
  const row = (n, type, content, over) => ({ type, uuid: `${id}-${n}`, sessionId: id, cwd, version: '9.9.9', timestamp: new Date(at - HOUR + n * 1000).toISOString(), message: { role: type, content }, ...over });
  const rows = [
    row(1, 'user', 'please do it'),
    row(2, 'assistant', [{ type: 'tool_use', id: `${id}-t`, name: 'Bash', input: { command: 'echo one' } }]),
    row(3, 'user', [{ type: 'tool_result', tool_use_id: `${id}-t`, content: 'ok' }], { toolUseResult: { stdout: 'ok', stderr: '' } }),
  ];
  const path = join(home, '.claude', 'projects', '-p', `${id}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  utimesSync(path, new Date(at), new Date(at));
}

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, body) => {
    const res = await fetch(base + path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  };
}

/** The capture routes alone, over invented folders. */
function routes(t) {
  const router = createRouter();
  registerCaptureRoutes(router, { opts: { home, locations, denyRoots: [] } });
  return listen(t, createServer((req, res) => router.handle(req, res)));
}

/** The whole app, as it runs. */
const app = (t) => listen(t, createApp({ authoring: {}, scheduler: { jobs: {} }, delivery: {}, web: { port: 0, bindHost: '127.0.0.1' } }).server);

test('GET /api/capture reports each folder and agent, and nothing of a session outside them but its number', async (t) => {
  claude('c1', '/work/demo');
  claude('c2', '/work/demo', 60 * 1000);
  claude('hidden-id', '/work/hidden-client');
  await scanSessions({ home, locations, denyRoots: [] });
  const { status, body, text } = await (await routes(t))('GET', '/api/capture');
  assert.equal(status, 200);
  assert.deepEqual(body.folders.map((f) => [f.key, f.path, f.record, f.defaultOn]), [['demo', '/work/demo', true, true], ['found', '/work/found', false, false]]);
  const [h] = body.folders[0].harnesses;
  assert.deepEqual({ ...h, lastSessionAt: typeof h.lastSessionAt }, { id: 'claude', label: 'Claude Code', found: 2, recorded: 1, waiting: 1, errors: {}, lastSessionAt: 'string' });
  assert.deepEqual(body.harnesses.map((x) => [x.id, x.state]), [['claude', 'ready'], ['codex', 'absent'], ['kiro', 'absent'], ['cursor', 'absent']]);
  assert.deepEqual(body.totals, { recorded: 1, waiting: 1, unmatched: 1 });
  assert.equal(body.lastScan.recorded, 1);
  assert.equal(body.hooks.installed, false);
  assert.equal(body.storage, 'sqlite');
  assert.doesNotMatch(text, /hidden|\.jsonl|projects/);
});

test('in a container the hooks are unknown, not missing', async (t) => {
  const call = await app(t);
  process.env.METASKILLS_IN_CONTAINER = '1';
  t.after(() => { delete process.env.METASKILLS_IN_CONTAINER; });
  assert.equal((await call('GET', '/api/capture')).body.hooks.installed, null);
  assert.equal((await call('GET', '/api/health')).body.capture.hooks.installed, null);
  assert.equal((await call('GET', '/api/settings')).body.capture.installed, null);
});

test('PUT switches one folder, says no in plain words, and is audited', async (t) => {
  const call = await routes(t);
  const on = await call('PUT', '/api/capture/folders/found', { record: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.key, 'found');
  assert.equal(on.body.record, true);
  assert.equal((await call('PUT', '/api/capture/folders/demo', { record: false })).body.record, false);
  assert.deepEqual((await call('GET', '/api/capture')).body.folders.map((f) => f.record), [false, true]);
  assert.deepEqual(readAudit({ action: 'capture-recording-set' }).map((a) => [a.key, a.record]).sort(), [['demo', false], ['found', true]]);

  assert.equal((await call('PUT', '/api/capture/folders/nope', { record: true })).status, 404);
  for (const bad of [{ record: 'yes' }, {}, null]) assert.equal((await call('PUT', '/api/capture/folders/demo', bad)).status, 400);
});

test('settings that cannot be read are reported on every folder and never overwritten', async (t) => {
  mkdirSync(dirname(CAPTURE_FOLDERS_PATH), { recursive: true });
  writeFileSync(CAPTURE_FOLDERS_PATH, '{ broken');
  const call = await routes(t);
  assert.deepEqual((await call('GET', '/api/capture')).body.folders.map((f) => [f.record, f.error]), [[false, 'settings-unreadable'], [false, 'settings-unreadable']]);
  assert.equal((await call('PUT', '/api/capture/folders/demo', { record: true })).status, 409);
  assert.equal(readFileSync(CAPTURE_FOLDERS_PATH, 'utf8'), '{ broken');
  const health = await captureHealth({ home, locations, denyRoots: [] });
  assert.equal(health.enabled, false);
  assert.match(captureHealthText(health), /can't be read/);
});

test('POST /api/capture/scan answers with a run that can be followed', async (t) => {
  const call = await app(t);
  const { status, body } = await call('POST', '/api/capture/scan');
  assert.equal(status, 202);
  let run;
  do {
    await new Promise((r) => setTimeout(r, 20));
    ({ run } = (await call('GET', `/api/runs/${body.runId}`)).body);
  } while (run.status === 'running');
  assert.equal(run.job, 'capture-ingest');
  assert.equal(run.status, 'success');
});

test('a scan asked for while one is going names the run that is going, or says it could not start', async (t) => {
  const call = await app(t);
  const lock = acquireLock('capture-ingest');
  t.after(() => lock.release());
  const refused = await call('POST', '/api/capture/scan');
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /another one is running/);

  const run = { runId: 'capture-ingest-going', job: 'capture-ingest', status: 'running', startedAt: new Date(Date.now() + HOUR).toISOString() };
  mkdirSync(join(STATE_DIR, 'runs'), { recursive: true });
  writeFileSync(join(STATE_DIR, 'runs', `${run.runId}.json`), JSON.stringify(run));
  t.after(() => rmSync(join(STATE_DIR, 'runs', `${run.runId}.json`)));
  assert.deepEqual(await call('POST', '/api/capture/scan').then((r) => [r.status, r.body]), [202, { runId: run.runId }]);
});

test('the header light needs a folder that records and an agent the hub can read', async () => {
  const opts = { home, denyRoots: [] };
  assert.equal((await captureHealth({ ...opts, locations })).enabled, false, 'no agent here yet');
  mkdirSync(join(home, '.cursor'), { recursive: true });
  assert.equal((await captureHealth({ ...opts, locations })).enabled, false, 'Cursor sessions cannot be read');
  claude('c1', '/work/demo');
  const on = await captureHealth({ ...opts, locations });
  assert.deepEqual([on.enabled, on.folders, on.agents], [true, 1, ['Claude Code']]);
  assert.match(captureHealthText(on), /recorded in 1 folder, from Claude Code/);
  const off = await captureHealth({ ...opts, locations: [locations[1]] });
  assert.equal(off.enabled, false);
  assert.match(captureHealthText(off), /no folder has recording on/);
});

test('every state, code and agent the scanner reports has words', () => {
  const cursor = { label: 'Cursor' };
  assert.equal(agentStateText({ ...cursor, state: 'pending' }), "Cursor is on this machine, but the hub can't read its sessions yet.");
  assert.equal(agentStateText({ ...cursor, state: 'absent' }), 'No Cursor data found.');
  assert.match(agentStateText({ ...cursor, state: 'absent' }, { container: true }), /or its folder isn't shared with the container\.$/);
  assert.match(agentStateText({ ...cursor, state: 'unreadable' }), /permission to read/);
  assert.deepEqual(Object.keys(CAPTURE_ERROR_TERMS).sort(), ['store-failed', 'unreadable', 'unsupported-format', 'verify-failed']);
  assert.equal(sourceLabel('codex'), 'Codex');
  assert.equal(sourceLabel('something-new'), 'something-new');
});
