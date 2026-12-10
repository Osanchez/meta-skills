/**
 * session-store-sqlite.test.mjs — the SQLite session backend and the migration proof.
 *
 * The assertions that matter are about EQUIVALENCE and ABSENCE. A storage migration must round-trip
 * data unchanged, and the fields where "absent" carries meaning must stay absent. Both are places
 * where a backend can look like it works while quietly altering what it stores — which is exactly
 * what `compareBackends` caught on its first real run (a string `prNumber` coerced to an integer by
 * INTEGER column affinity).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as sqlite from '../lib/session-store/sqlite.mjs';
import * as local from '../lib/session-store/local.mjs';
import { importLocalToSqlite, compareBackends } from '../lib/session-store/migrate.mjs';

function freshDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-sqlite-'));
  sqlite.close();
  sqlite.open(join(dir, 'test.db'));
  t.after(() => { sqlite.close(); rmSync(dir, { recursive: true, force: true }); });
}

const record = (over = {}) => ({
  sessionId: 's1',
  source: 'claude',
  repoName: 'dev-tools',
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: '2026-01-01T00:30:00.000Z',
  finalizedAt: '2026-01-01T00:31:00.000Z',
  trigger: 'stop',
  endReason: 'clean',
  stepCount: 2,
  turnCount: 1,
  outcome: 'unknown',
  steps: [
    { ts: '2026-01-01T00:01:00.000Z', tool_name: 'Bash', tool_input: { command: 'ls' }, duration_ms: 5 },
    { ts: '2026-01-01T00:02:00.000Z', tool_name: 'Edit', tool_input: { file: 'a.mjs' }, duration_ms: 9 },
  ],
  ...over,
});

test('a record round-trips through SQLite unchanged', async (t) => {
  freshDb(t);
  const r = record();
  await sqlite.saveSession(r);
  assert.deepEqual(await sqlite.getSession('s1'), r);
});

test('outcomeSignals absent stays ABSENT, not defaulted to an empty object', async (t) => {
  freshDb(t);
  // The Review queue renders "never labelled" and "labelled but inconclusive" as different badges,
  // and only one is worth acting on. A backend that defaulted this to {} would silently merge them.
  await sqlite.saveSession(record());
  const unlabelled = await sqlite.getSession('s1');
  assert.equal('outcomeSignals' in unlabelled, false);

  await sqlite.saveSession(record({ outcomeSignals: { inSession: 'unknown', pr: 'unknown', explicitFeedback: null } }));
  const labelled = await sqlite.getSession('s1');
  assert.deepEqual(labelled.outcomeSignals, { inSession: 'unknown', pr: 'unknown', explicitFeedback: null });
});

test('a string prNumber is NOT coerced to a number', async (t) => {
  freshDb(t);
  // The live-data bug. INTEGER column affinity turned the string "14487" the real records contain
  // into 14487 — invisible, harmless-looking, and a data change smuggled into a storage migration.
  await sqlite.saveSession(record({ prNumber: '14487' }));
  const asString = await sqlite.getSession('s1');
  assert.strictEqual(asString.prNumber, '14487');

  // And a genuine number survives as a number, so the fix did not just move the coercion.
  await sqlite.saveSession(record({ sessionId: 's2', prNumber: 14487 }));
  assert.strictEqual((await sqlite.getSession('s2')).prNumber, 14487);
});

test('fields the schema does not model survive a write/read cycle', async (t) => {
  freshDb(t);
  // An older or newer record shape must not be silently truncated by a backend that only knows
  // today's columns.
  await sqlite.saveSession(record({ someFutureField: { nested: [1, 2] }, anotherOne: 'x' }));
  const got = await sqlite.getSession('s1');
  assert.deepEqual(got.someFutureField, { nested: [1, 2] });
  assert.equal(got.anotherOne, 'x');
});

test('saveSession REPLACES steps rather than appending them', async (t) => {
  freshDb(t);
  await sqlite.saveSession(record());
  await sqlite.saveSession(record({ steps: [{ ts: 't', tool_name: 'Read' }] }));
  const got = await sqlite.getSession('s1');
  assert.equal(got.steps.length, 1, 'a shorter steps array must shorten the stored one');
  assert.equal(got.steps[0].tool_name, 'Read');
});

test('withSteps:false returns metadata only — the reason this backend exists', async (t) => {
  freshDb(t);
  await sqlite.saveSession(record());
  const [meta] = await sqlite.listSessions({ withSteps: false });
  assert.equal(meta.sessionId, 's1');
  assert.equal(meta.stepCount, 2, 'the COUNT is metadata and survives');
  assert.deepEqual(meta.steps, [], 'but no step bodies were read');

  // The default must stay true: shapeKey() reads steps[].tool_name, so a default that dropped them
  // would make clustering silently stop finding anything.
  const [full] = await sqlite.listSessions();
  assert.equal(full.steps.length, 2);
});

test('listSessions orders newest first and honours limit', async (t) => {
  freshDb(t);
  await sqlite.saveSession(record({ sessionId: 'old', finalizedAt: '2026-01-01T00:00:00.000Z' }));
  await sqlite.saveSession(record({ sessionId: 'new', finalizedAt: '2026-06-01T00:00:00.000Z' }));
  assert.deepEqual((await sqlite.listSessions()).map((r) => r.sessionId), ['new', 'old']);
  assert.equal((await sqlite.listSessions({ limit: 1 })).length, 1);
});

test('deleteSession removes the row and its steps', async (t) => {
  freshDb(t);
  await sqlite.saveSession(record());
  assert.equal(await sqlite.isFinalized('s1'), true);
  await sqlite.deleteSession('s1');
  assert.equal(await sqlite.getSession('s1'), null);
  assert.equal(await sqlite.isFinalized('s1'), false);
  // Orphaned steps would come back attached to a future session reusing the id.
  const conn = sqlite.open();
  assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM session_steps').get().n, 0);
});

test('compareBackends reports agreement only when both stores really match', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-cmp-'));
  sqlite.close();
  sqlite.open(join(dir, 'cmp.db'));
  t.after(() => { sqlite.close(); rmSync(dir, { recursive: true, force: true }); });

  // The local backend writes into the sandboxed STATE_DIR the test preload provides.
  await local.saveSession(record({ sessionId: 'cmp-1' }));
  const imported = await importLocalToSqlite();
  assert.ok(imported.imported >= 1);
  assert.deepEqual(imported.failures, []);

  const clean = await compareBackends();
  assert.equal(clean.ok, true, 'identical stores must compare clean');
  assert.deepEqual(clean.mismatched, []);

  // Now break it in the way that matters: a record present in one store and not the other.
  await sqlite.deleteSession('cmp-1');
  const broken = await compareBackends();
  assert.equal(broken.ok, false, 'a missing record must NOT report ok');
  assert.ok(broken.missingInSqlite.includes('cmp-1'));

  await local.deleteSession('cmp-1');
});

test('compareBackends detects a field that differs, not just a missing record', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-cmp2-'));
  sqlite.close();
  sqlite.open(join(dir, 'cmp2.db'));
  t.after(async () => {
    sqlite.close(); rmSync(dir, { recursive: true, force: true });
    await local.deleteSession('cmp-2');
  });

  await local.saveSession(record({ sessionId: 'cmp-2', outcome: 'success' }));
  await importLocalToSqlite();
  assert.equal((await compareBackends()).ok, true);

  // Same id, different value — the subtle case a count-only check would pass.
  await sqlite.saveSession(record({ sessionId: 'cmp-2', outcome: 'failure' }));
  const result = await compareBackends();
  assert.equal(result.ok, false);
  assert.equal(result.localCount, result.sqliteCount, 'counts match — only the CONTENT differs');
  assert.ok(result.mismatched.some((m) => m.diffs.some((d) => d.field === 'outcome')));
});

test('accepts every record shape the local backend accepted', async (t) => {
  freshDb(t);
  // The regression that switching the default actually caused: `NOT NULL` on step_count/turn_count
  // made this backend STRICTER than the JSON store it replaces, so a record missing those fields
  // threw instead of saving. A store swap must accept everything its predecessor accepted — the
  // rescrub tests caught it, and this pins it.
  const minimal = { sessionId: 'bare', steps: [] };
  await sqlite.saveSession(minimal);
  const got = await sqlite.getSession('bare');
  assert.equal(got.sessionId, 'bare');

  // And absence stays absence — coercing to 0 / 'unknown' would fabricate data the record never
  // carried, the same mistake as the prNumber coercion.
  assert.equal('turnCount' in got, false);
  assert.equal('stepCount' in got, false);
  assert.equal('outcome' in got, false);
});
