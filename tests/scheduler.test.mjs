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

// ---- jobCluster: correction heals, extend, one revision in flight ------------------------------
import { jobCluster, jobLibraryLifecycle, PIPELINE, overlapComponents } from '../lib/scheduler.mjs';
import { createCandidate, listCandidates } from '../lib/candidates.mjs';
import { listProposals, openProposal, dismiss } from '../lib/library-proposals.mjs';

const wipeCandidates = () => { for (const c of listCandidates()) rmSync(`${process.env.METASKILLS_STATE_DIR}/candidates/${c.id}.json`, { force: true }); };
const wipeProposals = () => rmSync(`${process.env.METASKILLS_STATE_DIR}/library-proposals`, { recursive: true, force: true });
const quiet = () => { const lines = []; return { lines, log: (l) => lines.push(l) }; };
const corrCfg = (over = {}) => testConfig({
  corrections: { enabled: true, windowTurns: 1, minSessions: 2, minRate: 0.25, createCandidates: true, ...over },
});
const corrSession = (id) => ({
  sessionId: id, finalizedAt: new Date().toISOString(), repoName: 'r', outcome: 'success',
  steps: [{ tool_name: 'Skill', tool_input: { skill: 'deploy-helper' } }],
  turns: [
    { ask: 'deploy it', pasted: false, stepRuns: [[0, 0]], reply: null },
    { ask: 'no, use the staging DB', pasted: false, stepRuns: [], reply: null },
  ],
});
const SESSIONS = [corrSession('s1'), corrSession('s2')];

test('jobCluster: correction heal creates a heal candidate on the skill by default', async () => {
  wipeCandidates();
  const { log, lines } = quiet();
  const r = await jobCluster({ log, config: corrCfg(), sessions: SESSIONS, skillNames: ['deploy-helper'] });
  const c = listCandidates().filter((x) => x.clusterId === 'correction::deploy-helper');
  assert.equal(c.length, 1);
  assert.equal(c[0].skillName, 'deploy-helper');
  assert.equal(c[0].clusterKind, 'heal');
  assert.equal(r.correctionCreated, 1);
  // Re-running does not duplicate it.
  await jobCluster({ log, config: corrCfg(), sessions: SESSIONS, skillNames: ['deploy-helper'] });
  assert.equal(listCandidates().filter((x) => x.clusterId === 'correction::deploy-helper').length, 1);
  assert.ok(lines.some((l) => /correction heal/.test(l)));
  wipeCandidates();
});

test('jobCluster: createCandidates false is report-only, with logged counts', async () => {
  wipeCandidates();
  const { log, lines } = quiet();
  const r = await jobCluster({ log, config: corrCfg({ createCandidates: false }), sessions: SESSIONS, skillNames: ['deploy-helper'] });
  assert.equal(listCandidates().filter((x) => x.clusterId.startsWith('correction::')).length, 0);
  assert.equal(r.correctionHeals, 1);
  assert.equal(r.correctionCreated, 0);
  assert.ok(lines.some((l) => /report-only correction::deploy-helper/.test(l)));
});

test('jobCluster: an open revision on the skill defers the correction heal', async () => {
  wipeCandidates();
  const open = createCandidate({ skillName: 'deploy-helper', clusterId: 'canary::deploy-helper', clusterKind: 'heal' });
  const { log, lines } = quiet();
  const r = await jobCluster({ log, config: corrCfg(), sessions: SESSIONS, skillNames: ['deploy-helper'] });
  assert.equal(listCandidates().filter((x) => x.clusterId.startsWith('correction::')).length, 0);
  assert.equal(r.deferredOpenRevision, 1);
  assert.ok(lines.some((l) => /deferred: open revision exists for deploy-helper/.test(l)));
  assert.ok(open.id);
  wipeCandidates();
});

test('jobCluster: a redirect creates an extend candidate on the live skill, unless one is open', async () => {
  wipeCandidates();
  const authoring = await import('../lib/cluster.mjs');
  const cluster = { clusterId: 'shape::x', kind: 'authoring', sessionIds: ['s1'], occurrences: 3 };
  const gate = { pass: true, blocking: [], checks: [], reviseTarget: { skill: 'deploy-helper', overlap: 0.7 } };
  const cfg = testConfig({ clustering: { authoring: { minOccurrences: 1, windowDays: 30 }, heal: { minFailures: 99, windowDays: 30 } } });
  const orig = authoring.detectAuthoringCandidates;
  assert.equal(typeof orig, 'function');
  // Drive the extend path through a session set that clusters on its own is brittle, so stand in
  // for the detector's output via the gate seam only when the real detector finds the cluster.
  const { log } = quiet();
  const sessions = [1, 2, 3].map((i) => ({
    sessionId: `a${i}`, finalizedAt: new Date().toISOString(), repoName: 'r', outcome: 'success',
    steps: [{ tool_name: 'Bash', tool_input: { command: 'npm run build' } }, { tool_name: 'Edit', tool_input: { file_path: '/a.js' } }],
  }));
  const detected = await authoring.detectAuthoringCandidates(sessions, cfg);
  assert.ok(detected.length >= 1, 'fixture must cluster');
  const r = await jobCluster({ log, config: cfg, sessions, preAuthorFn: () => gate, skillNames: [] });
  const ext = listCandidates().filter((x) => x.clusterKind === 'extend');
  assert.equal(ext.length, 1);
  assert.equal(ext[0].skillName, 'deploy-helper');
  assert.equal(r.extended, 1);
  wipeCandidates();
});

