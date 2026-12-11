/**
 * skill-eval-log.test.mjs — the audit trail must not flatter the runs it records.
 *
 * The three failures pinned here are all the same shape as the bug class this system exists to
 * catch: a silent no-op that renders as a confident, plausible number. An abandoned run reading as
 * complete, an agent-free plumbing run contributing cost, and a token figure that quietly drops
 * cache reads would each understate or overstate a measurement while looking perfectly fine.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendEvalRecord, readEvalSessions, parseClaudeUsage, makeEvalId, groupSessionsBySkill } from '../lib/skill-eval-log.mjs';

function logFile() {
  return join(mkdtempSync(join(tmpdir(), 'app-evallog-')), 'skill-evals.jsonl');
}

const usage = (total, cost) => ({ input: total - 100, output: 100, total, cacheRead: 0, cacheCreation: 0, costUsd: cost, turns: 5, isError: false });

test('parseClaudeUsage counts cache reads and creation as input — they are billed and they fill the window', () => {
  const u = parseClaudeUsage({
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300 },
    total_cost_usd: 0.42, num_turns: 7,
  });
  assert.equal(u.input, 6300);
  assert.equal(u.total, 6500);
  assert.equal(u.cacheRead, 5000);
  assert.equal(u.costUsd, 0.42);
  assert.equal(u.turns, 7);
});

test('parseClaudeUsage keeps a missing cost as null, not zero (F6)', () => {
  assert.equal(parseClaudeUsage({ usage: { input_tokens: 5 }, total_cost_usd: null }).costUsd, null);
  assert.equal(parseClaudeUsage({ usage: { input_tokens: 5 } }).costUsd, null);
  assert.equal(parseClaudeUsage({ usage: { input_tokens: 5 }, total_cost_usd: 0 }).costUsd, 0);
});

test('parseClaudeUsage returns null on junk rather than a zeroed row', () => {
  // A zero would deflate the recorded cost of an evaluation that really did run.
  assert.equal(parseClaudeUsage(null), null);
  assert.equal(parseClaudeUsage('not an object'), null);
});

test('a session with no end row is incomplete, and its progress shows how far it got', () => {
  const path = logFile();
  const evalId = makeEvalId('regression', 'report-view', '2026-08-21T10:00:00.000Z');
  appendEvalRecord({ event: 'session', evalId, ts: '2026-08-21T10:00:00.000Z', kind: 'regression', skill: 'report-view', plannedTrials: 6 }, path);
  for (const cond of ['noskill', 'skill']) {
    appendEvalRecord({ event: 'trial', evalId, ts: '2026-08-21T10:01:00.000Z', condition: cond, agentRan: true, usage: usage(1000, 0.10), durationMs: 30000, skillsInstalled: cond === 'skill' ? ['report-view'] : [], case: 'write-db-tests/api' }, path);
  }
  const [s] = readEvalSessions({ path });
  assert.equal(s.status, 'incomplete', 'a killed run must never read as success');
  assert.equal(s.completedTrials, 2);
  assert.equal(s.plannedTrials, 6);
  assert.equal(Number(s.progress.toFixed(2)), 0.33);
  assert.deepEqual(s.skillsInvolved, ['report-view']);
  assert.equal(s.tokens, 2000);
  assert.equal(Number(s.costUsd.toFixed(2)), 0.20);
  rmSync(path, { force: true });
});

test('an end row decides the status, and --skip-agent trials never contribute cost', () => {
  const path = logFile();
  const evalId = 'regression-write-spec-x';
  appendEvalRecord({ event: 'session', evalId, ts: '2026-08-21T11:00:00.000Z', kind: 'regression', skill: 'write-spec', plannedTrials: 2 }, path);
  appendEvalRecord({ event: 'trial', evalId, ts: '2026-08-21T11:01:00.000Z', condition: 'noskill', agentRan: false, usage: null, durationMs: null, case: 'bump-shared-lib/bumps' }, path);
  appendEvalRecord({ event: 'trial', evalId, ts: '2026-08-21T11:02:00.000Z', condition: 'skill', agentRan: false, usage: null, durationMs: null, case: 'bump-shared-lib/bumps' }, path);
  appendEvalRecord({ event: 'end', evalId, ts: '2026-08-21T11:03:00.000Z', status: 'success' }, path);

  const [s] = readEvalSessions({ path });
  assert.equal(s.status, 'success');
  assert.equal(s.completedTrials, 2);
  assert.equal(s.measuredTrials, 0, 'plumbing trials are logged but are not a measurement');
  assert.equal(s.tokens, 0);
  assert.equal(s.costUsd, 0);
  rmSync(path, { force: true });
});

test('a failed run records why, and sessions come back newest first and filterable by skill', () => {
  const path = logFile();
  appendEvalRecord({ event: 'session', evalId: 'a', ts: '2026-08-21T09:00:00.000Z', kind: 'lift', skill: 'report-view', plannedTrials: 2 }, path);
  appendEvalRecord({ event: 'end', evalId: 'a', ts: '2026-08-21T09:05:00.000Z', status: 'failed', error: 'repo not checked out: web-app' }, path);
  appendEvalRecord({ event: 'session', evalId: 'b', ts: '2026-08-21T12:00:00.000Z', kind: 'lift', skill: 'write-spec', plannedTrials: 2 }, path);

  const all = readEvalSessions({ path });
  assert.deepEqual(all.map((s) => s.evalId), ['b', 'a']);
  assert.equal(all[1].status, 'failed');
  assert.match(all[1].error, /web-app/);
  assert.deepEqual(readEvalSessions({ path, skill: 'report-view' }).map((s) => s.evalId), ['a']);
  rmSync(path, { force: true });
});

// ─── one report per skill ────────────────────────────────────────────────────

const session = (over) => ({
  evalId: over.evalId, kind: 'regression', skill: 'a', startedAt: '2026-01-01T00:00:00.000Z',
  status: 'success', plannedTrials: 2, completedTrials: 2, measuredTrials: 2,
  tokens: 100, costUsd: 1, ...over,
});

test('groupSessionsBySkill gives one row per skill, newest activity first', () => {
  const groups = groupSessionsBySkill([
    session({ evalId: 'a1', skill: 'alpha', startedAt: '2026-01-01T00:00:00.000Z' }),
    session({ evalId: 'b1', skill: 'beta', startedAt: '2026-03-01T00:00:00.000Z' }),
    session({ evalId: 'a2', skill: 'alpha', startedAt: '2026-02-01T00:00:00.000Z' }),
  ]);
  assert.deepEqual(groups.map((g) => g.skill), ['beta', 'alpha']);
  assert.equal(groups[1].runCount, 2);
  // Totals sum across runs — spend is additive and that is not a measurement claim.
  assert.equal(groups[1].tokens, 200);
  assert.equal(groups[1].costUsd, 2);
});

test('the latest half is a single run, never an average across runs', () => {
  // Two regression runs over DIFFERENT case sets at different sample sizes. Averaging them would
  // state a number describing neither experiment; the group must surface the newest one whole.
  const [g] = groupSessionsBySkill([
    session({ evalId: 'old', startedAt: '2026-01-01T00:00:00.000Z', completedTrials: 4, plannedTrials: 4, measuredTrials: 4 }),
    session({ evalId: 'new', startedAt: '2026-02-01T00:00:00.000Z', completedTrials: 2, plannedTrials: 2, measuredTrials: 2 }),
  ]);
  assert.equal(g.latest.regression.evalId, 'new');
  assert.equal(g.latest.regression.completedTrials, 2, 'the newest run whole, not blended with the older one');
  assert.equal(g.runs.length, 2, 'the older run stays visible rather than being folded away');
});

test('a run that invoked no agent is counted but never becomes the result', () => {
  // The exact shape of a live bug: a --skip-agent plumbing run once produced a confident "+0pp".
  const [g] = groupSessionsBySkill([
    session({ evalId: 'real', startedAt: '2026-01-01T00:00:00.000Z', measuredTrials: 2 }),
    session({ evalId: 'plumbing', startedAt: '2026-02-01T00:00:00.000Z', measuredTrials: 0, completedTrials: 4 }),
  ]);
  assert.equal(g.runCount, 2, 'it is recorded');
  assert.equal(g.measuredRuns, 1, 'and visibly not a measurement');
  assert.equal(g.latest.regression.evalId, 'real', 'the newer plumbing run must not be the headline');
});

test('a skill with only plumbing runs reports unmeasured, not a result', () => {
  const [g] = groupSessionsBySkill([session({ evalId: 'p', measuredTrials: 0 })]);
  assert.equal(g.latest.regression, null);
  assert.equal(g.latest.lift, null);
  assert.equal(g.measuredRuns, 0);
});

test('lift and regression are tracked separately within a skill', () => {
  const [g] = groupSessionsBySkill([
    session({ evalId: 'l', kind: 'lift', startedAt: '2026-01-01T00:00:00.000Z' }),
    session({ evalId: 'r', kind: 'regression', startedAt: '2026-02-01T00:00:00.000Z' }),
  ]);
  assert.equal(g.latest.lift.evalId, 'l');
  assert.equal(g.latest.regression.evalId, 'r');
  // Never let one stand in for the other: they are different experiments.
  assert.notEqual(g.latest.lift.evalId, g.latest.regression.evalId);
});

test('a session names its harness — from the session row, else a trial row, else unknown', () => {
  const path = logFile();
  const stamped = makeEvalId('lift', 'report-view', '2026-09-01T10:00:00.000Z');
  appendEvalRecord({ event: 'session', evalId: stamped, ts: '2026-09-01T10:00:00.000Z', kind: 'lift', skill: 'report-view', harness: 'kiro-cli', plannedTrials: 2 }, path);
  appendEvalRecord({ event: 'trial', evalId: stamped, ts: '2026-09-01T10:01:00.000Z', condition: 'skill', agentRan: true, usage: usage(1000, 0.1) }, path);
  const trialOnly = makeEvalId('lift', 'report-view', '2026-09-02T10:00:00.000Z');
  appendEvalRecord({ event: 'session', evalId: trialOnly, ts: '2026-09-02T10:00:00.000Z', kind: 'lift', skill: 'report-view', plannedTrials: 2 }, path);
  appendEvalRecord({ event: 'trial', evalId: trialOnly, ts: '2026-09-02T10:01:00.000Z', condition: 'skill', agentRan: true, harness: 'claude-code', usage: usage(1000, 0.1) }, path);
  const legacy = makeEvalId('lift', 'report-view', '2026-08-01T10:00:00.000Z');
  appendEvalRecord({ event: 'session', evalId: legacy, ts: '2026-08-01T10:00:00.000Z', kind: 'lift', skill: 'report-view', plannedTrials: 2 }, path);
  appendEvalRecord({ event: 'trial', evalId: legacy, ts: '2026-08-01T10:01:00.000Z', condition: 'skill', agentRan: true, usage: usage(1000, 0.1) }, path);

  const by = Object.fromEntries(readEvalSessions({ path }).map((s) => [s.evalId, s.harness]));
  assert.equal(by[stamped], 'kiro-cli');
  assert.equal(by[trialOnly], 'claude-code');
  assert.equal(by[legacy], null, 'an unstamped run is unknown, never defaulted to claude-code');
  rmSync(path, { force: true });
});

test('groupSessionsBySkill keeps a latest half PER HARNESS, so a later Claude run does not hide a Kiro one', () => {
  const path = logFile();
  const add = (iso, harness, kind = 'lift') => {
    const evalId = makeEvalId(kind, 'report-view', iso);
    appendEvalRecord({ event: 'session', evalId, ts: iso, kind, skill: 'report-view', harness, plannedTrials: 2 }, path);
    appendEvalRecord({ event: 'trial', evalId, ts: iso, condition: 'skill', agentRan: true, usage: usage(500, 0.05) }, path);
    appendEvalRecord({ event: 'end', evalId, ts: iso, status: 'success' }, path);
    return evalId;
  };
  const kiro = add('2026-08-22T10:00:00.000Z', 'kiro-cli');
  const claude = add('2026-09-01T10:00:00.000Z', 'claude-code');
  const kiroRegr = add('2026-08-23T10:00:00.000Z', 'kiro-cli', 'regression');

  const [g] = groupSessionsBySkill(readEvalSessions({ path }));
  assert.equal(g.latest.lift.evalId, claude, 'the overall latest is still the newest run');
  assert.deepEqual(g.harnesses, ['claude-code', 'kiro-cli']);
  assert.equal(g.latestByHarness['kiro-cli'].lift.evalId, kiro);
  assert.equal(g.latestByHarness['kiro-cli'].regression.evalId, kiroRegr);
  assert.equal(g.latestByHarness['claude-code'].lift.evalId, claude);
  assert.equal(g.latestByHarness['claude-code'].regression, null, 'absence stays absence per harness');
  rmSync(path, { force: true });
});
