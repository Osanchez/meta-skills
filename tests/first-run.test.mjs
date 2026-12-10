/**
 * first-run.test.mjs — guards the "fresh clone must not be broken" contract.
 *
 * On a first run, state/ contains nothing but its own .gitignore: no config.json, no
 * schedules.json, no sessions/, no capture flag. Every reader must degrade to a sane default and
 * every writer must create what it needs, so the UI works on first load and the first toggle
 * persists without anyone hand-editing a file.
 *
 * These assertions are cheap on purpose. The full end-to-end proof — booting the server with no
 * state/, no .env and no node_modules — is documented in README.md; this file keeps the underlying
 * guarantees from regressing between those manual runs.
 *
 * The suite's own state dir is already a fresh sandbox (tests/setup-isolated-state.mjs), which is
 * itself close to first-run conditions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  writeJsonAtomic, appendLine, writeTextAtomic,
  readJson, readNdjson, readText, listDir, exists,
} from '../lib/store.mjs';
import { loadSchedules, updateSchedule } from '../lib/scheduler.mjs';
import { SCHEDULES_PATH } from '../lib/paths.mjs';
import { saveSession, listSessions, deleteSession, currentBackendName } from '../lib/session-store/index.mjs';

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-firstrun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('every writer creates missing parent directories', (t) => {
  const root = tempRoot(t);
  // Deliberately several levels deep and entirely absent — the shape of a fresh state/ tree.
  const jsonPath = join(root, 'a', 'b', 'c', 'thing.json');
  const ndjsonPath = join(root, 'd', 'e', 'log.jsonl');
  const textPath = join(root, 'f', 'g', 'SKILL.md');

  writeJsonAtomic(jsonPath, { ok: true });
  appendLine(ndjsonPath, { line: 1 });
  writeTextAtomic(textPath, 'body');

  assert.deepEqual(readJson(jsonPath), { ok: true });
  assert.deepEqual(readNdjson(ndjsonPath), [{ line: 1 }]);
  assert.equal(readText(textPath), 'body');
});

test('every reader degrades to a default instead of throwing on a missing path', (t) => {
  const root = tempRoot(t);
  const missing = join(root, 'nope', 'not-here.json');

  assert.equal(readJson(missing), null);
  assert.equal(readJson(missing, { seeded: true }).seeded, true);
  assert.deepEqual(readNdjson(missing), []);
  assert.equal(readText(missing), null);
  assert.deepEqual(listDir(join(root, 'nope')), []);
  assert.equal(exists(missing), false);
});

test('a writer can create a file whose directory does not exist yet, then re-read it', (t) => {
  const root = tempRoot(t);
  const path = join(root, 'state', 'config.json');
  assert.equal(existsSync(dirname(path)), false, 'the directory really is absent to begin with');

  writeJsonAtomic(path, { scheduler: { enabled: true } });

  assert.equal(readJson(path).scheduler.enabled, true);
});

test('loadSchedules seeds from config when schedules.json does not exist', (t) => {
  const backup = existsSync(SCHEDULES_PATH) ? readFileSync(SCHEDULES_PATH, 'utf8') : null;
  t.after(() => {
    if (backup === null) rmSync(SCHEDULES_PATH, { force: true });
    else writeFileSync(SCHEDULES_PATH, backup);
  });
  rmSync(SCHEDULES_PATH, { force: true });

  const seeded = loadSchedules();
  assert.ok(Object.keys(seeded).length > 0, 'a first-time user sees the full job list, not an empty page');
  for (const [job, s] of Object.entries(seeded)) {
    assert.equal(typeof s.enabled, 'boolean', `${job} has an enabled flag`);
    assert.ok(s.cron, `${job} has a cron`);
    assert.equal(s.lastRunAt, null, `${job} has never run yet`);
  }

  // ...and the first toggle persists the file rather than silently doing nothing.
  updateSchedule(Object.keys(seeded)[0], { enabled: true });
  assert.equal(existsSync(SCHEDULES_PATH), true, 'the first write creates schedules.json');
});

test('the default session-store backend does not statically import the AWS SDK', () => {
  // A source-level contract, because the failure it guards against is an IMPORT-TIME crash: a
  // static `import ... from './dynamodb.mjs'` pulls the AWS SDK into every path through this
  // module — including the capture hook on every tool call — and breaks the default `local`
  // backend outright on any install that lacks the SDK.
  const src = readFileSync(new URL('../lib/session-store/index.mjs', import.meta.url), 'utf8');
  const staticImports = src.split('\n').filter((l) => /^\s*import\b/.test(l));
  assert.equal(
    staticImports.some((l) => l.includes('dynamodb')), false,
    'dynamodb.mjs must be imported lazily, inside resolveBackend()',
  );
  // sqlite must be lazy for the same reason: importing node:sqlite emits an ExperimentalWarning on
  // Node 22, and the capture hook runs on every tool call.
  assert.equal(
    staticImports.some((l) => l.includes('./sqlite.mjs')), false,
    'sqlite.mjs must be imported lazily too',
  );
  assert.equal(currentBackendName(), 'sqlite', 'sqlite is the default since 2026-08-21');
});

test('the local backend round-trips a session with no prior state directory', async (t) => {
  const id = 'first-run-probe';
  t.after(async () => { await deleteSession(id); });

  await saveSession({
    sessionId: id, repoName: 'probe', outcome: 'unknown',
    finalizedAt: new Date(0).toISOString(), startedAt: new Date(0).toISOString(),
    endedAt: new Date(0).toISOString(), stepCount: 0, turnCount: 0, steps: [],
  });

  const found = (await listSessions()).find((s) => s.sessionId === id);
  assert.ok(found, 'saveSession created whatever directories it needed');
});
