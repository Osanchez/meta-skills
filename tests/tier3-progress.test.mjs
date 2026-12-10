/**
 * tier3-progress.test.mjs — the step stream a Tier-3 run reports, and the reducer that turns it
 * into the `progress` a run record carries.
 *
 * The failure this guards: a run said `running` and nothing else for the length of its first agent
 * call, and a human reported it as failed. Every assertion here is about the state being able to
 * say WHERE the run is — which trial, which step, since when — and about a run never saying MORE
 * than it knows (no plan → no invented rows; an agent that never launched → not a failed trial).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import {
  PROGRESS_PREFIX, emitProgress, parseProgressLine, applyProgress, emptyProgress, noteOutputLine,
  describeProgress, summarizeProgress, trialKey,
} from '../lib/tier3-progress.mjs';

const CASE = 'report-view/add-view-for-unviewed-model';
const plan = { stage: 'plan', kind: 'lift', harness: 'claude-code', conditions: ['noskill', 'skill'], runs: 3, cases: [CASE], plannedTrials: 6 };

test('emitProgress is silent unless the stream is asked for, and prints one parseable line when it is', () => {
  const chunks = [];
  const stream = new PassThrough();
  stream.on('data', (c) => chunks.push(String(c)));
  assert.equal(emitProgress({ stage: 'preflight' }, { stream, enabled: false }), false);
  assert.equal(chunks.length, 0, 'a terminal run prints nothing extra');

  assert.equal(emitProgress({ stage: 'preflight', detail: 'x' }, { stream, enabled: true }), true);
  const line = chunks.join('').trimEnd();
  assert.ok(line.startsWith(PROGRESS_PREFIX));
  const ev = parseProgressLine(line);
  assert.equal(ev.stage, 'preflight');
  assert.equal(ev.detail, 'x');
  assert.ok(ev.ts, 'stamped with a timestamp the reducer can use');
});

test('parseProgressLine treats ordinary lines and broken markers as ordinary lines', () => {
  assert.equal(parseProgressLine('  [noskill] run1: pass  requiredContent=7/8'), null);
  assert.equal(parseProgressLine(`${PROGRESS_PREFIX}{not json`), null);
  assert.equal(parseProgressLine(`${PROGRESS_PREFIX}{"noStage":true}`), null);
  assert.equal(parseProgressLine(null), null);
});

test('a plan expands into every trial up front, condition-major, all todo', () => {
  const s = applyProgress(emptyProgress(), plan);
  assert.equal(s.stage, 'plan');
  assert.equal(s.planned, 6);
  assert.equal(s.completed, 0);
  assert.deepEqual(s.trials.map((t) => `${t.condition}#${t.run}`),
    ['noskill#1', 'noskill#2', 'noskill#3', 'skill#1', 'skill#2', 'skill#3']);
  assert.ok(s.trials.every((t) => t.status === 'todo'));
});

test('trial steps mark the current trial active with the step and its start time; done closes it', () => {
  let s = applyProgress(emptyProgress(), plan);
  const at = { condition: 'noskill', run: 1, case: CASE };
  s = applyProgress(s, { stage: 'isolate', condition: 'noskill', skill: null, ts: '2026-09-08T21:23:40.000Z' });
  assert.equal(s.stage, 'isolate');
  assert.equal(s.current.condition, 'noskill');

  s = applyProgress(s, { stage: 'trial', step: 'worktree', ...at, ts: '2026-09-08T21:23:41.000Z' });
  s = applyProgress(s, { stage: 'trial', step: 'agent', ...at, ts: '2026-09-08T21:23:45.000Z' });
  assert.equal(s.stage, 'trial');
  assert.deepEqual({ ...s.current }, { condition: 'noskill', case: CASE, run: 1, step: 'agent', key: trialKey(at), stepStartedAt: '2026-09-08T21:23:45.000Z' });
  const t = s.trials.find((x) => x.key === trialKey(at));
  assert.equal(t.status, 'active');
  assert.equal(t.startedAt, '2026-09-08T21:23:41.000Z', 'the trial started when its first step did');
  assert.equal(t.stepStartedAt, '2026-09-08T21:23:45.000Z', 'the step clock restarts per step');
  assert.equal(s.completed, 0);

  s = applyProgress(s, { stage: 'trial', step: 'done', ...at, status: 'pass', agentOutcome: 'ran', requiredContent: '7/8', costUsd: 0.55, durationMs: 220000, ts: '2026-09-08T21:27:30.000Z' });
  const d = s.trials.find((x) => x.key === trialKey(at));
  assert.equal(d.status, 'pass');
  assert.equal(d.requiredContent, '7/8');
  assert.equal(d.costUsd, 0.55);
  assert.equal(d.endedAt, '2026-09-08T21:27:30.000Z');
  assert.equal(s.current, null, 'nothing is in flight between trials');
  assert.equal(s.completed, 1);
  assert.equal(s.planned, 6);
});

test('an agent that never launched is `not-started`, whatever the scorer said about the empty tree', () => {
  let s = applyProgress(emptyProgress(), plan);
  s = applyProgress(s, { stage: 'trial', step: 'done', condition: 'noskill', run: 1, case: CASE, status: 'fail', agentOutcome: 'not-started', failure: 'claude ENOENT' });
  const t = s.trials[0];
  assert.equal(t.status, 'not-started');
  assert.equal(t.failure, 'claude ENOENT');
  assert.equal(summarizeProgress(s).notStarted, 1);
  assert.equal(summarizeProgress(s).failed, 0, 'a non-start is no measurement, not a failed one');
});

test('a trial the plan did not announce is recorded, never dropped', () => {
  let s = applyProgress(emptyProgress(), { stage: 'preflight' });
  s = applyProgress(s, { stage: 'trial', step: 'agent', condition: 'skill', run: 2, case: CASE });
  assert.equal(s.trials.length, 1);
  assert.equal(s.planned, 1);
  assert.equal(s.current.run, 2);
});

test('a skipped case closes out its trials as skipped with the reason, so the run can still complete', () => {
  let s = applyProgress(emptyProgress(), { ...plan, kind: 'regression', cases: ['probes/a', 'probes/b'], runs: 1 });
  assert.equal(s.planned, 4);
  s = applyProgress(s, { stage: 'case-skipped', case: 'probes/b', reason: 'repo not checked out: go-services' });
  const b = s.trials.filter((t) => t.case === 'probes/b');
  assert.ok(b.every((t) => t.status === 'skipped' && /go-services/.test(t.failure)));
  assert.ok(s.trials.filter((t) => t.case === 'probes/a').every((t) => t.status === 'todo'));
  assert.equal(summarizeProgress(s).skipped, 2);
});

test('end records the outcome and clears the current step; the reducer never mutates its input', () => {
  const before = applyProgress(emptyProgress(), plan);
  const frozen = JSON.stringify(before);
  const after = applyProgress(before, { stage: 'end', status: 'failed', error: 'the agent never launched for 6 of 6 trial(s)' });
  assert.equal(JSON.stringify(before), frozen, 'input untouched');
  assert.equal(after.stage, 'end');
  assert.equal(after.status, 'failed');
  assert.match(after.error, /never launched/);
  assert.equal(after.current, null);
});

test('noteOutputLine keeps the latest non-empty ordinary line as the run\'s own words', () => {
  let s = noteOutputLine(emptyProgress(), '   ');
  assert.equal(s.lastLine, null);
  s = noteOutputLine(s, '  [noskill] run1: pass  requiredContent=7/8  290.9k tok  $0.55  222s');
  assert.equal(s.lastLine, '[noskill] run1: pass  requiredContent=7/8  290.9k tok  $0.55  222s');
});

test('describeProgress narrates every step except a finished trial, which the script narrates itself', () => {
  assert.match(describeProgress({ stage: 'preflight', detail: 'checking' }), /preflight: checking/);
  assert.match(describeProgress(plan), /6 trial\(s\) — 3 per condition × 1 case\(s\) × 2 condition\(s\) on claude-code/);
  assert.match(describeProgress({ stage: 'isolate', condition: 'skill', skill: 'report-view' }), /only "report-view" installed/);
  assert.match(describeProgress({ stage: 'isolate', condition: 'noskill', skill: null }), /no skills installed/);
  assert.match(describeProgress({ stage: 'trial', step: 'agent', condition: 'noskill', run: 2, case: CASE }), /\[noskill\] .*run2: agent running/);
  assert.equal(describeProgress({ stage: 'trial', step: 'done', condition: 'noskill', run: 2, case: CASE, status: 'pass' }), null);
  assert.match(describeProgress({ stage: 'end', status: 'failed', error: 'boom' }), /failed: boom/);
});

test('summarizeProgress tallies per condition and prices nothing it was not told', () => {
  let s = applyProgress(emptyProgress(), { ...plan, runs: 2 });
  const done = (condition, run, status, costUsd) => {
    s = applyProgress(s, { stage: 'trial', step: 'done', condition, run, case: CASE, status, agentOutcome: 'ran', costUsd, durationMs: 1000 });
  };
  done('noskill', 1, 'fail', null); done('noskill', 2, 'pass', null);
  done('skill', 1, 'pass', 0.5); done('skill', 2, 'pass', 0.25);
  const sum = summarizeProgress(s);
  assert.equal(sum.completed, 4);
  assert.deepEqual(sum.perCondition.noskill, { planned: 2, done: 2, passed: 1, failed: 1, notStarted: 0, skipped: 0 });
  assert.deepEqual(sum.perCondition.skill, { planned: 2, done: 2, passed: 2, failed: 0, notStarted: 0, skipped: 0 });
  assert.equal(sum.costUsd, 0.75, 'only the priced trials add up');
  assert.equal(summarizeProgress(applyProgress(emptyProgress(), plan)).costUsd, null, 'unpriced is null, never $0');
});
