/**
 * usage-basis.test.mjs — the spend meter must never blend a receipt with a prediction.
 *
 * The bug: summarizeUsage read ONLY the rates table, so claude-code's real reported cost (a
 * measured $2.82 across 7 calls) rendered as "unpriced" — spend that had actually happened,
 * displayed as unknown. Kiro's credits were in the same bucket, and "default" was reported as a
 * model when it is the config sentinel for "let the CLI choose".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeUsage, costBasisOf, providerOf } from '../lib/usage.mjs';

const RATES = { 'anthropic-claude-4-6-sonnet': { inputPer1M: 3, outputPer1M: 15 } };
const config = { authoring: { rates: RATES, monthlyTokenBudget: 0 } };

function logWith(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-usage-'));
  const p = join(dir, 'llm-usage.jsonl');
  writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return p;
}

test('a reported cost is MEASURED, never re-derived from a rates table', () => {
  const b = costBasisOf({ provider: 'claude-code', model: 'claude-opus-5', costUsdReported: 0.59 }, RATES);
  assert.equal(b.basis, 'measured');
  assert.equal(b.usd, 0.59);
});

test('credits are their own unit — never dollars, never zero', () => {
  const b = costBasisOf({ provider: 'kiro-cli', model: null, costUsdReported: null, creditsUsed: 0.1 }, RATES);
  assert.equal(b.basis, 'credits');
  assert.equal(b.usd, null, 'a credit spend has no dollar figure');
  assert.equal(b.credits, 0.1);
});

test('a model with no rate and nothing reported is unknown, not free', () => {
  const b = costBasisOf({ provider: 'claude-code', model: 'mystery', usage: { prompt_tokens: 10, completion_tokens: 5 } }, RATES);
  assert.equal(b.basis, 'unknown');
  assert.equal(b.usd, null);
});

test('a row that does not name its provider is unknown, never a guess', () => {
  assert.equal(providerOf({ model: 'claude-sonnet-4-6' }), 'unknown');
  assert.equal(providerOf({ provider: 'kiro-cli' }), 'kiro-cli');
});

test('the three regimes are reported separately and the harness filter scopes everything', () => {
  const path = logWith([
    { ts: '2026-08-20T00:00:00.000Z', provider: 'claude-code', model: 'claude-opus-5', costUsdReported: 1.5, usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } },
    { ts: '2026-08-20T01:00:00.000Z', provider: 'kiro-cli', model: null, costUsdReported: null, creditsUsed: 0.4, usage: null },
    { ts: '2026-08-20T02:00:00.000Z', model: 'anthropic-claude-4-6-sonnet', usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 } },
  ]);
  const all = summarizeUsage({ path, config, period: 'all', now: '2026-08-23T00:00:00.000Z' });
  assert.equal(all.measuredCostUsd, 1.5);
  assert.equal(all.estimatedOnlyCostUsd, 3, '1M input tokens at $3/1M');
  assert.equal(all.creditsUsed, 0.4);
  assert.equal(all.byProvider.length, 3);

  const onlyClaude = summarizeUsage({ path, config, period: 'all', provider: 'claude-code', now: '2026-08-23T00:00:00.000Z' });
  assert.equal(onlyClaude.calls, 1, 'the filter scopes the headline too');
  assert.equal(onlyClaude.estimatedOnlyCostUsd, null);
  assert.equal(onlyClaude.creditsUsed, null);
});

test('a null model reads as "not recorded", never "default" or "unknown"', () => {
  const path = logWith([
    { ts: '2026-08-20T00:00:00.000Z', provider: 'kiro-cli', model: null, creditsUsed: 0.1, usage: null },
  ]);
  const u = summarizeUsage({ path, config, period: 'all', now: '2026-08-23T00:00:00.000Z' });
  assert.equal(u.byModel[0].model, 'model not recorded');
});

test('two harnesses reporting the same model name stay separate rows', () => {
  // Keyed by model alone, claude-code's legacy "default" rows and kiro-cli's merged into one row
  // and the last basis written won — a MEASURED $2.79 rendered as "credits".
  const path = logWith([
    { ts: '2026-08-20T00:00:00.000Z', provider: 'claude-code', model: 'default', costUsdReported: 2.79, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    { ts: '2026-08-20T01:00:00.000Z', provider: 'kiro-cli', model: 'default', costUsdReported: null, creditsUsed: 0.28, usage: null },
  ]);
  const u = summarizeUsage({ path, config, period: 'all', now: '2026-08-23T00:00:00.000Z' });
  assert.equal(u.byModel.length, 2, 'one row per (harness, model)');
  const cc = u.byModel.find((m) => m.provider === 'claude-code');
  assert.equal(cc.basis, 'measured');
  assert.equal(cc.cost, 2.79);
  // The legacy "default" sentinel is not a model name and must not be shown as one.
  assert.equal(cc.model, 'model not recorded');
});

/* ── subscription-plan calls ───────────────────────────────────────────── */

