/**
 * session-store.test.mjs — the "local" backend is always exercised (no external dependency).
 * The "dynamodb" backend is exercised against a REAL DynamoDB Local instance when one is
 * reachable at DYNAMODB_ENDPOINT (default http://127.0.0.1:8000 — `./metaskills.sh db:up`),
 * and gracefully skipped with a clear reason otherwise — this suite must not hard-depend on a
 * container being up for an ordinary `npm run ms:selftest`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import * as localBackend from '../lib/session-store/local.mjs';
import * as dynamodbBackend from '../lib/session-store/dynamodb.mjs';
import { saveSession, getSession, deleteSession, isFinalized, currentBackendName, ensureReady } from '../lib/session-store/index.mjs';
import { sessionFinalizedPath } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

const DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT || 'http://127.0.0.1:8000';
const DYNAMODB_TABLE = `metaskills-sessions-test-${randomHex(4)}`;

async function dynamoDbReachable() {
  try {
    const res = await fetch(DYNAMODB_ENDPOINT, { method: 'POST', signal: AbortSignal.timeout(1000) });
    return res.status < 500; // any HTTP response (even 400) means something is listening and speaking HTTP
  } catch {
    return false;
  }
}

const dynamoAvailable = await dynamoDbReachable();
if (!dynamoAvailable) {
  console.log(`  (skipping DynamoDB backend tests — nothing reachable at ${DYNAMODB_ENDPOINT}; run ./metaskills.sh db:up to enable them)`);
}

function fakeRecord(overrides = {}) {
  return { sessionId: `test-sess-${randomHex(4)}`, repoName: 'dev-tools', outcome: 'success', stepCount: 1, ...overrides };
}

// ── local backend — always run, no external dependency ──────────────────────────────────────

test('local backend: save + get + list + delete round-trip', async (t) => {
  const record = fakeRecord();
  t.after(() => rmSync(sessionFinalizedPath(record.sessionId), { force: true }));

  await localBackend.saveSession(record);
  const fetched = await localBackend.getSession(record.sessionId);
  assert.deepEqual(fetched, record);

  const all = await localBackend.listSessions();
  assert.ok(all.some((r) => r.sessionId === record.sessionId));

  assert.equal(await localBackend.isFinalized(record.sessionId), true);
  await localBackend.deleteSession(record.sessionId);
  assert.equal(await localBackend.getSession(record.sessionId), null);
  assert.equal(await localBackend.isFinalized(record.sessionId), false);
});

test('local backend: getSession on a nonexistent id returns null, not a throw', async () => {
  assert.equal(await localBackend.getSession(`nonexistent-${randomHex(4)}`), null);
});

test('local backend: listSessions respects a limit', async (t) => {
  const records = Array.from({ length: 3 }, () => fakeRecord());
  t.after(() => { for (const r of records) rmSync(sessionFinalizedPath(r.sessionId), { force: true }); });
  for (const r of records) await localBackend.saveSession(r);

  const limited = await localBackend.listSessions({ limit: 2 });
  assert.equal(limited.length, 2);
});

// ── index.mjs — backend selection ────────────────────────────────────────────────────────────

test('index.mjs defaults to the local backend and delegates correctly', async (t) => {
  const record = fakeRecord();
  t.after(() => rmSync(sessionFinalizedPath(record.sessionId), { force: true }));

  const config = { storage: { backend: 'local', dynamodb: {} } };
  assert.equal(currentBackendName({ config }), 'local');

  await saveSession(record, { config });
  assert.deepEqual(await getSession(record.sessionId, { config }), record);
  assert.equal(await isFinalized(record.sessionId, { config }), true);
  await deleteSession(record.sessionId, { config });
  assert.equal(await getSession(record.sessionId, { config }), null);
});

test('index.mjs ensureReady no-ops for the local backend', async () => {
  const config = { storage: { backend: 'local', dynamodb: {} } };
  await assert.doesNotReject(() => ensureReady({ config }));
});

// ── dynamodb backend — real integration test against DynamoDB Local, when reachable ─────────

test('dynamodb backend: ensureReady creates the table idempotently', { skip: !dynamoAvailable }, async (t) => {
  dynamodbBackend.resetClientCache();
  const cfg = { tableName: DYNAMODB_TABLE, region: 'local', endpoint: DYNAMODB_ENDPOINT };
  t.after(dynamodbBackend.resetClientCache);

  const first = await dynamodbBackend.ensureReady(cfg);
  assert.equal(first.created, true);
  const second = await dynamodbBackend.ensureReady(cfg);
  assert.equal(second.created, false);
});

test('dynamodb backend: save + get + list + delete round-trip against a REAL instance', { skip: !dynamoAvailable }, async (t) => {
  dynamodbBackend.resetClientCache();
  const cfg = { tableName: DYNAMODB_TABLE, region: 'local', endpoint: DYNAMODB_ENDPOINT };
  await dynamodbBackend.ensureReady(cfg);
  const record = fakeRecord();
  t.after(async () => { await dynamodbBackend.deleteSession(record.sessionId, cfg); dynamodbBackend.resetClientCache(); });

  await dynamodbBackend.saveSession(record, cfg);
  const fetched = await dynamodbBackend.getSession(record.sessionId, cfg);
  assert.deepEqual(fetched, record);

  const all = await dynamodbBackend.listSessions({}, cfg);
  assert.ok(all.some((r) => r.sessionId === record.sessionId));

  assert.equal(await dynamodbBackend.isFinalized(record.sessionId, cfg), true);
  await dynamodbBackend.deleteSession(record.sessionId, cfg);
  assert.equal(await dynamodbBackend.getSession(record.sessionId, cfg), null);
});

test('dynamodb backend: getSession on a nonexistent id returns null, not a throw', { skip: !dynamoAvailable }, async (t) => {
  dynamodbBackend.resetClientCache();
  const cfg = { tableName: DYNAMODB_TABLE, region: 'local', endpoint: DYNAMODB_ENDPOINT };
  await dynamodbBackend.ensureReady(cfg);
  t.after(dynamodbBackend.resetClientCache);
  assert.equal(await dynamodbBackend.getSession(`nonexistent-${randomHex(4)}`, cfg), null);
});

test('index.mjs correctly delegates to dynamodb when configured', { skip: !dynamoAvailable }, async (t) => {
  dynamodbBackend.resetClientCache();
  const config = { storage: { backend: 'dynamodb', dynamodb: { tableName: DYNAMODB_TABLE, region: 'local', endpoint: DYNAMODB_ENDPOINT } } };
  await ensureReady({ config });
  assert.equal(currentBackendName({ config }), 'dynamodb');

  const record = fakeRecord();
  t.after(async () => { await deleteSession(record.sessionId, { config }); dynamodbBackend.resetClientCache(); });

  await saveSession(record, { config });
  assert.deepEqual(await getSession(record.sessionId, { config }), record);
});
