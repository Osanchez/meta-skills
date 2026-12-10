import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { claimsCluster, runJob, tick, loadSchedules, updateSchedule, getRun, JOB_HANDLERS, JOB_DESCRIPTIONS } from '../lib/scheduler.mjs';
import { acquireLock } from '../lib/locks.mjs';
import { runPath, runLogPath, SCHEDULES_PATH } from '../lib/paths.mjs';

function testConfig(overrides = {}) {
  return {
    scheduler: {
      enabled: true,
      tickIntervalSeconds: 60,
      jobs: {
        'capture-ingest': { enabled: true, cron: '* * * * *' },
        cluster: { enabled: false, cron: '0 * * * *' },
        author: { enabled: false, cron: '0 */6 * * *' },
        gate: { enabled: false, cron: '*/10 * * * *' },
        'canary-monitor': { enabled: false, cron: '0 8 * * *' },
      },
    },
    clustering: { authoring: { minOccurrences: 3, windowDays: 30 }, heal: { minFailures: 2, windowDays: 30 } },
    authoring: { enabled: false },
    ...overrides,
  };
}

function cleanupRun(record) {
  if (!record?.runId) return;
  rmSync(runPath(record.runId), { force: true });
  rmSync(runLogPath(record.runId), { force: true });
}

test('runJob (canary-monitor) writes a run record and a log, and updates the schedule', async (t) => {
  // testConfig() has no `delivery`/`canary` keys at all — canary.mjs must tolerate that (it does,
  // via optional chaining / defaults) rather than throwing on an incomplete config shape.
  const record = await runJob('canary-monitor', { config: testConfig() });
  t.after(() => cleanupRun(record));

  assert.equal(record.status, 'success');
  assert.equal(record.job, 'canary-monitor');
  assert.ok(record.result.pr, 'reports a PR-reconciliation summary');
  assert.ok(record.result.canary, 'reports a merged-skill scoring summary');
  assert.equal(typeof record.result.pr.checked, 'number');
  assert.equal(typeof record.result.canary.checked, 'number');

  const persisted = getRun(record.runId);
  assert.equal(persisted.status, 'success');

  const schedules = loadSchedules(testConfig());
  assert.equal(schedules['canary-monitor'].lastStatus, 'success');
  assert.equal(schedules['canary-monitor'].lastRunAt, record.endedAt);
});

test('runJob refuses to double-run the SAME job while its lock is held, without touching the run/log at all', async () => {
  const lock = acquireLock('canary-monitor');
  try {
    const result = await runJob('canary-monitor', { config: testConfig() });
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'locked');
  } finally {
    lock.release();
  }
});

test('runJob("capture-ingest") really invokes idleSweep and writes a real log file', async (t) => {
  const record = await runJob('capture-ingest', { config: testConfig() });
  t.after(() => cleanupRun(record));

  assert.equal(record.status, 'success');
  assert.ok('processed' in record.result);
  const logText = readFileSync(runLogPath(record.runId), 'utf8');
  assert.match(logText, /starting "capture-ingest"/);
  assert.match(logText, /idle sweep: \d+ session\(s\) processed/);
});

test('runJob rejects an unknown job name', async () => {
  await assert.rejects(() => runJob('not-a-real-job', { config: testConfig() }));
});

test('tick() fires a due job and skips a not-due / disabled one', async (t) => {
  const config = testConfig();

  // loadSchedules() prefers the PERSISTED schedules.json over the config defaults. The state dir is
  // now sandboxed per test file, so this is about exercising the SEEDING path specifically: remove
  // the file and loadSchedules() must fall back to `config`. (Before the sandbox existed this test
  // read the developer's own Schedules toggles and failed whenever they enabled `cluster`.)
  const backup = existsSync(SCHEDULES_PATH) ? readFileSync(SCHEDULES_PATH, 'utf8') : null;
  t.after(() => {
    if (backup === null) rmSync(SCHEDULES_PATH, { force: true });
    else writeFileSync(SCHEDULES_PATH, backup);
  });
  rmSync(SCHEDULES_PATH, { force: true });

  const before = loadSchedules(config);
  assert.equal(before.cluster.enabled, false);

  tick({ config });
  // Poll rather than sleep a fixed 150ms. runJob is fire-and-forget, so the old fixed wait was a
  // race that only lost under full-suite parallel load — it passed in isolation every time, which
  // is the worst shape of flake: it looks like an unrelated change broke it.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !loadSchedules(config)['capture-ingest'].lastRunAt) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const after = loadSchedules(config);
  assert.ok(after['capture-ingest'].lastRunAt, 'the always-due, enabled job must have run');
  assert.equal(after.cluster.lastRunAt, null, 'a disabled job must never run from tick()');
});

test('loadSchedules merges in jobs added after schedules.json was first written', () => {
  // The upgrade path: an install whose stored file predates a new job. If stored won outright the
  // job would be invisible in the UI and updateSchedule would throw the moment runJob recorded its
  // outcome — a job that runs and then dies on bookkeeping.
  const had = existsSync(SCHEDULES_PATH) ? readFileSync(SCHEDULES_PATH, 'utf8') : null;
  writeFileSync(SCHEDULES_PATH, JSON.stringify({ gate: { enabled: true, cron: '*/10 * * * *', lastRunAt: null, lastStatus: null } }));
  try {
    const merged = loadSchedules(testConfig());
    assert.equal(merged.gate.enabled, true, 'stored value still wins for a job it knows');
    assert.ok(merged['canary-monitor'], 'a job only in config is seeded from config');
    assert.equal(merged['canary-monitor'].enabled, false);
    assert.doesNotThrow(() => updateSchedule('canary-monitor', { enabled: false }));
  } finally {
    if (had === null) rmSync(SCHEDULES_PATH, { force: true }); else writeFileSync(SCHEDULES_PATH, had);
  }
});

test('updateSchedule rejects an unknown job and persists a known one', () => {
  assert.throws(() => updateSchedule('not-a-real-job', { enabled: true }));
  const updated = updateSchedule('canary-monitor', { enabled: false });
  assert.equal(updated.enabled, false);
  assert.equal(loadSchedules()['canary-monitor'].enabled, false);
});

test('every job has a description, and every description has a job', () => {
  // Kept in lockstep so a new job cannot ship as an unexplained toggle, and a removed job cannot
  // leave a description behind describing something that no longer runs.
  assert.deepEqual(Object.keys(JOB_DESCRIPTIONS).sort(), Object.keys(JOB_HANDLERS).sort());
  for (const [name, d] of Object.entries(JOB_DESCRIPTIONS)) {
    assert.ok(d.does && d.does.length > 40, `${name} says what it does`);
    assert.ok(d.note, `${name} carries the caveat a reader needs before enabling it`);
  }
  // Rollback stays a human decision, same as promotion — the description must say the job flags
  // rather than reverts, so an enabled toggle never reads as more automation than it is.
  assert.match(JOB_DESCRIPTIONS['canary-monitor'].note, /never reverts/i);
  // And the job that spends money must say that before you enable it.
  assert.match(JOB_DESCRIPTIONS.author.note, /spends money|real model calls/i);
});

test('a FAILED candidate does not claim its cluster — the unattended path may draft it again', () => {
  assert.equal(claimsCluster({ status: 'failed' }), false);
  for (const status of ['clustered', 'authoring', 'gated', 'awaiting_review', 'approved', 'merged', 'superseded']) {
    assert.equal(claimsCluster({ status }), true, `${status} still claims its cluster`);
  }
});
