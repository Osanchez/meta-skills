/**
 * run-progress-model.test.mjs — the step tree the Skills tab draws for a Tier-3 run in flight.
 *
 * Node-side test of a browser module: the pure half of RunProgress.jsx lives in a plain .js file
 * (same split evalTerms.js has) so the SHAPE of the panel can be asserted without a DOM. What
 * matters here is that the tree says where the run is and never claims more than the record does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyProgress, emptyProgress } from '../lib/tier3-progress.mjs';
import { buildSteps, currentStepLabel, tallyTrials, fmtElapsed } from '../web/app/src/runProgressModel.js';

const CASE = 'report-view/add-view-for-unviewed-model';
const plan = { stage: 'plan', kind: 'lift', harness: 'claude-code', conditions: ['noskill', 'skill'], runs: 3, cases: [CASE], plannedTrials: 6 };
const T0 = Date.parse('2026-09-08T21:23:36.000Z');

test('with no record yet, the tree still has its full shape and says it is starting', () => {
  const steps = buildSteps(null, { skill: 'report-view' });
  assert.deepEqual(steps.map((s) => s.id), ['preflight', 'plan', 'cond:noskill', 'cond:skill', 'finish']);
  assert.equal(steps[0].state, 'active');
  assert.ok(steps.slice(1).every((s) => s.state === 'todo'));
  assert.equal(currentStepLabel(null), 'starting');
});

test('mid-trial: the running trial is active with its step and clock; earlier trials done; later todo', () => {
  let p = applyProgress(emptyProgress(), plan);
  p = applyProgress(p, { stage: 'isolate', condition: 'noskill', skill: null });
  p = applyProgress(p, { stage: 'trial', step: 'done', condition: 'noskill', run: 1, case: CASE, status: 'pass', agentOutcome: 'ran', requiredContent: '7/8', costUsd: 0.55, durationMs: 220000 });
  p = applyProgress(p, { stage: 'trial', step: 'worktree', condition: 'noskill', run: 2, case: CASE, ts: '2026-09-08T21:28:00.000Z' });
  p = applyProgress(p, { stage: 'trial', step: 'agent', condition: 'noskill', run: 2, case: CASE, ts: '2026-09-08T21:28:04.000Z' });
  const run = { status: 'running', progress: p };

  const steps = buildSteps(run, { skill: 'report-view' });
  const [pre, pl, noskill, skill, fin] = steps;
  assert.equal(pre.state, 'done');
  assert.equal(pl.state, 'done');
  assert.match(pl.detail, /3 run\(s\) per condition × 1 case\(s\) × 2 conditions = 6 trial\(s\) on claude-code/);
  assert.equal(noskill.state, 'active');
  assert.equal(noskill.label, 'Without the skill');
  assert.deepEqual(noskill.children.map((c) => c.state), ['done', 'active', 'todo']);
  assert.match(noskill.children[0].detail, /^pass · content 7\/8 · \$0\.55 · 3m 40s$/);
  assert.equal(noskill.children[1].detail, 'agent running');
  assert.equal(noskill.children[1].stepStartedAt, '2026-09-08T21:28:04.000Z');
  assert.equal(skill.state, 'todo');
  assert.equal(skill.label, 'With the skill');
  assert.match(skill.detail, /only "report-view" installed/);
  assert.equal(fin.state, 'todo');

  const now = Date.parse('2026-09-08T21:30:18.000Z');
  assert.equal(currentStepLabel(run, now), '[noskill] run 2 of 3 · agent running for 2m 14s');
});

test('the gap between the child exiting and the queue reading cost back is a step, not a finish', () => {
  let p = applyProgress(emptyProgress(), { ...plan, runs: 1 });
  for (const c of ['noskill', 'skill']) {
    p = applyProgress(p, { stage: 'trial', step: 'done', condition: c, run: 1, case: CASE, status: 'pass', agentOutcome: 'ran' });
  }
  p = applyProgress(p, { stage: 'end', status: 'success' });
  const exited = { status: 'success', progress: p };
  const live = buildSteps(exited, { skill: 'x', entryRunning: true });
  assert.equal(live.at(-1).state, 'active');
  assert.match(live.at(-1).detail, /reading its cost back/);
  assert.equal(currentStepLabel(exited), 'reading the cost back');

  const settled = buildSteps(exited, { skill: 'x', entryRunning: false });
  assert.equal(settled.at(-1).state, 'done');
});

test('a failed run marks the step it died on, and a never-launched trial reads as never launched', () => {
  let p = applyProgress(emptyProgress(), { ...plan, runs: 1 });
  p = applyProgress(p, { stage: 'trial', step: 'done', condition: 'noskill', run: 1, case: CASE, status: 'fail', agentOutcome: 'not-started', failure: 'could not start the agent: "claude" was not found on PATH.' });
  p = applyProgress(p, { stage: 'trial', step: 'done', condition: 'skill', run: 1, case: CASE, status: 'fail', agentOutcome: 'not-started', failure: 'could not start the agent: "claude" was not found on PATH.' });
  p = applyProgress(p, { stage: 'end', status: 'failed', error: 'the agent never launched for 2 of 2 trial(s)' });
  const steps = buildSteps({ status: 'failed', error: 'exit code 1', progress: p }, { skill: 'x', entryRunning: false });
  assert.equal(steps[2].state, 'failed');
  assert.equal(steps[2].children[0].state, 'failed');
  assert.match(steps[2].children[0].detail, /agent never launched — could not start the agent/);
  assert.equal(steps.at(-1).state, 'failed');
  assert.equal(tallyTrials(p.trials).perCondition.noskill.notStarted, 1);
});

test('a record from before step recording draws no invented rows', () => {
  const steps = buildSteps({ status: 'success' }, { skill: 'x', entryRunning: false });
  assert.equal(steps[1].state, 'warn', 'no plan announced is said, not hidden');
  assert.deepEqual(steps[2].children, []);
  assert.equal(tallyTrials().planned, 0);
  assert.equal(tallyTrials().costUsd, null);
});

test('fmtElapsed', () => {
  assert.equal(fmtElapsed(45_000), '45s');
  assert.equal(fmtElapsed(134_000), '2m 14s');
  assert.equal(fmtElapsed(3_780_000), '1h 03m');
  assert.equal(fmtElapsed(-1), '—');
  assert.equal(fmtElapsed(null), '—');
});
