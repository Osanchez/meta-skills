import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTier3, newTier3RunId, tier3JobName } from '../lib/tier3-runner.mjs';
import { acquireLock } from '../lib/locks.mjs';
import { runPath, runLogPath } from '../lib/paths.mjs';
import { readJson, readText } from '../lib/store.mjs';
import { randomHex } from './corpus.mjs';

/**
 * A stub in place of bench/run-skill-test.mjs / run-skill-regression.mjs: prints a couple of lines
 * (so log capture is exercised) and exits with the code baked into its own source. What is under
 * test here is the ORCHESTRATION around the real CLI script — locking, run-record persistence,
 * line-buffered log capture, exit-code -> status mapping — not bench's agent-running logic, which
 * has its own tests and is expensive to actually invoke.
 */
function writeStub(dir, { exitCode = 0, lines = ['line one', 'line two'] } = {}) {
  const path = join(dir, 'stub.mjs');
  const body = `${lines.map((l) => `console.log(${JSON.stringify(l)});`).join('\n')}\nprocess.exit(${exitCode});\n`;
  writeFileSync(path, body);
  return path;
}

test('runTier3 runs the script, captures its output, and records success', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tier3-stub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = writeStub(dir, { lines: ['hello from stub', 'second line'] });
  const skill = `ms-test-skill-${randomHex(4)}`;

  const record = await runTier3({ kind: 'lift', skill, runs: 1, scriptPath });

  assert.equal(record.status, 'success');
  assert.equal(record.job, tier3JobName('lift'));
  assert.equal(record.skill, skill);
  assert.ok(record.runId);

  const persisted = readJson(runPath(record.runId));
  assert.equal(persisted.status, 'success');

  const log = readText(runLogPath(record.runId));
  assert.match(log, /hello from stub/);
  assert.match(log, /second line/);
  assert.match(log, /starting Tier-3 lift/);
});

test('runTier3 maps a nonzero exit code to a failed record with the exit code named', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tier3-stub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = writeStub(dir, { exitCode: 1, lines: ['about to fail'] });
  const skill = `ms-test-skill-${randomHex(4)}`;

  const record = await runTier3({ kind: 'regression', skill, runs: 1, scriptPath });

  assert.equal(record.status, 'failed');
  assert.match(record.error, /exit code 1/);
});

test('runTier3 passes through the runId supplied by the caller (needed before completion, for SSE)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tier3-stub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = writeStub(dir, { lines: [] });
  const skill = `ms-test-skill-${randomHex(4)}`;
  const runId = newTier3RunId('lift', skill);

  const record = await runTier3({ kind: 'lift', skill, runs: 1, scriptPath, runId });
  assert.equal(record.runId, runId);
});

test('runTier3 refuses to overlap a run already locked for the same kind+skill', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tier3-stub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = writeStub(dir);
  const skill = `ms-test-skill-${randomHex(4)}`;

  const lock = acquireLock(`${tier3JobName('lift')}-${skill}`);
  t.after(() => { try { lock.release(); } catch { /* already released */ } });

  const record = await runTier3({ kind: 'lift', skill, runs: 1, scriptPath });
  assert.equal(record.skipped, true);
  assert.equal(record.reason, 'locked');
});

test('runTier3 streams log lines to onLog as they arrive, not just at the end', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tier3-stub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = writeStub(dir, { lines: ['first', 'last'] });
  const skill = `ms-test-skill-${randomHex(4)}`;
  const seen = [];

  await runTier3({ kind: 'lift', skill, runs: 1, scriptPath, onLog: (id, line) => seen.push(line) });

  assert.ok(seen.some((l) => l.includes('first')));
  assert.ok(seen.some((l) => l.includes('last')));
});

/**
 * A stub that speaks the step stream (lib/tier3-progress.mjs) the way the real bench scripts do,
 * so what is asserted is the runner's half: markers become `progress` on the run record as they
 * arrive, are narrated into the log rather than dumped raw, and reach `onProgress`.
 */
