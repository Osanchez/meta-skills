/**
 * budget-cap.test.mjs — budgets.totalMonthlyUsd is enforced, not just displayed. Stub client only;
 * nothing here can reach the network.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  assertWithinBudget, monthToDateSpendUsd, BudgetExceededError, costBasisOf, monthlyBudgets, BUDGETS,
} from '../lib/usage.mjs';
import { chatCompletion } from '../lib/anthropic-api.mjs';
import { startQueue, addEntries } from '../lib/eval-queue.mjs';
import { LLM_USAGE_LOG_PATH, SKILL_EVAL_LOG_PATH, EVAL_QUEUE_PATH } from '../lib/paths.mjs';

const NOW = '2026-12-11T12:00:00.000Z';
const dir = mkdtempSync(join(tmpdir(), 'budget-cap-'));

function logs({ usage = [], evals = [] }) {
  const usagePath = join(dir, 'llm-usage.jsonl');
  const evalLogPath = join(dir, 'skill-evals.jsonl');
  writeFileSync(usagePath, usage.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(evalLogPath, evals.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { usagePath, evalLogPath };
}
const cfg = (cap) => ({ budgets: cap === undefined ? {} : { totalMonthlyUsd: cap }, authoring: {} });

const apiRow = (usd, ts = '2026-12-02T00:00:00.000Z') => ({ ts, provider: 'api', model: 'claude-opus-5-5', costUsdComputed: usd });
const cliRow = (usd) => ({ ts: '2026-12-03T00:00:00.000Z', provider: 'claude-code', costUsdReported: usd });
const kiroRow = { ts: '2026-12-03T00:00:00.000Z', provider: 'kiro-cli', creditsUsed: 500 };
const trial = (usd) => ({ event: 'trial', evalId: 'e1', ts: '2026-12-04T00:00:00.000Z', usage: { costUsd: usd } });

test('costBasisOf counts costUsdComputed as computed dollars; BUDGETS has an anthropic row and a legacy api row reads into it', () => {
  assert.deepEqual(costBasisOf(apiRow(1.5), {}), { basis: 'computed', usd: 1.5 });
  assert.ok(BUDGETS.some((b) => b.harness === 'anthropic'));
  const rows = monthlyBudgets([apiRow(2), apiRow(1)], { budgets: { api: { monthlyUsd: 10 } } }, NOW);
  const api = rows.find((r) => r.harness === 'anthropic');
  assert.equal(api.spent, 3);
  assert.equal(api.percent, 30);
});

test('month-to-date sums api + CLI + Tier-3, this month only, and leaves Kiro credits out', () => {
  const paths = logs({
    usage: [apiRow(5), cliRow(3), kiroRow, apiRow(100, '2026-11-30T00:00:00.000Z')],
    evals: [trial(2), { ...trial(50), ts: '2026-11-01T00:00:00.000Z' }],
  });
  assert.equal(monthToDateSpendUsd(cfg(40), NOW, paths), 10);
});

test('under the cap passes', () => {
  const paths = logs({ usage: [apiRow(10)] });
  assert.doesNotThrow(() => assertWithinBudget(cfg(40), { now: NOW, paths }));
  assert.doesNotThrow(() => assertWithinBudget(cfg(40), { plannedUsd: 5, now: NOW, paths }));
});

test('at or over the cap throws a typed error naming spent, planned and cap', () => {
  const paths = logs({ usage: [apiRow(30)], evals: [trial(10)] });
  assert.throws(() => assertWithinBudget(cfg(40), { now: NOW, paths }), (e) => {
    assert.ok(e instanceof BudgetExceededError);
    assert.match(e.message, /\$40\.00 spent/);
    assert.match(e.message, /\$0\.00 planned/);
    assert.match(e.message, /\$40\.00 cap/);
    return true;
  });
  const under = logs({ usage: [apiRow(30)] });
  assert.throws(() => assertWithinBudget(cfg(40), { plannedUsd: 10, now: NOW, paths: under }), BudgetExceededError);
});

test('no cap configured (missing or 0) never refuses', () => {
  const paths = logs({ usage: [apiRow(9999)] });
  assert.doesNotThrow(() => assertWithinBudget(cfg(undefined), { now: NOW, paths }));
  assert.doesNotThrow(() => assertWithinBudget(cfg(0), { plannedUsd: 1000, now: NOW, paths }));
});

test('Kiro credits are not counted as dollars', () => {
  const paths = logs({ usage: [{ ...kiroRow, creditsUsed: 100000 }] });
  assert.equal(monthToDateSpendUsd(cfg(40), NOW, paths), 0);
  assert.doesNotThrow(() => assertWithinBudget(cfg(40), { now: NOW, paths }));
});

test('an api call over the cap is refused before any client is used', async () => {
  const { appendFileSync } = await import('node:fs');
  const month = new Date().toISOString();
  appendFileSync(LLM_USAGE_LOG_PATH, JSON.stringify({ ts: month, provider: 'api', model: 'm', costUsdComputed: 50 }) + '\n');
  let used = 0;
  const client = { beta: { messages: { stream() { used += 1; throw new Error('must not be called'); } } } };
  try {
    await assert.rejects(
      chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }, { config: { ...cfg(40) }, client }),
      BudgetExceededError,
    );
    assert.equal(used, 0);
  } finally {
    rmSync(LLM_USAGE_LOG_PATH, { force: true });
  }
});

test('a Tier-3 queue start is refused when planned spend would cross the cap', async () => {
  rmSync(EVAL_QUEUE_PATH, { force: true });
  addEntries({ skills: ['some-skill'], runs: 1 });
  let ran = 0;
  await assert.rejects(
    startQueue({ confirmed: true, plannedUsd: 41, config: cfg(40), runFn: async () => { ran += 1; return {}; } }),
    BudgetExceededError,
  );
  assert.equal(ran, 0);
  rmSync(EVAL_QUEUE_PATH, { force: true });
});
