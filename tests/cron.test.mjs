import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cronMatches, isIntervalExpr, intervalMs, isDue, parseCronExpression } from '../lib/cron.mjs';

test('cronMatches: "*" fields always match, exact fields must match precisely', () => {
  const date = new Date(2026, 0, 15, 9, 30); // Jan 15 2026, 09:30, a Thursday
  assert.equal(cronMatches('* * * * *', date), true);
  assert.equal(cronMatches('30 9 * * *', date), true);
  assert.equal(cronMatches('31 9 * * *', date), false);
  assert.equal(cronMatches('30 10 * * *', date), false);
});

test('cronMatches: step (*/N) and range and list syntax', () => {
  const minute15 = new Date(2026, 0, 1, 6, 15);
  assert.equal(cronMatches('*/15 * * * *', minute15), true, '15 is a multiple of 15');
  assert.equal(cronMatches('*/15 * * * *', new Date(2026, 0, 1, 6, 20)), false);

  const hour6 = new Date(2026, 0, 1, 6, 0);
  assert.equal(cronMatches('0 6-8 * * *', hour6), true, 'hour 6 is within 6-8, minute matches 0');
  assert.equal(cronMatches('0 9-11 * * *', hour6), false);
  assert.equal(cronMatches('15 6,12,18 * * *', minute15), true, 'minute 15 + hour in the 6,12,18 list');
});

test('parseCronExpression rejects a malformed expression', () => {
  assert.throws(() => parseCronExpression('* * *'));
  assert.throws(() => parseCronExpression('* * * * * *'));
  assert.throws(() => parseCronExpression('x * * * *'));
});

test('isIntervalExpr / intervalMs recognize the shorthand and compute milliseconds', () => {
  assert.equal(isIntervalExpr('15m'), true);
  assert.equal(isIntervalExpr('1h'), true);
  assert.equal(isIntervalExpr('30s'), true);
  assert.equal(isIntervalExpr('0 * * * *'), false);
  assert.equal(intervalMs('15m'), 15 * 60_000);
  assert.equal(intervalMs('1h'), 3_600_000);
  assert.equal(intervalMs('30s'), 30_000);
});

test('isDue for an interval expression: never-run is always due; recent run is not; elapsed run is', () => {
  const now = new Date('2026-01-01T12:00:00Z');
  assert.equal(isDue('15m', null, now), true);
  assert.equal(isDue('15m', '2026-01-01T11:59:00Z', now), false, 'only 1 minute elapsed');
  assert.equal(isDue('15m', '2026-01-01T11:44:00Z', now), true, 'exactly 16 minutes elapsed');
});

test('isDue for a cron expression delegates to cronMatches regardless of lastRunAt', () => {
  const now = new Date(2026, 0, 1, 0, 0); // minute 0
  assert.equal(isDue('0 * * * *', '2026-01-01T00:00:00Z', now), true, 'cron jobs are wall-clock, not elapsed-time gated');
  assert.equal(isDue('30 * * * *', null, now), false);
});
