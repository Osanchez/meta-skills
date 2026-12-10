import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wilson, diffInterval, formatInterval } from '../lib/stats.mjs';

test('wilson: honest at the edges, where the normal interval collapses to a point', () => {
  const [lo, hi] = wilson(3, 3);
  assert.equal(hi, 1);
  assert.ok(lo > 0.4 && lo < 0.45, `3/3 is not proof of 100%: lower bound ${lo}`);
  assert.equal(wilson(0, 0), null);
  const [lo0] = wilson(0, 3);
  assert.equal(lo0, 0);
});

test('diffInterval: 3/3 vs 0/3 is significant; 3/3 vs 2/3 is noise; one more flipped run is not evidence', () => {
  const big = diffInterval(0, 3, 3, 3);
  assert.equal(big.delta, 1);
  assert.equal(big.significant, true);
  const small = diffInterval(2, 3, 3, 3);
  assert.ok(Math.abs(small.delta - 1 / 3) < 1e-3);
  assert.equal(small.significant, false, 'a single flipped run at K=3 is not distinguishable from zero');
  assert.ok(small.lo < 0 && small.hi > 0);
  // The same effect at K=30 is.
  assert.equal(diffInterval(15, 30, 27, 30).significant, true);
  assert.equal(diffInterval(1, 0, 1, 1), null);
  assert.match(formatInterval(small), /^-\d+ to \+\d+pp$/);
});

test('permutationP: exact at small K — complete separation at 3 vs 3 is p = 0.05, one overlap is 0.10', async () => {
  const { permutationP } = await import('../lib/stats.mjs');
  assert.equal(permutationP([1, 2, 3], [4, 5, 6]), 0.05);
  assert.equal(permutationP([1, 2, 5], [3, 6, 7]), 0.1);
  assert.ok(permutationP([4, 5, 6], [1, 2, 3]) > 0.9, 'one-sided: a fall is not a rise');
  assert.equal(permutationP([], [1]), null);
  const big = permutationP(Array.from({ length: 15 }, (_, i) => i), Array.from({ length: 15 }, (_, i) => i + 10));
  assert.ok(big < 0.01, 'sampled path for large arms');
});
