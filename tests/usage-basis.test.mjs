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