const PLAN_NOW = '2026-08-23T00:00:00.000Z';
const RATED = 'anthropic-claude-4-6-sonnet';
const planRow = (o = {}) => ({
  ts: '2026-08-20T03:00:00.000Z', provider: 'claude-cli', model: RATED, costBasis: 'plan', listPriceUsd: 1.84,
  usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000 }, ...o,
});
const codexRow = (o = {}) => planRow({ provider: 'codex-cli', listPriceUsd: null, ...o });
const DOLLAR_KEYS = ['estimatedCostUsd', 'measuredCostUsd', 'computedCostUsd', 'estimatedOnlyCostUsd', 'windowCostUsd'];
const COUNT_KEYS = ['pricedCalls', 'measuredCalls', 'computedCalls', 'estimatedCalls', 'creditCalls', 'unknownCostCalls', 'unpricedCalls', 'windowUnpricedCalls'];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

test('a plan row is plan before any other rule, even when its model has a configured rate', () => {
  assert.deepEqual(costBasisOf(planRow(), RATES), { basis: 'plan', usd: null, listUsd: 1.84 });
  assert.deepEqual(costBasisOf(codexRow(), RATES), { basis: 'plan', usd: null, listUsd: null });
  assert.deepEqual(costBasisOf(planRow({ costUsdReported: 5, costUsdComputed: 6 }), RATES), { basis: 'plan', usd: null, listUsd: 1.84 });
  assert.equal(costBasisOf(planRow({ costBasis: undefined }), RATES).basis, 'plan', 'the provider id alone is enough');
});

test('a month of plan calls only: no dollars anywhere, nothing unknown, list price kept apart', () => {
  const u = summarizeUsage({ path: logWith([planRow(), codexRow()]), config, period: 'month', now: PLAN_NOW });
  assert.deepEqual(pick(u, DOLLAR_KEYS), Object.fromEntries(DOLLAR_KEYS.map((k) => [k, null])));
  assert.deepEqual(pick(u, COUNT_KEYS), Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])));
  assert.deepEqual(pick(u, ['calls', 'planCalls', 'planListUsd', 'planUnlistedCalls']), { calls: 2, planCalls: 2, planListUsd: 1.84, planUnlistedCalls: 1 });
  assert.equal(u.totalTokens, 2_200_000, 'the tokens were really used');

  const codex = summarizeUsage({ path: logWith([codexRow()]), config, period: 'month', now: PLAN_NOW });
  assert.equal(codex.planListUsd, null, 'no list price is null, not $0');
});

test('a mixed month: adding plan rows changes no dollar figure and no other count', () => {
  const billed = [
    { ts: '2026-08-20T00:00:00.000Z', provider: 'claude-code', model: RATED, costUsdReported: 1.5 },
    { ts: '2026-08-20T01:00:00.000Z', provider: 'anthropic', model: RATED, costUsdComputed: 2, costBasis: 'computed' },
    { ts: '2026-08-20T02:00:00.000Z', provider: 'anthropic', model: RATED, usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } },
    { ts: '2026-08-20T02:30:00.000Z', provider: 'gemini', model: 'mystery' },
  ];
  const run = (rows) => summarizeUsage({ path: logWith(rows), config, period: 'month', now: PLAN_NOW });
  const before = run(billed);
  const after = run([...billed, planRow(), planRow({ listPriceUsd: 0.16 }), codexRow()]);

  assert.equal(before.estimatedCostUsd, 6.5);
  assert.deepEqual(pick(after, [...DOLLAR_KEYS, ...COUNT_KEYS]), pick(before, [...DOLLAR_KEYS, ...COUNT_KEYS]));
  assert.deepEqual(after.budgets, before.budgets);
  assert.equal(before.planCalls, 0);
  assert.equal(before.planListUsd, null);
  assert.deepEqual(pick(after, ['planCalls', 'planListUsd', 'planUnlistedCalls']), { planCalls: 3, planListUsd: 2, planUnlistedCalls: 1 });

  // The same model name on the API and on the plan stays two rows, in both breakdowns.
  const plan = { planCalls: 2, planListUsd: 2, planUnlistedCalls: 0 };
  const m = after.byModel.find((x) => x.provider === 'claude-cli');
  assert.deepEqual(pick(m, ['basis', 'cost', 'inputCost', 'outputCost', 'pricedCalls', 'unpricedCalls', ...Object.keys(plan)]),
    { basis: 'plan', cost: null, inputCost: null, outputCost: null, pricedCalls: 0, unpricedCalls: 0, ...plan });
  const p = after.byProvider.find((x) => x.provider === 'claude-cli');
  assert.deepEqual(pick(p, ['usd', 'pricedCalls', 'unknownCalls', ...Object.keys(plan)]), { usd: null, pricedCalls: 0, unknownCalls: 0, ...plan });
  assert.equal(after.byProvider.find((x) => x.provider === 'codex-cli').planListUsd, null);
  assert.deepEqual(after.byProvider.find((x) => x.provider === 'anthropic'), before.byProvider.find((x) => x.provider === 'anthropic'));
});

test('plan runners can be filtered by, but have no dollar budget row', () => {
  const u = summarizeUsage({ path: logWith([planRow(), codexRow()]), config, period: 'month', provider: 'codex-cli', now: PLAN_NOW });
  assert.equal(u.planCalls, 1);
  for (const id of ['claude-cli', 'codex-cli']) {
    assert.ok(u.providerOptions.some((o) => o.id === id));
    assert.ok(!u.budgets.some((b) => b.harness === id));
  }
});
