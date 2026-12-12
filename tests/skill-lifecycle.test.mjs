import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lifecycle, lifecyclePolicy, findReferencedBy } from '../lib/skill-lifecycle.mjs';

const D = 86400000;
const now = new Date('2026-12-11T00:00:00Z');
const ago = (d) => new Date(now.getTime() - d * D).toISOString();
const policy = { staleDays: 30 };
const run = (rec, o = {}) => lifecycle(rec, { now, policy, ...o });

test('pinned and referenced are exempt', () => {
  assert.equal(run({ status: 'pinned', trigger_count: 0 }).state, 'exempt');
  const r = run({ trigger_count: 0 }, { referencedBy: ['a'], addedAt: ago(400) });
  assert.equal(r.state, 'exempt');
  assert.match(r.reason, /a/);
});

test('fired within window is active; boundary exactly staleDays is active; beyond is stale', () => {
  assert.equal(run({ trigger_count: 2, last_triggered_at: ago(5) }).state, 'active');
  assert.equal(run({ trigger_count: 2, last_triggered_at: ago(30) }).state, 'active');
  const s = run({ trigger_count: 2, last_triggered_at: ago(31) });
  assert.equal(s.state, 'stale');
  assert.ok(s.caveat);
});

test('young zero-use skill is no-evidence; old zero-use is stale', () => {
  assert.equal(run({ trigger_count: 0 }, { addedAt: ago(10) }).state, 'no-evidence');
  assert.equal(run({ trigger_count: 0 }, { addedAt: ago(30) }).state, 'stale');
  assert.equal(run({ trigger_count: 0 }, { addedAt: ago(200) }).state, 'stale');
});

test('recent revision resets age', () => {
  assert.equal(run({ trigger_count: 0 }, { addedAt: ago(200), lastRevisedAt: ago(3) }).state, 'no-evidence');
});

test('unknown addedAt is no-evidence', () => {
  assert.equal(run({ trigger_count: 0 }).state, 'no-evidence');
  assert.equal(run({}, { addedAt: 'garbage' }).state, 'no-evidence');
});

test('pinned beats stale; default policy is 30 days', () => {
  assert.equal(lifecycle({ trigger_count: 1, last_triggered_at: ago(31) }, { now }).state, 'stale');
  assert.equal(lifecycle({ trigger_count: 1, last_triggered_at: ago(29) }, { now }).state, 'active');
});

test('lifecyclePolicy reads defensively', () => {
  assert.equal(lifecyclePolicy(null).staleDays, 30);
  assert.equal(lifecyclePolicy({ lifecycle: { staleDays: 'x' } }).staleDays, 30);
  assert.equal(lifecyclePolicy({ lifecycle: { staleDays: 45, snoozeDays: 7 } }).snoozeDays, 7);
});

test('findReferencedBy matches whole tokens only', () => {
  const bodies = { x: 'use deploy-app here', y: 'deploy-application', z: 'see `deploy`', 'deploy': 'deploy' };
  assert.deepEqual(findReferencedBy('deploy-app', bodies), ['x']);
  assert.deepEqual(findReferencedBy('deploy', bodies), ['z']);
});
