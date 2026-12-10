import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveUsage, mostUsed, setStatus, setEvalResult, readUsageStore, readClassification,
} from '../lib/skill-usage.mjs';

const S = (skill, finalizedAt, repoName = 'web-app') => ({
  repoName, finalizedAt,
  steps: [{ tool_name: 'Skill', tool_input: { skill } }],
});

test('deriveUsage counts real-session fires and takes the newest as last_triggered_at', async () => {
  const { usage } = await deriveUsage([
    S('ship-pr', '2026-09-01T00:00:00Z'),
    S('ship-pr', '2026-09-10T00:00:00Z'),
    S('write-skill-contract', '2026-08-01T00:00:00Z'),
  ]);
  assert.equal(usage['ship-pr'].trigger_count, 2);
  assert.equal(usage['ship-pr'].last_triggered_at, '2026-09-10T00:00:00Z');
  assert.equal(usage['write-skill-contract'].trigger_count, 1);
});

test('deriveUsage excludes eval-run sessions — a skill loaded only by its own eval is not usage', async () => {
  const { usage, realCount } = await deriveUsage([
    S('ship-pr', '2026-09-01T00:00:00Z', 'web-app'),
    S('ship-pr', '2026-09-02T00:00:00Z', 'web-app-noskill-1'),   // eval worktree name
  ]);
  assert.equal(usage['ship-pr'].trigger_count, 1, 'the eval-worktree session is excluded');
  assert.equal(realCount, 1);
});

test('deriveUsage reads openskills-read as a fire too', async () => {
  const { usage } = await deriveUsage([{
    repoName: 'dev-tools', finalizedAt: '2026-09-01T00:00:00Z',
    steps: [{ tool_name: 'Bash', tool_input: { command: 'npx openskills read manage-stack-features' } }],
  }]);
  assert.equal(usage['manage-stack-features'].trigger_count, 1);
});

test('mostUsed sorts by count desc, then last_triggered_at desc — status is NOT a sort key', () => {
  const recs = [
    { name: 'a', trigger_count: 1, last_triggered_at: '2026-09-01T00:00:00Z', status: 'draft' },
    { name: 'b', trigger_count: 3, last_triggered_at: '2026-01-01T00:00:00Z', status: 'draft' },
    { name: 'c', trigger_count: 3, last_triggered_at: '2026-09-09T00:00:00Z', status: 'pinned' },
  ];
  assert.deepEqual(mostUsed(recs).map((r) => r.name), ['c', 'b', 'a'],
    'pinned c does not jump ahead on status — it sorts on its usage like any other');
});

test('setStatus and setEvalResult persist to the store and validate their inputs', () => {
  setStatus('ship-pr', 'pinned');
  setEvalResult('ship-pr', 'pass', '2026-09-22T00:00:00Z');
  const store = readUsageStore();
  assert.equal(store['ship-pr'].status, 'pinned');
  assert.equal(store['ship-pr'].last_eval_status, 'pass');
  assert.equal(store['ship-pr'].last_eval_at, '2026-09-22T00:00:00Z');
  assert.throws(() => setStatus('ship-pr', 'bogus'), /invalid status/);
  assert.throws(() => setEvalResult('ship-pr', 'maybe'), /invalid eval status/);
});

test('the classification catalog is present and types the proof skill as a mutating action', () => {
  const cls = readClassification();
  assert.equal(cls['setup-metaskills-hub'].type, 'action');
  assert.equal(cls['setup-metaskills-hub'].mutation, true);
  assert.equal(cls['write-skill-contract'].type, 'action');
});
