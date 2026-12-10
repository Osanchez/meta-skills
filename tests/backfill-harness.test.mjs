/**
 * backfill-harness.test.mjs — the backfill stamps ONLY what is provably claude-code.
 *
 * "We should always know the harness" is true from the stamp onward, because both runners write it.
 * Before the stamp there was one harness, so those runs are known too — by dating, not by default.
 * A run after the cutoff with no stamp is the only genuinely unknown case, and it must stay unknown.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, evalIdTime, HARNESS_STAMP_CUTOFF } from '../bench/backfill-harness.mjs';

test('evalIdTime reads the ISO start an evalId embeds', () => {
  assert.equal(new Date(evalIdTime('lift-report-view-2026-08-22T15-03-22-537Z')).toISOString(), '2026-08-22T15:03:22.537Z');
  assert.equal(evalIdTime('nope'), null);
});

test('decide: pre-cutoff unstamped -> claude-code; stamped -> keep; post-cutoff unstamped -> refuse', () => {
  assert.deepEqual(decide({ evalId: 'lift-x-2026-08-22T15-03-22-537Z' }, null), { action: 'stamp', harness: 'claude-code' });
  assert.deepEqual(decide({ evalId: 'lift-x-2026-08-22T15-03-22-537Z', harness: 'kiro-cli' }, null), { action: 'keep' });
  const after = decide({ evalId: 'lift-x-2026-09-01T03-00-00-000Z' }, null);
  assert.equal(after.action, 'refuse');
  // A record with no evalId falls back to the timestamp it was handed (file mtime), same rule.
  assert.equal(decide({}, Date.parse(HARNESS_STAMP_CUTOFF) - 1000).action, 'stamp');
  assert.equal(decide({}, Date.parse(HARNESS_STAMP_CUTOFF) + 1000).action, 'refuse');
  assert.equal(decide({}, null).action, 'refuse');
});
