/**
 * usage.test.mjs — the local spend meter.
 *
 * The gateway returns token counts but no cost and no quota headers, so spend is derived from
 * tokens x a configured rate. The rule these tests exist to hold: an UNPRICED model reports null,
 * never 0. Showing 0 would understate the bill while looking authoritative.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { summarizeUsage, periodStart, PERIODS } from '../lib/usage.mjs';

/** Write an llm-usage.jsonl into a throwaway dir and return its path. */
function writeUsageLog(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-test-'));
  const path = join(dir, 'llm-usage.jsonl');
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return path;
}

test('per-model breakdown carries cost split, applied rate, and unpriced honesty', () => {
  const rows = [
    { ts: '2026-08-19T10:00:00.000Z', model: 'anthropic-claude-4-6-sonnet', usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } },
    { ts: '2026-08-19T11:00:00.000Z', model: 'Azure-o4-mini', usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } },
    { ts: '2026-08-19T12:00:00.000Z', model: 'brand-new-model', usage: { prompt_tokens: 500_000, completion_tokens: 500_000 } },
  ];
  const path = writeUsageLog(rows);
  const config = { authoring: { rates: {
    'anthropic-claude-4-6-sonnet': { inputPer1M: 3, outputPer1M: 15 },
    'Azure-o4-mini': { inputPer1M: 1.1, outputPer1M: 4.4 },
  } } };
  const u = summarizeUsage({ path, config, now: '2026-08-19T23:00:00.000Z', windowDays: 30 });

  const sonnet = u.byModel.find((m) => m.model === 'anthropic-claude-4-6-sonnet');
  assert.equal(sonnet.inputCost, 3);          // 1M x $3
  assert.equal(sonnet.outputCost, 15);        // 1M x $15
  assert.equal(sonnet.cost, 18);
  assert.equal(sonnet.inputPer1M, 3);
  assert.equal(sonnet.outputPer1M, 15);

  // Sorted by COST, not tokens: every model here has identical or more tokens than sonnet's
  // neighbour, so token order would rank them differently.
  assert.equal(u.byModel[0].model, 'anthropic-claude-4-6-sonnet');

  // An unpriced model reports null, never 0 — unknown spend must not read as free spend.
  const unpriced = u.byModel.find((m) => m.model === 'brand-new-model');
  assert.equal(unpriced.cost, null);
  assert.equal(unpriced.inputCost, null);
  assert.equal(unpriced.unpricedCalls, 1);
  assert.ok(unpriced.total > 0, 'its tokens are still counted');

  // Window total excludes the unpriced model but says how many were left out.
  assert.equal(u.windowCostUsd, 18 + 5.5);
  assert.equal(u.windowUnpricedCalls, 1);
});

test('windowCostUsd is null when nothing in the window has a rate', () => {
  const path = writeUsageLog([
    { ts: '2026-08-19T10:00:00.000Z', model: 'unknown-model', usage: { prompt_tokens: 100, completion_tokens: 100 } },
  ]);
  const u = summarizeUsage({ path, config: { authoring: { rates: {} } }, now: '2026-08-19T23:00:00.000Z' });
  assert.equal(u.windowCostUsd, null, 'no priced call means unknown, not $0.00');
  assert.equal(u.windowUnpricedCalls, 1);
});

// ─── reporting periods ───────────────────────────────────────────────────────

const NOW = '2026-08-19T23:00:00.000Z';

test('periodStart aligns to the calendar for day, month and year', () => {
  assert.equal(periodStart('day', NOW), '2026-08-19T00:00:00.000Z');
  assert.equal(periodStart('month', NOW), '2026-08-01T00:00:00.000Z');
  assert.equal(periodStart('year', NOW), '2026-01-01T00:00:00.000Z');
  assert.equal(periodStart('all', NOW), null, 'all time has no lower bound');
  // Week is rolling, and PERIODS says so. A 7-day window labelled "this week" would misstate what
  // the number covers on any day that is not a Monday.
  assert.equal(periodStart('week', NOW), '2026-08-12T23:00:00.000Z');
  assert.equal(PERIODS.week.calendar, false);
  assert.equal(PERIODS.month.calendar, true);
});

test('each period includes only the calls inside it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-usage-period-'));
  const path = join(dir, 'llm-usage.jsonl');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = (ts) => JSON.stringify({ ts, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  writeFileSync(path, [
    call('2026-08-19T22:00:00.000Z'), // today
    call('2026-08-15T10:00:00.000Z'), // this week + month
    call('2026-08-02T10:00:00.000Z'), // this month only
    call('2026-03-02T10:00:00.000Z'), // this year only
    call('2025-11-02T10:00:00.000Z'), // last year — only in "all"
  ].join('\n') + '\n');

  const config = { authoring: { rates: {}, monthlyTokenBudget: 0 } };
  const at = (period) => summarizeUsage({ path, config, now: NOW, period }).calls;
  assert.equal(at('day'), 1);
  assert.equal(at('week'), 2);
  assert.equal(at('month'), 3);
  assert.equal(at('year'), 4);
  assert.equal(at('all'), 5);
});

test('every aggregate follows the SAME period — the breakdown can never exceed the headline', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-usage-scope-'));
  const path = join(dir, 'llm-usage.jsonl');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = (ts, model) => JSON.stringify({ ts, model, usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } });
  writeFileSync(path, [
    call('2026-08-19T22:00:00.000Z', 'a'),
    call('2026-08-02T10:00:00.000Z', 'b'), // in the month, NOT in today
  ].join('\n') + '\n');

  const config = { authoring: { rates: {}, monthlyTokenBudget: 0 } };
  const day = summarizeUsage({ path, config, now: NOW, period: 'day' });
  // The bug this pins: byModel used a rolling 30-day window while the headline used the calendar
  // month, so the per-model list could total MORE than the figure it sat under.
  assert.equal(day.calls, 1);
  assert.equal(day.byModel.reduce((n, m) => n + m.calls, 0), 1, 'byModel is scoped to the period');
  assert.equal(day.byDay.reduce((n, d) => n + d.calls, 0), 1, 'byDay is scoped to the period');
});

test('an unknown period falls back to month rather than reporting everything', () => {
  const u = summarizeUsage({ path: '/nonexistent', config: { authoring: { rates: {} } }, now: NOW, period: 'fortnight' });
  assert.equal(u.period, 'month', 'an unrecognised period must not silently widen the scope to all time');
});
