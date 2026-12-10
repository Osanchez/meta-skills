/**
 * kmeans.mjs — deterministic k-means over unit-normalised embedding vectors, with a silhouette
 * scan to choose k. Pure math, no I/O: the atlas passes vectors in and gets a partition back.
 *
 * Determinism is a requirement, not a nicety. The atlas is rebuilt on demand, and a build that
 * shuffles every session into a differently-numbered cluster each run would make the dashboard
 * unreadable and the calibration unrepeatable. The PRNG is seeded from the INPUT (count, dims and
 * a caller seed), so the same corpus always produces the same partition, and a changed corpus is
 * allowed to produce a new one.
 *
 * Vectors are expected L2-normalised (the embedder normalises), so Euclidean distance is a
 * monotone transform of cosine distance and plain k-means is clustering by cosine similarity.
 */

/** mulberry32 — a tiny deterministic PRNG. Not cryptographic, and does not need to be. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sqDist(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
  return s;
}

/** k-means++ seeding: spread the initial centroids out instead of hoping. */
function seedCentroids(vectors, k, rand) {
  const centroids = [vectors[Math.floor(rand() * vectors.length)].slice()];
  while (centroids.length < k) {
    const d2 = vectors.map((v) => Math.min(...centroids.map((c) => sqDist(v, c))));
    const total = d2.reduce((a, b) => a + b, 0);
    if (total === 0) { centroids.push(vectors[Math.floor(rand() * vectors.length)].slice()); continue; }
    let r = rand() * total;
    let idx = 0;
    while (r > d2[idx] && idx < vectors.length - 1) { r -= d2[idx]; idx++; }
    centroids.push(vectors[idx].slice());
  }
  return centroids;
}

/**
 * One k-means run to convergence. Returns { assignments, centroids, inertia }.
 * An emptied cluster is re-seeded on the point farthest from its centroid, so k stays k.
 */
export function kmeansOnce(vectors, k, rand, { maxIter = 100 } = {}) {
  const n = vectors.length;
  const dims = vectors[0].length;
  let centroids = seedCentroids(vectors, k, rand);
  let assignments = new Array(n).fill(0);

  for (let iter = 0; iter < maxIter; iter++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < k; c++) {
        const d = sqDist(vectors[i], centroids[c]);
        if (d < bestD) { bestD = d; best = c; }
      }
      if (assignments[i] !== best) { assignments[i] = best; moved = true; }
    }
    const sums = Array.from({ length: k }, () => new Array(dims).fill(0));
    const counts = new Array(k).fill(0);
    for (let i = 0; i < n; i++) {
      counts[assignments[i]] += 1;
      const v = vectors[i];
      const s = sums[assignments[i]];
      for (let d = 0; d < dims; d++) s[d] += v[d];
    }
    for (let c = 0; c < k; c++) {
      if (counts[c] === 0) {
        // Re-seed an empty cluster on the worst-fit point rather than letting k silently shrink.
        let worst = 0;
        let worstD = -1;
        for (let i = 0; i < n; i++) {
          const d = sqDist(vectors[i], centroids[assignments[i]]);
          if (d > worstD) { worstD = d; worst = i; }
        }
        centroids[c] = vectors[worst].slice();
        moved = true;
        continue;
      }
      centroids[c] = sums[c].map((s) => s / counts[c]);
    }
    if (!moved) break;
  }

  let inertia = 0;
  for (let i = 0; i < n; i++) inertia += sqDist(vectors[i], centroids[assignments[i]]);
  return { assignments, centroids, inertia };
}

/** Best of `restarts` runs by inertia, deterministically seeded. */
export function kmeans(vectors, k, { seed = 1, restarts = 4 } = {}) {
  const base = (vectors.length * 2654435761 + (vectors[0]?.length ?? 0) * 40503 + seed) >>> 0;
  let best = null;
  for (let r = 0; r < restarts; r++) {
    const run = kmeansOnce(vectors, k, mulberry32(base + r * 9973));
    if (!best || run.inertia < best.inertia) best = run;
  }
  return best;
}

/**
 * Mean silhouette over all points — the standard "are these clusters real?" number, in [-1, 1].
 * O(n²), which is nothing at corpus scale (dozens of sessions, not thousands).
 */
export function silhouette(vectors, assignments) {
  const n = vectors.length;
  const k = Math.max(...assignments) + 1;
  if (k < 2) return 0;
  const dist = (a, b) => Math.sqrt(sqDist(vectors[a], vectors[b]));
  let total = 0;
  let counted = 0;
  for (let i = 0; i < n; i++) {
    const mine = assignments[i];
    const byCluster = Array.from({ length: k }, () => ({ sum: 0, count: 0 }));
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const b = byCluster[assignments[j]];
      b.sum += dist(i, j);
      b.count += 1;
    }
    if (byCluster[mine].count === 0) continue; // singleton cluster: silhouette undefined for it
    const a = byCluster[mine].sum / byCluster[mine].count;
    let b = Infinity;
    for (let c = 0; c < k; c++) {
      if (c === mine || byCluster[c].count === 0) continue;
      b = Math.min(b, byCluster[c].sum / byCluster[c].count);
    }
    if (!Number.isFinite(b)) continue;
    total += (b - a) / Math.max(a, b);
    counted += 1;
  }
  return counted ? total / counted : 0;
}

/**
 * Cluster with k chosen by silhouette scan over [2, min(kMax, floor(n/3))].
 *
 * The floor-of-n/3 cap keeps a mean cluster size of at least three — a partition of thirty
 * sessions into fifteen pairs scores a flattering silhouette and says nothing.
 */
export function clusterAuto(vectors, { seed = 1, kMax = 9, kMin = 2 } = {}) {
  const n = vectors.length;
  const hi = Math.min(kMax, Math.floor(n / 3));
  if (n < 4 || hi < kMin) {
    return { k: 1, assignments: new Array(n).fill(0), silhouette: 0, scanned: [] };
  }
  const scanned = [];
  let best = null;
  for (let k = kMin; k <= hi; k++) {
    const run = kmeans(vectors, k, { seed });
    const s = silhouette(vectors, run.assignments);
    scanned.push({ k, silhouette: Number(s.toFixed(4)) });
    if (!best || s > best.silhouette) best = { k, assignments: run.assignments, centroids: run.centroids, silhouette: s };
  }
  return { ...best, scanned };
}