// ---- library-lifecycle -------------------------------------------------------------------------

test('library-lifecycle is registered in PIPELINE, JOB_DESCRIPTIONS and JOB_HANDLERS, spends nothing', () => {
  assert.equal(PIPELINE['library-lifecycle'].spends, false);
  assert.ok(JOB_DESCRIPTIONS['library-lifecycle']);
  assert.equal(typeof JOB_HANDLERS['library-lifecycle'], 'function');
  assert.match(JOB_DESCRIPTIONS['library-lifecycle'].note, /never archives/i);
});

test('overlapComponents groups connected pairs', () => {
  assert.deepEqual(overlapComponents([{ a: 'a', b: 'b' }, { a: 'b', b: 'c' }, { a: 'x', b: 'y' }]), [['a', 'b', 'c'], ['x', 'y']]);
});

test('jobLibraryLifecycle opens archive + consolidate proposals, is idempotent, snoozes, withdraws, never archives', async () => {
  wipeProposals();
  const now = new Date('2026-12-11T00:00:00Z');
  const rec = (name, over = {}) => ({ name, present: true, status: 'draft', trigger_count: 0, last_triggered_at: null, ...over });
  const records = [
    rec('old-unused'),
    rec('fresh-unused'),
    rec('pinned-unused', { status: 'pinned' }),
    rec('busy', { trigger_count: 5, last_triggered_at: '2026-12-10T00:00:00Z' }),
  ];
  const skillText = (d) => `---\nname: x\ndescription: ${d}\n---\n${d}\n`;
  const bodies = {
    'old-unused': skillText('rotate quarterly signing keys for vault'),
    'fresh-unused': skillText('compile spreadsheets into charts'),
    'pinned-unused': skillText('draft legal memos for clients'),
    busy: skillText('open a pull request with changelog'),
  };
  const gitDates = (s) => (s === 'fresh-unused' ? { addedAt: '2026-12-05T00:00:00Z' } : { addedAt: '2026-01-01T00:00:00Z' });
  const { log } = quiet();
  const args = { log, config: { lifecycle: { staleDays: 30 }, consolidate: {} }, now, records, bodies, gitDates, mergedCandidates: [] };
  const r1 = await jobLibraryLifecycle(args);
  const archives = listProposals({ kind: 'archive' });
  assert.deepEqual(archives.map((p) => p.skill), ['old-unused']);
  assert.equal(r1.archiveOpened, 1);
  assert.equal(r1.stale, 1);
  assert.equal(r1.exempt, 1);
  assert.equal(archives[0].status, 'open');
  // Idempotent.
  assert.equal((await jobLibraryLifecycle(args)).archiveOpened, 0);
  // Dismissed + snoozed: not reopened.
  dismiss(archives[0].id, { now });
  assert.equal((await jobLibraryLifecycle(args)).archiveOpened, 0);
  // Revival withdraws an open proposal.
  wipeProposals();
  await jobLibraryLifecycle(args);
  const revived = records.map((x) => (x.name === 'old-unused' ? { ...x, trigger_count: 1, last_triggered_at: '2026-12-09T00:00:00Z' } : x));
  const r3 = await jobLibraryLifecycle({ ...args, records: revived });
  assert.equal(r3.withdrawn, 1);
  assert.equal(listProposals({ kind: 'archive' })[0].status, 'withdrawn');
  wipeProposals();
});

test('jobLibraryLifecycle opens a consolidate proposal for overlapping skills and never absorbs a pinned one', async () => {
  wipeProposals();
  const now = new Date('2026-12-11T00:00:00Z');
  const rec = (name, over = {}) => ({ name, present: true, status: 'draft', trigger_count: 1, last_triggered_at: '2026-12-10T00:00:00Z', ...over });
  const d = 'summarize weekly sales pipeline numbers into a report for leadership';
  const skillText = (x) => `---\nname: x\ndescription: ${x}\n---\n${x}\n`;
  const bodies = { 'sales-a': skillText(d), 'sales-b': skillText(d), other: skillText('rotate vault signing keys') };
  const records = [rec('sales-a', { status: 'pinned' }), rec('sales-b', { trigger_count: 9 }), rec('other')];
  const { log } = quiet();
  const r = await jobLibraryLifecycle({ log, config: { consolidate: { minOverlap: 0.45, maxGroup: 4 } }, now, records, bodies, gitDates: () => ({}), mergedCandidates: [] });
  const props = listProposals({ kind: 'consolidate' });
  assert.equal(r.consolidateOpened, 1);
  assert.equal(props[0].target, 'sales-a'); // pinned is the target even though sales-b fired more
  assert.deepEqual(props[0].absorbs, ['sales-b']);
  wipeProposals();
});
