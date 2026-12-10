import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agglomerateCompleteLinkage, groupLinks, blockPairs } from '../lib/linkage.mjs';

/** Pairwise scores as a lookup, exactly how both detectors feed this module: a Map keyed "i:j"
 *  with `?? 0` for anything blocking never scored. */
const scorer = (pairs) => {
  const table = new Map(Object.entries(pairs));
  return (i, j) => table.get(i < j ? `${i}:${j}` : `${j}:${i}`) ?? 0;
};
const shape = (groups) => groups.map((g) => g.slice().sort((a, b) => a - b).join(',')).sort();

/**
 * The regression the whole module was extracted for. Single linkage (union-find over any edge above
 * the threshold) chained 9 of 11 live sessions into one blob at the very threshold the pairwise
 * calibration implied, because A~B and B~C drag in an A and C that are nothing alike. If this test
 * ever passes with 0 and 2 in one group, the merge rule has silently gone back to single linkage.
 */
test('a chain A~B~C does not merge A with C when the A~C pair is below the bar', () => {
  const score = scorer({ '0:1': 0.6, '1:2': 0.6, '0:2': 0.10 });
  const groups = agglomerateCompleteLinkage(3, score, 0.5);
  assert.deepEqual(shape(groups), ['0,1', '2'], 'complete linkage requires EVERY cross pair to clear the bar');

  // Same chain with the weak seam raised: the ONLY thing that changed is the A~C score, which is
  // what makes the assertion above about linkage and not about the threshold.
  const merged = agglomerateCompleteLinkage(3, scorer({ '0:1': 0.6, '1:2': 0.6, '0:2': 0.6 }), 0.5);
  assert.deepEqual(shape(merged), ['0,1,2']);
});

/**
 * Blocking (see blockPairs) leaves most pairs unscored, and the detectors hand those through as
 * `?? 0`. A merge that treated a missing score as "no evidence either way" would let blocking
 * DECIDE a link it is only allowed to skip — the safe direction is that an unscored pair blocks.
 */
test('a pair that was never scored blocks the merge rather than being ignored', () => {
  const unscored = scorer({ '0:1': 0.9, '1:2': 0.9 });          // 0:2 absent entirely
  assert.deepEqual(shape(agglomerateCompleteLinkage(3, unscored, 0.5)), ['0,1', '2']);
});

test('every within-group pair is reported, and no cross-group pair is', () => {
  const score = scorer({ '0:1': 0.6, '1:2': 0.6, '0:2': 0.6 });
  const links = groupLinks(agglomerateCompleteLinkage(3, score, 0.5), score, (i) => `m${i}`);
  assert.deepEqual(links.map((l) => [l.a, l.b].sort().join('~')).sort(), ['m0~m1', 'm0~m2', 'm1~m2']);

  // A reader has to be able to see the WEAKEST link inside a cluster — under complete linkage that
  // minimum is the cluster's real strength, so a partial edge list would overstate it.
  const split = scorer({ '0:1': 0.6, '1:2': 0.6, '0:2': 0.10 });
  const acrossGroups = groupLinks(agglomerateCompleteLinkage(3, split, 0.5), split, (i) => `m${i}`);
  assert.deepEqual(acrossGroups, [{ a: 'm0', b: 'm1', score: 0.6 }]);
});

/**
 * blockPairs is a comparison-count reduction, never a decision. Two items sharing several keys must
 * still be ONE candidate pair: emitted twice, the caller would score (and in cluster-motif's case
 * re-score) the same comparison, and an "i:j"/"j:i" mix would miss the scores Map every second time.
 */
test('blocking emits each candidate pair once, always with the lower index first', () => {
  const items = [
    { keys: ['repo:web-app', 'sink:pytest'] },   // shares TWO keys with item 1
    { keys: ['repo:web-app', 'sink:pytest'] },
    { keys: ['repo:dev-tools'] },              // shares nothing — never a candidate
    { keys: ['repo:web-app'] },
  ];
  const pairs = blockPairs(items, (it) => it.keys);
  assert.equal(pairs.size, 3, 'the doubly-shared pair is emitted once, not twice');
  assert.deepEqual([...pairs].sort(), ['0:1', '0:3', '1:3']);
  for (const p of pairs) {
    const [a, b] = p.split(':').map(Number);
    assert.ok(a < b, `${p} is not in i<j order, so the caller's scoreKey lookup would miss it`);
  }
});
