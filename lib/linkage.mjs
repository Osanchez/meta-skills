/**
 * linkage.mjs — agglomerative clustering with COMPLETE LINKAGE, shared by every detector that
 * groups things by pairwise similarity.
 *
 * Extracted because it is a finding, not a utility. Single linkage (union-find over any edge above
 * the threshold) was tried first in cluster-intent.mjs and is wrong here: on the live corpus it
 * chained 9 of 11 sessions into one cluster at the very threshold the pairwise calibration implied,
 * because A~B and B~C drag in an A and C that are nothing alike. The measured consequence was that
 * NO threshold both linked a genuine pair (two PR reviews, 0.328) and avoided the blob.
 *
 * Complete linkage merges two groups only when EVERY cross pair clears the bar, which is what makes
 * a cluster's members mutually similar rather than merely connected. The same rule has to hold at
 * motif grain, where the chaining risk is strictly worse: windows cut out of one long session share
 * a repo, a prompt and often a write directory, so a single-linkage pass over them would rebuild
 * the "one session, one blob" failure the segmentation exists to prevent.
 */

/**
 * Group `n` items by complete linkage.
 *
 * @param n         how many items there are; groups are returned as index arrays.
 * @param pairScore (i, j) => number. Must be symmetric. Pairs never scored (e.g. filtered out by a
 *                  blocking pass) should return 0, which blocks the merge — the safe direction.
 * @param threshold merge only while the WEAKEST cross pair is at or above this.
 * @returns index groups, each internally mutually-similar.
 */
export function agglomerateCompleteLinkage(n, pairScore, threshold) {
  let groups = Array.from({ length: n }, (_, i) => [i]);
  const linkage = (g1, g2) => {
    let min = Infinity;
    for (const i of g1) for (const j of g2) min = Math.min(min, pairScore(i, j));
    return min;
  };
  for (;;) {
    let best = null;
    for (let a = 0; a < groups.length; a++) {
      for (let b = a + 1; b < groups.length; b++) {
        const score = linkage(groups[a], groups[b]);
        if (score >= threshold && (!best || score > best.score)) best = { a, b, score };
      }
    }
    if (!best) break;
    const merged = [...groups[best.a], ...groups[best.b]];
    groups = groups.filter((_, i) => i !== best.a && i !== best.b);
    groups.push(merged);
  }
  return groups;
}

/** Every within-group pair and its score — what a reader needs to see WHICH pairs linked, and how
 *  weakly. The minimum of these is the cluster's real strength under complete linkage. */
export function groupLinks(groups, pairScore, label) {
  const edges = [];
  for (const g of groups) {
    for (let i = 0; i < g.length; i++) {
      for (let j = i + 1; j < g.length; j++) {
        edges.push({ a: label(g[i]), b: label(g[j]), score: Number(pairScore(g[i], g[j]).toFixed(3)) });
      }
    }
  }
  return edges;
}

/** Candidate pairs from shared blocking keys — a comparison-count reduction, never a decision.
 *  Returns a Set of "i:j" with i < j. */
export function blockPairs(items, keysOf) {
  const blocks = new Map();
  items.forEach((item, i) => {
    for (const key of keysOf(item)) {
      if (!blocks.has(key)) blocks.set(key, []);
      blocks.get(key).push(i);
    }
  });
  const pairs = new Set();
  for (const members of blocks.values()) {
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const [a, b] = members[i] < members[j] ? [members[i], members[j]] : [members[j], members[i]];
        pairs.add(`${a}:${b}`);
      }
    }
  }
  return pairs;
}
