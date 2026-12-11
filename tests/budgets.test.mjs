/**
 * budgets.test.mjs — one monthly budget per harness, each in the unit that harness bills in:
 * Claude Code in dollars (measured, or estimated from rates when a call reports none), Kiro in
 * credits (never converted).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { summarizeUsage } from '../lib/usage.mjs';

const NOW = '2026-10-20T12:00:00.000Z';

function log(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-budgets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'llm-usage.jsonl');
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return path;
}

const config = (budgets) => ({
  authoring: { rates: { 'est-model': { inputPer1M: 1, outputPer1M: 1 } }, monthlyTokenBudget: 0 },
  budgets,
});

test('each harness is tracked in its own unit against its own budget, this calendar month only', (t) => {
  const path = log(t, [
    { ts: '2026-10-02T10:00:00.000Z', provider: 'claude-code', model: 'claude-opus-5-5', costUsdReported: 6 },
    { ts: '2026-10-05T10:00:00.000Z', provider: 'claude-code', model: 'claude-opus-5-5', costUsdReported: 3 },
    { ts: '2026-09-30T23:00:00.000Z', provider: 'claude-code', model: 'claude-opus-5-5', costUsdReported: 100 }, // last month
    { ts: '2026-10-06T10:00:00.000Z', provider: 'kiro-cli', model: 'auto', creditsUsed: 12.5 },
    { ts: '2026-10-07T10:00:00.000Z', provider: 'kiro-cli', model: 'auto' }, // no cost reported
  ]);
  const cfg = config({ 'claude-code': { monthlyUsd: 10 }, 'kiro-cli': { monthlyCredits: 10 } });
  const byH = Object.fromEntries(summarizeUsage({ path, config: cfg, now: NOW }).budgets.map((b) => [b.harness, b]));

  assert.deepEqual([byH['claude-code'].unit, byH['claude-code'].spent, byH['claude-code'].percent, byH['claude-code'].over], ['usd', 9, 90, false]);
  assert.deepEqual([byH['kiro-cli'].unit, byH['kiro-cli'].spent, byH['kiro-cli'].over, byH['kiro-cli'].unknownCalls], ['credits', 12.5, true, 1]);
  assert.deepEqual(Object.keys(byH).sort(), ['anthropic', 'claude-code', 'gemini', 'kiro-cli', 'openrouter'], 'one budget per registry provider plus the two legacy rows');
  assert.deepEqual([byH.anthropic.unit, byH.anthropic.spent], ['usd', 0], 'anthropic is tracked in dollars, in its own unit');
  assert.deepEqual([byH['claude-code'].legacy, byH['kiro-cli'].legacy, byH.gemini.legacy], [true, true, false]);
});

test('a call with no reported cost is estimated from the rates, and no budget means no percentage', (t) => {
  const path = log(t, [
    { ts: '2026-10-08T10:00:00.000Z', provider: 'claude-code', model: 'est-model', usage: { prompt_tokens: 500000, completion_tokens: 500000, total_tokens: 1000000 } },
  ]);
  const cfg = config({ 'claude-code': { monthlyUsd: 0 }, 'kiro-cli': { monthlyCredits: 0 } });
  const cc = summarizeUsage({ path, config: cfg, now: NOW }).budgets.find((b) => b.harness === 'claude-code');
  assert.equal(cc.spent, 1, 'estimated from the configured rate');
  assert.equal(cc.limit, 0);
  assert.equal(cc.percent, null, 'no budget means no percentage, not 0%');
});

test('budgets ignore the period and harness filters of the usage card', (t) => {
  const path = log(t, [
    { ts: '2026-10-02T10:00:00.000Z', provider: 'claude-code', model: 'm', costUsdReported: 4 },
  ]);
  const cfg = config({ 'claude-code': { monthlyUsd: 8 } });
  const today = summarizeUsage({ path, config: cfg, now: NOW, period: 'day', provider: 'kiro-cli' });
  assert.equal(today.calls, 0, 'the card itself is filtered');
  assert.equal(today.budgets.find((b) => b.harness === 'claude-code').spent, 4, 'the budget is still the whole month');
});
