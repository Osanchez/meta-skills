/**
 * stats.mjs — interval estimates for pass-rate differences.
 *
 * Every Tier-3 result compares two pass rates from a handful of runs. At K=3, one run going the
 * other way moves a rate by 33pp, so a bare delta cannot tell a real effect from noise. These put a
 * 95% interval around it, and `significant` is true only when that interval excludes zero.
 *
 * Wilson for one proportion (honest at k=0 or k=n, where the textbook normal interval collapses to
 * a point) and Newcombe's hybrid score interval for the difference of two independent proportions —
 * the standard small-sample pairing. Advisory: nothing gates on `significant` yet.
 */

export const Z95 = 1.959963984540054;

/** Wilson score interval for k successes in n trials. Null when n is 0. */
export function wilson(k, n, z = Z95) {
  if (!n) return null;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  // Exact at the edges: floating-point leaves 0/n at ~5e-17 rather than 0.
  return [k === 0 ? 0 : Math.max(0, centre - half), k === n ? 1 : Math.min(1, centre + half)];
}

/**
 * Newcombe (1998, method 10) interval for p2 − p1 — "with the skill" minus "without".
 * Returns { delta, lo, hi, significant } or null when either arm has no runs.
 */
export function diffInterval(k1, n1, k2, n2, z = Z95) {
  const a = wilson(k1, n1, z);
  const b = wilson(k2, n2, z);
  if (!a || !b) return null;
  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const delta = p2 - p1;
  const lo = delta - Math.sqrt((p2 - b[0]) ** 2 + (a[1] - p1) ** 2);
  const hi = delta + Math.sqrt((b[1] - p2) ** 2 + (p1 - a[0]) ** 2);
  const r = (x) => Math.round(x * 1e4) / 1e4;
  return { delta: r(delta), lo: r(Math.max(-1, lo)), hi: r(Math.min(1, hi)), significant: lo > 0 || hi < 0 };
}

/** "−20 to +80pp" for display. */
export function formatInterval(ci) {
  if (!ci) return '';
  const pp = (x) => `${x > 0 ? '+' : ''}${Math.round(x * 100)}`;
  return `${pp(ci.lo)} to ${pp(ci.hi)}pp`;
}

/**
 * One-sided exact permutation test: how likely is a difference in means at least as large as
 * mean(b) − mean(a), if which arm a run came from did not matter? Enumerates every split when that
 * is cheap (3 vs 3 is 20 splits), else 20,000 random ones with a fixed seed. Null when an arm is
 * empty. At 3 vs 3 the smallest possible p is 0.05 — complete separation — so "significant at 0.05"
 * there means every run in one arm beat every run in the other.
 */
export function permutationP(a, b, { maxExact = 200000, samples = 20000 } = {}) {
  const x = (a || []).filter((v) => typeof v === 'number');
  const y = (b || []).filter((v) => typeof v === 'number');
  if (!x.length || !y.length) return null;
  const all = [...x, ...y];
  const n = all.length;
  const k = y.length;
  const total = all.reduce((s, v) => s + v, 0);
  const observed = y.reduce((s, v) => s + v, 0) / k - x.reduce((s, v) => s + v, 0) / x.length;
  const stat = (sumY) => sumY / k - (total - sumY) / (n - k);
  const EPS = 1e-12;
  let combos = 1;
  for (let i = 0; i < k; i++) combos = (combos * (n - i)) / (i + 1);
  let hits = 0;
  let count = 0;
  if (combos <= maxExact) {
    const rec = (start, left, sum) => {
      if (left === 0) { count += 1; if (stat(sum) >= observed - EPS) hits += 1; return; }
      for (let i = start; i <= n - left; i++) rec(i + 1, left - 1, sum + all[i]);
    };
    rec(0, k, 0);
  } else {
    let seed = 0x9e3779b9;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    for (let s = 0; s < samples; s++) {
      const idx = [...all.keys()];
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
      const sum = idx.slice(0, k).reduce((acc, i) => acc + all[i], 0);
      count += 1; if (stat(sum) >= observed - EPS) hits += 1;
    }
  }
  return hits / count;
}
