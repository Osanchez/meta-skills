/**
 * capture-registry.test.mjs — the adapter list, the Cursor placeholder, and the folder filter on the
 * Kiro importer. Every transcript here is invented.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADAPTERS, getAdapter } from '../lib/capture/registry.mjs';
import { importKiroSessions, kiroSessionId } from '../lib/kiro/import.mjs';
import { sessionSpoolPath } from '../lib/paths.mjs';
import { exists } from '../lib/store.mjs';
import { getSession } from '../lib/session-store/index.mjs';
import { INSTALL_HARNESS_META } from '../web/app/src/harness.js';

const base = mkdtempSync(join(tmpdir(), 'capture-registry-'));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const newHome = () => { const d = join(base, `home${++n}`); mkdirSync(d); return d; };

const row = (kind, data) => `${JSON.stringify({ version: 'v1', kind, data })}\n`;
const result = (id, builtIn) => row('ToolResults', {
  results: { [id]: { tool: { kind: { BuiltIn: builtIn } }, result: { Success: { items: [{ Json: { stdout: 'ok' } }] } } } },
});
const shell = (id, command) => result(id, { ExecuteCmd: { command, working_dir: '.' } });
const inFolder = (cwd) => result('ws', { Mcp: { serverName: 'demo', toolName: 'open', params: { workspaceUri: `file://${cwd}` } } });
const promptRow = (text) => row('Prompt', { content: [{ kind: 'text', data: text }] });

/** A home folder holding the given Kiro transcripts, as { uuid: text }. */
function kiroHome(transcripts) {
  const home = newHome();
  const dir = join(home, '.kiro', 'sessions', 'cli');
  mkdirSync(dir, { recursive: true });
  for (const [uuid, text] of Object.entries(transcripts)) writeFileSync(join(dir, `${uuid}.jsonl`), text);
  return { home, dir };
}
const acceptOnly = (path) => (cwd) => (cwd === path ? { key: 'demo', path } : null);

test('every entry has the adapter interface', async () => {
  assert.deepEqual(ADAPTERS.map((a) => a.id), ['claude', 'codex', 'kiro', 'cursor']);
  for (const a of ADAPTERS) {
    assert.ok(a.label, `${a.id} label`);
    assert.ok(Object.hasOwn(INSTALL_HARNESS_META, a.installId), `${a.id} installId`);
    assert.ok(['ready', 'pending'].includes(a.status), `${a.id} status`);
    assert.equal(a.presence(newHome()), 'absent', `${a.id} presence in an empty home`);
    if (a.scan) assert.equal(typeof a.scan, 'function', `${a.id} scan`);
    else {
      for (const fn of ['files', 'header', 'events']) assert.equal(typeof a[fn], 'function', `${a.id} ${fn}`);
      assert.deepEqual(await a.files(newHome()), [], `${a.id} files in an empty home`);
    }
  }
  assert.equal(getAdapter('kiro').id, 'kiro');
  assert.equal(getAdapter('nope'), null);
});

test('every entry is described in schemas/', () => {
  const schemas = new URL('../schemas/', import.meta.url);
  const { sources } = JSON.parse(readFileSync(new URL('sources.json', schemas), 'utf8'));
  assert.deepEqual(Object.keys(sources).sort(), ADAPTERS.map((a) => a.id).sort());
  for (const a of ADAPTERS) {
    assert.equal(sources[a.id].spec, `${a.id}.md`);
    assert.ok(readFileSync(new URL(`${a.id}.md`, schemas), 'utf8').length > 0);
  }
});

test('Cursor is found but lists no files, and nothing in its folder is opened', async (t) => {
  const cursor = getAdapter('cursor');
  const home = newHome();
  const dir = join(home, '.cursor');
  mkdirSync(dir);
  writeFileSync(join(dir, 'session.jsonl'), '{}\n');
  chmodSync(dir, 0o000); // listing or opening anything inside would now fail
  t.after(() => chmodSync(dir, 0o700));

  assert.equal(cursor.status, 'pending');
  assert.equal(cursor.presence(home), 'found');
  assert.deepEqual(await cursor.files(home), []);

  const other = newHome();
  writeFileSync(join(other, '.cursor'), '');
  assert.equal(cursor.presence(other), 'absent', 'a file is not the Cursor folder');
});

