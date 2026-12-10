import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mineCandidates } from '../bench/mine-mutation-patterns.mjs';

const T0 = Date.parse('2026-08-20T09:00:00.000Z');
const at = (day, min) => new Date(T0 + day * 86400000 + min * 60000).toISOString();
const bash = (command, ts) => ({ ts, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr: '' } });
const write = (file_path, ts) => ({ ts, tool_name: 'Write', tool_input: { file_path } });

/** A six-run product job: explore, patch code+tests, prove with pytest, hand off. */
const productJob = (day) => [
  bash('grep -rn thing web-app/', at(day, 0)),
  write('/home/dev/web-app/orders/bulk_records.py', at(day, 1)),
  bash('python3 -m pytest tests/features/user_last_seen/ -v', at(day, 2)),
  write('/home/dev/web-app/tests/features/user_last_seen/test_x.py', at(day, 3)),
  bash('python3 -m pytest tests/features/user_last_seen/ -v', at(day, 4)),
  bash('python github_tool.py pr comment 1', at(day, 5)),
];
/** Same shape, but every write lands in the harness and the runner is our own selftest. */
const selfJob = (day) => [
  bash('grep -rn thing .ai-shared/', at(day, 0)),
  write('/home/dev/dev-tools/.ai-shared/metaskills/lib/x.mjs', at(day, 1)),
  bash('npm run --silent ms:selftest', at(day, 2)),
  write('/home/dev/dev-tools/.ai-shared/metaskills/tests/x.test.mjs', at(day, 3)),
  bash('npm run --silent ms:selftest', at(day, 4)),
  bash('python github_tool.py pr comment 2', at(day, 5)),
];
const session = (sessionId, day, steps) => ({
  sessionId, repoName: 'web-app', outcome: 'success', prompt: 'fix the thing',
  startedAt: steps[0].ts, endedAt: steps[steps.length - 1].ts, finalizedAt: at(day, 99), steps,
});

test('miner finds the product pattern, excludes self-work, and never grants eligibility', () => {
  const { candidates } = mineCandidates([
    session('prod-a', 0, productJob(0)),
    session('prod-b', 1, productJob(1)),
    session('self-a', 0, selfJob(0)),
    session('self-b', 1, selfJob(1)),
  ]);
  assert.ok(candidates.length >= 1, 'the recurring product combo must surface');
  for (const c of candidates) {
    assert.ok(!/\.ai-shared|ms:|selftest|dom:bench/.test(c.pattern), `self-work leaked: ${c.pattern}`);
    assert.equal(c.governance.eligibleForAutoDraft, false);
    assert.ok(c.governance.blockingReasons.length >= 1);
    const s = c.provenance.support;
    assert.ok(Number.isInteger(s.distinctSessions) && Number.isInteger(s.distinctDays) && Number.isInteger(s.windows),
      'sessions, days and windows are three separate numbers');
    assert.ok(c.provenance.windows.every((w) => 'ok' in w.orderCheck));
  }
  const top = candidates[0];
  assert.equal(top.provenance.support.distinctSessions, 2);
  assert.equal(top.provenance.support.distinctDays, 2);
  const specific = candidates.find((c) => c.definition.specific.length);
  const rule = candidates.find((c) => !c.definition.specific.length);
  if (specific) assert.equal(specific.classification, 'specific-procedure');
  if (rule) assert.equal(rule.classification, 'global-house-rule');
  assert.ok(candidates.every((c) => /^(repo-scoped|cross-repo|unscoped)/.test(c.scope)));
  // The merge pass: spellings of one phenomenon collapse to one record, with pooled support.
  assert.ok(candidates.every((c) => Array.isArray(c.patterns) && c.patterns.length >= 1));
  const ids = candidates.map((c) => JSON.stringify(c.provenance.windows.map((w) => w.id).sort()));
  for (const c of candidates) {
    assert.ok(c.provenance.support.windows === new Set(c.provenance.windows.map((w) => w.id)).size,
      'pooled windows are UNIQUE — a window counted twice is fabricated support');
  }
  void ids;
});