function writeProgressStub(dir) {
  const path = join(dir, 'stub-progress.mjs');
  const body = `
const on = process.env.BENCH_PROGRESS_STREAM === '1';
const say = (ev) => on && console.log('::progress ' + JSON.stringify({ ts: new Date().toISOString(), ...ev }));
say({ stage: 'preflight', detail: 'checking' });
console.log('skill=x test=t repos=[web-app] runs=1');
say({ stage: 'plan', kind: 'lift', harness: 'claude-code', conditions: ['noskill', 'skill'], runs: 1, cases: ['x/t'], plannedTrials: 2 });
say({ stage: 'isolate', condition: 'noskill', skill: null });
say({ stage: 'trial', step: 'agent', condition: 'noskill', run: 1, case: 'x/t' });
console.log('  [noskill] run1: pass  requiredContent=1/1');
say({ stage: 'trial', step: 'done', condition: 'noskill', run: 1, case: 'x/t', status: 'pass', agentOutcome: 'ran', requiredContent: '1/1', costUsd: 0.1 });
say({ stage: 'trial', step: 'agent', condition: 'skill', run: 1, case: 'x/t' });
say({ stage: 'trial', step: 'done', condition: 'skill', run: 1, case: 'x/t', status: 'pass', agentOutcome: 'ran', requiredContent: '1/1', costUsd: 0.2 });
say({ stage: 'end', status: 'success' });
process.exit(0);
`;
  writeFileSync(path, body);
  return path;
}

test('runTier3 folds the child\'s step stream into progress on the run record, live and at the end', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tier3-stub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = writeProgressStub(dir);
  const skill = `ms-test-skill-${randomHex(4)}`;
  const snapshots = [];
  let sawLiveRecord = null;

  const record = await runTier3({
    kind: 'lift', skill, runs: 1, scriptPath,
    onProgress: (id, p) => {
      snapshots.push(structuredClone(p));
      // The record on DISK is what /api/runs/:id serves mid-run: it must carry the same progress
      // at the moment the callback fires, not only once the child has exited.
      if (p.stage === 'trial' && p.current?.condition === 'skill' && !sawLiveRecord) sawLiveRecord = readJson(runPath(id));
    },
  });

  assert.equal(record.status, 'success');
  assert.equal(record.progress.stage, 'end');
  assert.equal(record.progress.status, 'success');
  assert.equal(record.progress.completed, 2);
  assert.equal(record.progress.planned, 2);
  assert.deepEqual(record.progress.trials.map((x) => x.status), ['pass', 'pass']);
  assert.equal(record.progress.lastLine, '[noskill] run1: pass  requiredContent=1/1');

  assert.ok(sawLiveRecord, 'a mid-run snapshot was taken');
  assert.equal(sawLiveRecord.status, 'running');
  assert.equal(sawLiveRecord.progress.current.condition, 'skill');
  assert.equal(sawLiveRecord.progress.current.step, 'agent');
  assert.equal(sawLiveRecord.progress.completed, 1);

  assert.ok(snapshots.some((p) => p.stage === 'preflight'), 'the first marker reached onProgress');
  assert.ok(snapshots.some((p) => p.stage === 'trial' && p.current?.condition === 'noskill'));

  const persisted = readJson(runPath(record.runId));
  assert.equal(persisted.status, 'success');
  assert.equal(persisted.progress.stage, 'end', 'the final record keeps the last step state');

  const log = readText(runLogPath(record.runId));
  assert.doesNotMatch(log, /::progress/, 'raw markers never reach the log');
  assert.match(log, /→ preflight: checking/);
  assert.match(log, /→ plan: 2 trial\(s\)/);
  assert.match(log, /→ \[noskill\] isolating: no skills installed/);
  assert.match(log, /→ \[skill\] x\/t run1: agent running/);
  assert.match(log, /→ success/);
  assert.match(log, /\[noskill\] run1: pass/, 'the script\'s own lines are still logged');
});

test('runTier3 records the stub\'s kind on the record and starts the record with empty progress', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tier3-stub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = writeStub(dir, { lines: ['plain line only'] });
  const skill = `ms-test-skill-${randomHex(4)}`;
  const record = await runTier3({ kind: 'regression', skill, runs: 1, scriptPath });
  assert.equal(record.kind, 'regression');
  assert.equal(record.progress.stage, 'starting', 'a script that says nothing leaves the stage at starting');
  assert.equal(record.progress.lastLine, 'plain line only');
  assert.deepEqual(record.progress.trials, []);
});

test('tier3ChildEnv takes BENCH_MODEL from evaluation.agentModel when unset, and an explicit one wins', async () => {
  const { tier3ChildEnv } = await import('../lib/tier3-runner.mjs');
  const cfg = { evaluation: { agentModel: 'claude-sonnet-5-5' } };
  assert.equal(tier3ChildEnv(cfg, {}).BENCH_MODEL, 'claude-sonnet-5-5');
  assert.equal(tier3ChildEnv(cfg, { BENCH_MODEL: 'explicit-model' }).BENCH_MODEL, 'explicit-model');
  assert.equal(tier3ChildEnv({ evaluation: {} }, {}).BENCH_MODEL, undefined, 'no config value, no variable');
  assert.equal(tier3ChildEnv(cfg, {}).BENCH_PROGRESS_STREAM, '1');
});