test('Kiro presence tells a missing folder from one that cannot be read', { skip: process.getuid?.() === 0 }, (t) => {
  const { home, dir } = kiroHome({});
  assert.equal(getAdapter('kiro').presence(home), 'found');
  chmodSync(dir, 0o000);
  t.after(() => chmodSync(dir, 0o700));
  assert.equal(getAdapter('kiro').presence(home), 'unreadable');
});

test('a Kiro session outside every folder, or with no known folder, is not stored or logged', async () => {
  const { home } = kiroHome({
    'reg-in': inFolder('/work/demo') + shell('a1', 'ls'),
    'reg-out': inFolder('/work/other') + shell('b1', 'ls'),
    'reg-none': shell('c1', 'ls'),
  });
  const asked = [];
  const logs = [];
  const accept = (cwd) => { asked.push(cwd); return acceptOnly('/work/demo')(cwd); };
  const res = await getAdapter('kiro').scan({ home, accept, log: (l) => logs.push(l) });

  assert.deepEqual(res, { scanned: 3, imported: 1, skipped: 0, linked: 0, unmatched: 2 });
  assert.deepEqual(asked.sort(), ['/work/demo', '/work/other'], 'a session with no cwd is never offered');
  assert.equal((await getSession(kiroSessionId('reg-in'))).source, 'kiro');
  for (const uuid of ['reg-out', 'reg-none']) {
    assert.equal(await getSession(kiroSessionId(uuid)), null);
    assert.equal(exists(sessionSpoolPath(kiroSessionId(uuid))), false, 'no spool either');
    assert.ok(!logs.join('\n').includes(uuid));
  }
});

test('an async accept that answers null still leaves the session out', async () => {
  const { home } = kiroHome({ 'reg-async': inFolder('/work/other') + shell('a1', 'ls') });
  const res = await getAdapter('kiro').scan({ home, accept: async () => null });
  assert.equal(res.unmatched, 1);
  assert.equal(await getSession(kiroSessionId('reg-async')), null);
});

test('the Kiro adapter refuses to scan without a folder filter', async () => {
  const { home } = kiroHome({ 'reg-nofilter': shell('a1', 'ls') });
  await assert.rejects(getAdapter('kiro').scan({ home }), TypeError);
  assert.equal(await getSession(kiroSessionId('reg-nofilter')), null);
});

test('a stored session stays when its folder stops recording and its transcript grows', async () => {
  const { home, dir } = kiroHome({ 'reg-off': inFolder('/work/demo') + shell('a1', 'ls') });
  const kiro = getAdapter('kiro');
  await kiro.scan({ home, accept: acceptOnly('/work/demo') });
  appendFileSync(join(dir, 'reg-off.jsonl'), shell('a2', 'pwd'));

  assert.equal((await kiro.scan({ home, accept: () => null })).unmatched, 1);
  assert.equal((await getSession(kiroSessionId('reg-off'))).stepCount, 2);
  await kiro.scan({ home, accept: acceptOnly('/work/demo') });
  assert.equal((await getSession(kiroSessionId('reg-off'))).stepCount, 3);
});

test('without accept the importer stores every session', async () => {
  const { dir } = kiroHome({
    'reg-all-1': inFolder('/work/other') + shell('a1', 'ls'),
    'reg-all-2': shell('b1', 'ls'),
  });
  assert.deepEqual(await importKiroSessions({ dir }), { scanned: 2, imported: 2, skipped: 0, linked: 0 });
  assert.ok(await getSession(kiroSessionId('reg-all-2')));
});

test('a transcript that does not parse is logged as a code, never quoted, and does not stop the sweep', async () => {
  const { dir } = kiroHome({
    'reg-bad-child': 'private words, not JSON\n',
    'reg-bad-parent': 'more private words\n',
    'reg-good': promptRow('hello') + shell('a1', 'ls'),
  });
  // The sidecar makes the linking pass read both broken files too.
  writeFileSync(join(dir, 'reg-bad-child.json'), JSON.stringify({ parent_session_id: 'reg-bad-parent' }));
  const logs = [];
  const res = await importKiroSessions({ dir, log: (l) => logs.push(l) });
  assert.deepEqual(res, { scanned: 3, imported: 1, skipped: 2, linked: 0 });
  assert.ok(logs.includes('kiro import failed for reg-bad-child: unsupported-format'));
  assert.doesNotMatch(logs.join('\n'), /private/);
});
