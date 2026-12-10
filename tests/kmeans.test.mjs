/**
 * kmeans.test.mjs — the atlas's clustering math: deterministic k-means, silhouette k-selection,
 * and the partition metrics calibration scores with.
 *
 * All pure math, all free. The tests use planted blobs because the property that matters is
 * recoverable structure: an instrument that cannot separate two obviously-separated blobs has no
 * business drawing a map, and one that "finds" clusters in uniform noise is worse.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kmeans, clusterAuto, silhouette, mulberry32 } from '../lib/kmeans.mjs';
import { purity, adjustedRandIndex, chancePurity } from '../lib/partition-metrics.mjs';

/** n points near a centre, deterministic. */
function blob(centre, n, spread, rand) {
  return Array.from({ length: n }, () => centre.map((c) => c + (rand() * 2 - 1) * spread));
}

test('kmeans separates two planted blobs and is deterministic across calls', () => {
  const rand = mulberry32(42);
  const vectors = [...blob([0, 0], 8, 0.1, rand), ...blob([10, 10], 8, 0.1, rand)];
  const a = kmeans(vectors, 2, { seed: 1 });
  const b = kmeans(vectors, 2, { seed: 1 });
  assert.deepEqual(a.assignments, b.assignments, 'same input + seed must give the same partition');
  // Every point in blob 1 shares a cluster, every point in blob 2 shares the other.
  const first = new Set(a.assignments.slice(0, 8));
  const second = new Set(a.assignments.slice(8));
  assert.equal(first.size, 1);
  assert.equal(second.size, 1);
  assert.notDeepEqual([...first], [...second]);
});

test('clusterAuto picks k=3 for three blobs via the silhouette scan', () => {
  const rand = mulberry32(7);
  const vectors = [
    ...blob([0, 0], 5, 0.15, rand),
    ...blob([8, 0], 5, 0.15, rand),
    ...blob([4, 7], 5, 0.15, rand),
  ];
  const { k, assignments, silhouette: s } = clusterAuto(vectors, { seed: 3 });
  assert.equal(k, 3);
  assert.ok(s > 0.7, `separated blobs should score a high silhouette, got ${s}`);
  assert.equal(new Set(assignments.slice(0, 5)).size, 1);
  assert.equal(new Set(assignments.slice(5, 10)).size, 1);
  assert.equal(new Set(assignments.slice(10)).size, 1);
});

test('clusterAuto refuses to cluster a corpus too small to mean anything', () => {
  const out = clusterAuto([[0, 0], [1, 1], [2, 2]], {});
  assert.equal(out.k, 1);
  assert.deepEqual(out.assignments, [0, 0, 0]);
});

test('silhouette is near zero for structureless points', () => {
  const rand = mulberry32(99);
  const vectors = Array.from({ length: 20 }, () => [rand(), rand()]);
  const run = kmeans(vectors, 2, { seed: 1 });
  const s = silhouette(vectors, run.assignments);
  assert.ok(s < 0.6, `uniform noise should not look like strong structure, got ${s}`);
});

test('purity and ARI are 1 for a perfect reconstruction', () => {
  const labels = ['a', 'a', 'a', 'b', 'b', 'b'];
  const assignments = [0, 0, 0, 1, 1, 1];
  assert.equal(purity(assignments, labels), 1);
  assert.equal(adjustedRandIndex(assignments, labels), 1);
});

test('ARI is chance-corrected: a lopsided k=1 partition scores 0, not its purity', () => {
  const labels = ['a', 'a', 'a', 'a', 'a', 'b'];
  const allOne = [0, 0, 0, 0, 0, 0];
  // purity flatters the degenerate partition; ARI does not — which is why ARI is the headline.
  assert.ok(purity(allOne, labels) > 0.8);
  assert.ok(Math.abs(adjustedRandIndex(allOne, labels)) < 0.01);
});

test('chancePurity sits well below the purity of an aligned partition', () => {
  const labels = ['a', 'a', 'a', 'a', 'b', 'b', 'b', 'b', 'c', 'c', 'c', 'c'];
  const aligned = [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2];
  const real = purity(aligned, labels);
  const chance = chancePurity(aligned, labels);
  assert.equal(real, 1);
  assert.ok(chance < 0.75, `chance purity should be clearly below 1, got ${chance}`);
});

test('pairScores separates mixing (precision) from fragmenting (recall)', async () => {
  const { pairScores } = await import('../lib/partition-metrics.mjs');
  // Perfect reconstruction: both 1.
  assert.deepEqual(
    (({ pairPrecision, pairRecall }) => [pairPrecision, pairRecall])(pairScores([0, 0, 1, 1], ['a', 'a', 'b', 'b'])),
    [1, 1]);
  // Fully fragmented: nothing grouped (precision has no denominator), recall 0.
  const frag = pairScores([0, 1, 2, 3], ['a', 'a', 'b', 'b']);
  assert.equal(frag.pairPrecision, null);
  assert.equal(frag.pairRecall, 0);
  // One blob: everything grouped, recall perfect, precision pays for the mixing.
  const blob = pairScores([0, 0, 0, 0], ['a', 'a', 'b', 'b']);
  assert.equal(blob.pairRecall, 1);
  assert.ok(Math.abs(blob.pairPrecision - 2 / 6) < 1e-9);
});
