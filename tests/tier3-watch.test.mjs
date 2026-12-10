import { test } from 'node:test';
import assert from 'node:assert/strict';
import { owedRuns, pickWithinBudget, scheduledInvocationsThisMonth, runTier3Watch, scheduleSettings } from '../lib/tier3-watch.mjs';

const row = (skill, uses, contract, regression, cost = { contract: 10, regression: 30 }) => ({ skill, uses, contract, regression, cost });

test('owedRuns: missing or stale results only, most-used skills first', () => {
  const rows = [
    row('rare', 1, { measured: false, stale: false }, { measured: true, stale: false }),
    row('popular', 9, { measured: true, stale: true }, { measured: false, stale: false }),
    row('fresh', 20, { measured: true, stale: false }, { measured: true, stale: false }),
    row('no-contract', 30, null, { measured: true, stale: false }),
  ];
  assert.deepEqual(owedRuns(rows).map((o) => `${o.skill}:${o.kind}:${o.reason}`),
    ['popular:contract:stale', 'popular:regression:never measured', 'rare:contract:never measured']);
});

test('pickWithinBudget: skips what does not fit, stops at the entry cap', () => {
  const owed = [{ invocations: 30 }, { invocations: 50 }, { invocations: 10 }, { invocations: 5 }];
  assert.deepEqual(pickWithinBudget(owed, { remaining: 45, max: 5 }).picked.map((o) => o.invocations), [30, 10, 5]);
  assert.equal(pickWithinBudget(owed, { remaining: 1000, max: 2 }).picked.length, 2);
});

test('the monthly cap counts only this month\'s SCHEDULED entries', () => {
  const now = new Date('2026-10-15T00:00:00Z');
  const entries = [
    { trigger: 'schedule', enqueuedAt: '2026-10-02T00:00:00Z', invocations: 30, status: 'done' },
    { trigger: 'schedule', enqueuedAt: '2026-09-30T00:00:00Z', invocations: 99, status: 'done' },
    { trigger: 'manual', enqueuedAt: '2026-10-03T00:00:00Z', invocations: 50, status: 'done' },
    { trigger: 'schedule', enqueuedAt: '2026-10-04T00:00:00Z', invocations: 40, status: 'cancelled' },
  ];
  assert.equal(scheduledInvocationsThisMonth(entries, now), 30);
});

test('runTier3Watch: off at a 0 cap; otherwise queues within budget, marked as scheduled', async () => {
  const added = [];
  const queue = {
    loadQueue: () => ({ entries: [] }),
    addEntries: (e) => { added.push(e); return { added: [e] }; },
    startQueue: async () => ({}),
    queueLoopActive: () => true,
  };
  const off = await runTier3Watch({ config: { evaluation: { schedule: { monthlyInvocations: 0 } } }, deps: { queue, rows: [] } });
  assert.equal(off.reason, 'off');
  assert.equal(added.length, 0);
  const rows = [row('a', 5, { measured: false, stale: false }, { measured: false, stale: false })];
  const on = await runTier3Watch({ config: { evaluation: { schedule: { monthlyInvocations: 35, maxEntriesPerRun: 5 } } }, deps: { queue, rows } });
  assert.deepEqual(on.queued.map((x) => x.kind), ['contract'], 'the 30-run regression does not fit after the 10-run contract');
  assert.equal(added[0].trigger, 'schedule');
  assert.equal(scheduleSettings({}).monthlyInvocations, 0, 'off unless set');
});
