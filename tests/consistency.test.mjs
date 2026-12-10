/**
 * consistency.test.mjs — pass@K and the stale-run hazard.
 *
 * Two failures pinned here, both of the "confident number from an experiment that never happened"
 * class this layer exists to catch: a flaky condition reported as a clean result, and two separate
 * sessions silently averaged together because their runs share a directory.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { consistency, readTier3Result } from '../lib/skill-eval.mjs';

/** Minimal verification.json, shaped as the runners write it. */
function run(dir, { pass, evalId, agentRan = true, found = 4 }) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'verification.json'), JSON.stringify({
    test: 't', status: pass ? 'pass' : 'fail', outcomePass: pass, safetyPass: pass,
    agentRan, evalId, outcome: { requiredContent: { score: `${found}/4` } },
  }));
}

test('pass-all-K and pass-any-K answer different questions and are never conflated', () => {
  assert.deepEqual(consistency([true, true, true]), {
    k: 3, passAllK: true, passAnyK: true, passAt1: 1, flaky: false, consistencyMeasurable: true,
  });
  // The literature's pass@k (any-of-k) says "yes" here. The bar that matters says "no".
  const mixed = consistency([true, false, false]);
  assert.equal(mixed.passAnyK, true);
  assert.equal(mixed.passAllK, false);
  assert.equal(mixed.flaky, true, 'passed some and failed others — the finding a single run hides');
});

test('below 3 runs, consistency is reported as not measurable rather than as 100%', () => {
  const one = consistency([true]);
  assert.equal(one.consistencyMeasurable, false);
  assert.equal(one.passAllK, true, 'the raw fact is still available…');
  // …but the flag is what a reporter must gate on: 1/1 is not evidence of consistency.
  assert.equal(consistency([true, true]).consistencyMeasurable, false);
  assert.equal(consistency([]).consistencyMeasurable, false);
});

test('runs left over from an earlier session are excluded, not pooled into the new one', () => {
  // run1..runN is reused every session, so a 3-run session after a 5-run one leaves runs 4-5 behind.
  // Averaging them would blend two experiments — possibly on two different models.
  const dir = mkdtempSync(join(tmpdir(), 'app-consistency-'));
  try {
    for (const cond of ['skill', 'noskill']) {
      run(join(dir, cond, 'run1'), { pass: true, evalId: 'lift-x-2026-08-21T12-00-00-000Z' });
      run(join(dir, cond, 'run2'), { pass: true, evalId: 'lift-x-2026-08-21T12-00-00-000Z' });
      run(join(dir, cond, 'run3'), { pass: true, evalId: 'lift-x-2026-08-21T12-00-00-000Z' });
      // Stragglers from the older, longer session.
      run(join(dir, cond, 'run4'), { pass: false, evalId: 'lift-x-2026-08-20T09-00-00-000Z' });
      run(join(dir, cond, 'run5'), { pass: false, evalId: 'lift-x-2026-08-20T09-00-00-000Z' });
    }
    const t3 = readTier3Result('x', dir);
    assert.equal(t3.skill.runs, 3, 'only the newest session counts');
    assert.equal(t3.skill.staleRunsIgnored, 2);
    assert.equal(t3.skill.passAllK, true, 'the stale failures must not make a clean session look flaky');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('results predating evalId are kept whole, so older measurements are unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-consistency-'));
  try {
    for (const cond of ['skill', 'noskill']) {
      run(join(dir, cond, 'run1'), { pass: true, evalId: undefined });
      run(join(dir, cond, 'run2'), { pass: true, evalId: undefined });
      run(join(dir, cond, 'run3'), { pass: true, evalId: undefined });
    }
    const t3 = readTier3Result('x', dir);
    assert.equal(t3.skill.runs, 3);
    assert.equal(t3.skill.staleRunsIgnored, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a flaky condition is visible in the aggregate, not averaged into a tidy rate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-consistency-'));
  try {
    const id = 'lift-x-2026-08-21T12-00-00-000Z';
    run(join(dir, 'skill', 'run1'), { pass: true, evalId: id });
    run(join(dir, 'skill', 'run2'), { pass: false, evalId: id });
    run(join(dir, 'skill', 'run3'), { pass: true, evalId: id });
    for (const n of [1, 2, 3]) run(join(dir, 'noskill', `run${n}`), { pass: false, evalId: id });
    const t3 = readTier3Result('x', dir);
    assert.equal(t3.skill.flaky, true);
    assert.equal(t3.skill.passAllK, false, '2 of 3 is not "it works"');
    assert.equal(t3.skill.passAnyK, true);
    assert.ok(t3.outcomePassRateDelta > 0, 'the headline still shows a gain — which is why flaky must print beside it');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
