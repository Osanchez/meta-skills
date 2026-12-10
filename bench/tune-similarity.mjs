/**
 * tune-similarity.mjs — what does changing a facet weight actually DO to the live corpus?
 *
 *   npm run ms:tune                                # current weights: distribution + clusters
 *   npm run ms:tune -- --set area=0.30,repos=0.00  # override, and show the DELTA vs current
 *   npm run ms:tune -- --facets                    # per-facet: is this facet earning its weight?
 *
 * The weights in `cluster-intent.mjs` are a JUDGEMENT, stated as one. This tool exists so that
 * revising that judgement is not guesswork: it re-scores the same pair list under two weight
 * vectors and prints what moved. A weight change is only judgeable by what it moves.
 *
 * **What a score here is NOT.** It is not what the unattended path gates on. `auto-draft-policy.mjs`
 * requires the DISCRETE identity rule (`procedure-signature.mjs`); the similarity score is admitted
 * only as an optional floor and that floor is `null` by default, because measured on 26 held-out
 * labelled pairs the score reaches 31.6% precision at its own threshold and is at chance in the
 * band around it. So: tuning these weights changes what CLUSTERS and what RANKS. It does not tune
 * your way to an authoring decision, and nobody should read a better-looking distribution here as
 * evidence that a draft is more likely to be right. The honest use is "these two windows are now
 * grouped and those two are not — go look at them".
 *
 * **Read-only, and completely.** It never writes config and never writes state. The output is for a
 * human who then edits `clustering.similarity.weights` in `.ai-shared/metaskills/config.default.json`
 * (or the UI-editable override that deep-merges over it) by hand.
 *
 * Deterministic: same corpus + same weights = same bytes out. No timestamps, no sampling, no model.
 *
 * ── how it scores ────────────────────────────────────────────────────────────────────────────────
 * `motifSimilarity()` takes no weights argument, so a weighted run cannot go through it. This file
 * reconstructs it from its two published parts — `similarity(a, b, { weights })` plus the declared
 * `FAMILY_BONUS`, and the documented same-session prompt-terms drop — and then CHECKS the
 * reconstruction against `motifSimilarity()` on every pair at the default weights before printing
 * anything. A silent divergence between this tool's model of the metric and the real one is exactly
 * the bug class this pipeline keeps producing, so it is measured rather than assumed; if it ever
 * fails, the run says so loudly and its numbers describe this file, not the clusterer.
 */

import { loadMotifCorpus } from '../lib/motif-worklist.mjs';
import {
  similarity, facetWeights, FACET_WEIGHTS, SIMILARITY_THRESHOLD, blockingKeys,
} from '../lib/cluster-intent.mjs';
import {
  motifSimilarity, supportOf, FAMILY_BONUS, MIN_MOTIF_SUPPORT, PREFERRED_MOTIF_SUPPORT,
} from '../lib/cluster-motif.mjs';
import { agglomerateCompleteLinkage, blockPairs } from '../lib/linkage.mjs';
import { getConfig } from '../lib/config.mjs';

const FACETS = Object.keys(FACET_WEIGHTS);
/** The thresholds a reader is choosing between. 0.27 is the frozen one; the rest are the candidates
 *  a reweighting is usually reaching for. Fixed, so two runs are comparable. */
const REPORT_THRESHOLDS = [0.27, 0.35, 0.42, 0.50];
const QUANTILES = [0.50, 0.75, 0.90, 0.95, 0.99];
const MOVERS_SHOWN = 10;

const n3 = (x) => x.toFixed(3);
const pct = (x, of) => (of ? `${((x / of) * 100).toFixed(1)}%` : 'n/a');

// ── args ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * `--set k=v,k=v`. An unknown key is a hard error, never a shrug.
 *
 * `facetWeights()` ignores keys nothing computes, which is right for a config file that may be
 * ahead of the code. It is wrong here: a typo'd facet name would produce a run reporting "no
 * change", and a confident no-change is indistinguishable from a working no-op — the failure this
 * repo has now shipped four times.
 */
function parseSet(spec) {
  const out = {};
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [key, raw] = part.split('=').map((s) => s.trim());
    if (!FACETS.includes(key)) {
      throw new Error(`--set: "${key}" is not a facet. Known facets: ${FACETS.join(', ')}`);
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`--set: ${key}=${raw} is not a non-negative number`);
    }
    out[key] = value;
  }
  if (!Object.keys(out).length) throw new Error('--set: nothing to set');
  return out;
}

function parseArgs(argv) {
  const opts = { set: null, facets: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--facets') opts.facets = true;
    else if (a === '--set') opts.set = { ...(opts.set || {}), ...parseSet(argv[++i] ?? '') };
    else if (a.startsWith('--set=')) opts.set = { ...(opts.set || {}), ...parseSet(a.slice(6)) };
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  // Refused rather than silently resolved. `--set --facets` has an obvious reading (per-facet
  // analysis under the override) and an equally obvious one (the delta), and picking one quietly
  // would hand back a report answering a question the caller did not ask.
  if (opts.set && opts.facets) {
    throw new Error('--set and --facets answer different questions; run them separately');
  }
  return opts;
}

// ── weights ──────────────────────────────────────────────────────────────────────────────────────

function printWeights(label, weights, { against = null, advice = 'Fix the config.' } = {}) {
  const sum = FACETS.reduce((s, k) => s + weights[k], 0);
  const cells = FACETS.map((k) => {
    const changed = against && Math.abs(weights[k] - against[k]) > 1e-12;
    return `${k}=${n3(weights[k])}${changed ? '*' : ''}`;
  });
  console.log(`${label}: ${cells.join(' ')}`);
  // The sum is not load-bearing for CORRECTNESS — `similarity` renormalises over whatever facets
  // are present, so scaling every weight by 2 changes nothing. It is load-bearing for READING the
  // table: a set summing to 1.13 means every printed weight overstates its own share, and silently
  // renormalising it here would hide a config the author got wrong.
  if (Math.abs(sum - 1) > 5e-4) {
    console.log(`  !! WEIGHTS SUM TO ${n3(sum)}, NOT 1.00. similarity() renormalises, so the`);
    console.log('  !! clustering is unaffected — but every weight above is a share of the wrong');
    console.log(`  !! total, and the declared table is meant to sum to 1. ${advice}`);
  } else {
    console.log(`  sum ${n3(sum)}`);
  }
}

// ── the pair list, built once ────────────────────────────────────────────────────────────────────

/**
 * Every motif pair, scored on demand under any weight vector.
 *
 * Built ONCE and re-scored, rather than re-derived per weight set: the corpus load and the
 * segmentation are the expensive half, and a `--set` run has to score the same pairs twice or the
 * delta is measuring two different pair lists.
 *
 * Same-session pairs are KEPT here even though the distribution reports only cross-session ones —
 * clustering sees them, so a cluster count computed without them would not be the live one. The
 * documented prompt-terms drop for same-session pairs is applied by pre-stripping `terms`, not by
 * branching at score time.
 */
function buildPairs(motifs) {
  const stripped = motifs.map((m) => ({ ...m, terms: new Set() }));
  const pairs = [];
  for (let i = 0; i < motifs.length; i++) {
    for (let j = i + 1; j < motifs.length; j++) {
      const a = motifs[i]; const b = motifs[j];
      const cross = a.sessionId !== b.sessionId;
      const sameFamily = Boolean(a.taskType) && a.taskType !== 'unknown' && a.taskType === b.taskType;
      const sharedSurface = (a.integrationSurface || []).some((x) => (b.integrationSurface || []).includes(x));
      pairs.push({
        i, j, cross,
        bonus: sameFamily && sharedSurface,
        a: cross ? a : stripped[i],
        b: cross ? b : stripped[j],
      });
    }
  }
  return pairs;
}

const scoreOne = (p, weights) => {
  const base = similarity(p.a, p.b, { weights });
  return p.bonus ? Math.min(1, base + FAMILY_BONUS) : base;
};

const scoreAll = (pairs, weights) => pairs.map((p) => scoreOne(p, weights));

/**
 * Does this file's reconstruction reproduce the real metric? Measured, every run, before anything
 * is printed. Returns the largest disagreement found.
 */
function reconstructionDrift(pairs, motifs) {
  let worst = 0;
  for (const p of pairs) {
    const d = Math.abs(scoreOne(p, FACET_WEIGHTS) - motifSimilarity(motifs[p.i], motifs[p.j]));
    if (d > worst) worst = d;
  }
  return worst;
}

// ── distribution ─────────────────────────────────────────────────────────────────────────────────

/** Nearest-rank quantile over a pre-sorted ascending array. */
function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const rank = Math.max(1, Math.ceil(q * sorted.length));
  return sorted[rank - 1];
}

function distribution(scores) {
  const sorted = [...scores].sort((a, b) => a - b);
  return {
    n: sorted.length,
    quantiles: QUANTILES.map((q) => [q, quantile(sorted, q)]),
    max: sorted[sorted.length - 1] ?? 0,
    mean: sorted.reduce((s, x) => s + x, 0) / (sorted.length || 1),
  };
}

function printDistribution(dist, scores) {
  console.log(`  ${dist.quantiles.map(([q, v]) => `p${Math.round(q * 100)} ${n3(v)}`).join('  ')}`
    + `  max ${n3(dist.max)}  mean ${n3(dist.mean)}`);
  for (const t of REPORT_THRESHOLDS) {
    const above = scores.filter((s) => s >= t).length;
    console.log(`  >= ${t.toFixed(2)}: ${String(above).padStart(5)} pair(s)  ${pct(above, dist.n)}`);
  }
}

// ── clustering ───────────────────────────────────────────────────────────────────────────────────

/**
 * Cluster exactly as `detectMotifClusters` does — complete linkage over BLOCKED candidate pairs,
 * everything else scored 0 — so the count printed here is the count that detector would report.
 *
 * Support is DISTINCT SESSIONS, never window count; `supportOf` is imported rather than
 * reimplemented so the two cannot drift on that.
 */
function clusterStats(motifs, pairs, scores, threshold) {
  const candidates = blockPairs(motifs, blockingKeys);
  const byKey = new Map();
  pairs.forEach((p, idx) => {
    const key = `${p.i}:${p.j}`;
    if (candidates.has(key)) byKey.set(key, scores[idx]);
  });
  const pairScore = (i, j) => byKey.get(i < j ? `${i}:${j}` : `${j}:${i}`) ?? 0;

  const groups = agglomerateCompleteLinkage(motifs.length, pairScore, threshold);
  const multi = groups.filter((g) => g.length > 1).map((g) => supportOf(g.map((i) => motifs[i])));
  const hist = new Map();
  for (const s of multi) hist.set(s.support, (hist.get(s.support) || 0) + 1);
  return {
    groups: groups.length,
    multiWindow: multi.length,
    hist: [...hist.entries()].sort((a, b) => a[0] - b[0]),
    meetsSupport: multi.filter((s) => s.support >= MIN_MOTIF_SUPPORT).length,
    meetsPreferred: multi.filter((s) => s.support >= PREFERRED_MOTIF_SUPPORT).length,
    largest: multi.reduce((m, s) => Math.max(m, s.motifCount), 0),
  };
}

function printClusters(stats, threshold) {
  console.log(`clusters at threshold ${threshold} (complete linkage over blocked candidate pairs):`);
  // `stats.groups` is the number detectMotifClusters reports — singletons included. Printed so a
  // reader can tie this run to `npm run ms:autodraft:dryrun` and see the two agree.
  console.log(`  ${stats.groups} cluster(s) total: ${stats.multiWindow} multi-window · `
    + `${stats.groups - stats.multiWindow} singleton window(s) · largest ${stats.largest} window(s)`);
  console.log(`  support (DISTINCT SESSIONS, not windows): `
    + `${stats.hist.map(([k, v]) => `${k}→${v}`).join(' · ') || 'none'}`);
  console.log(`  >= ${MIN_MOTIF_SUPPORT} sessions: ${stats.meetsSupport} · `
    + `>= ${PREFERRED_MOTIF_SUPPORT} sessions: ${stats.meetsPreferred}`);
}

// ── modes ────────────────────────────────────────────────────────────────────────────────────────

function runDefault({ motifs, pairs, weights, threshold }) {
  const scores = scoreAll(pairs, weights);
  const cross = pairs.map((p, i) => (p.cross ? scores[i] : null)).filter((s) => s !== null);

  console.log(`\ncross-session pair distribution (n=${cross.length}):`);
  printDistribution(distribution(cross), cross);
  console.log('');
  printClusters(clusterStats(motifs, pairs, scores, threshold), threshold);
}

/**
 * Two weight sets over ONE pair list, and what moved between them.
 *
 * The counts that matter are the CROSSINGS, not the distribution shift: a reweighting that lifts
 * every score by 0.02 has changed nothing anybody clusters on, and one that moves twelve pairs
 * across 0.27 has changed the corpus. Both are printed, in that order of prominence.
 */
function runSet({ motifs, pairs, weights, override, threshold }) {
  // An override identical to the current weights is worth saying out loud. Otherwise the run
  // prints a flawless zero delta, which reads as "this change is safe" rather than "you did not
  // change anything" — the same confident-no-op this file's other guards exist to refuse.
  const identical = FACETS.every((k) => Math.abs(override[k] - weights[k]) <= 1e-12);
  if (identical) {
    console.log('\n!! THE OVERRIDE IS THE CURRENT WEIGHT SET. Every delta below is zero because');
    console.log('!! nothing was changed, not because the change was harmless.');
  }
  const before = scoreAll(pairs, weights);
  const after = scoreAll(pairs, override);

  const crossIdx = pairs.map((p, i) => (p.cross ? i : -1)).filter((i) => i >= 0);
  const cb = crossIdx.map((i) => before[i]);
  const ca = crossIdx.map((i) => after[i]);

  console.log(`\ncross-session pair distribution (n=${cb.length}) — BEFORE:`);
  printDistribution(distribution(cb), cb);
  console.log(`\ncross-session pair distribution (n=${ca.length}) — AFTER:`);
  printDistribution(distribution(ca), ca);

  const into = crossIdx.filter((i) => before[i] < threshold && after[i] >= threshold);
  const outOf = crossIdx.filter((i) => before[i] >= threshold && after[i] < threshold);
  const wasAbove = crossIdx.filter((i) => before[i] >= threshold).length;
  console.log(`\ncrossings at ${threshold} (cross-session pairs):`);
  console.log(`  INTO   (below → at/above): ${into.length}`);
  console.log(`  OUT OF (at/above → below): ${outOf.length}`);
  console.log(`  net ${wasAbove} → ${wasAbove + into.length - outOf.length} pair(s) at/above the threshold`);
  if (!into.length && !outOf.length && !identical) {
    console.log('  NOTHING CROSSED. The weights moved and no pair changed side — this reweighting');
    console.log('  is invisible to the clusterer at this threshold. That is a result, not a no-op:');
    console.log('  check the movers below to confirm the scores moved at all.');
  }

  // Deterministic ordering: magnitude, then the motif ids. Two runs must print the same ten.
  const movers = crossIdx
    .map((i) => ({ i, delta: after[i] - before[i] }))
    .filter((m) => Math.abs(m.delta) > 1e-9)
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta)
      || motifs[pairs[x.i].i].motifId.localeCompare(motifs[pairs[y.i].i].motifId)
      || motifs[pairs[x.i].j].motifId.localeCompare(motifs[pairs[y.i].j].motifId))
    .slice(0, MOVERS_SHOWN);

  const movedAtAll = crossIdx.filter((i) => Math.abs(after[i] - before[i]) > 1e-9).length;
  console.log(`\n${movedAtAll} of ${crossIdx.length} cross-session pair(s) moved at all `
    + `(${pct(movedAtAll, crossIdx.length)}). Largest ${movers.length}:`);
  for (const m of movers) {
    const p = pairs[m.i];
    const crossed = (before[m.i] >= threshold) !== (after[m.i] >= threshold)
      ? (after[m.i] >= threshold ? '  CROSSED IN' : '  CROSSED OUT') : '';
    console.log(`  ${n3(before[m.i])} → ${n3(after[m.i])}  (${m.delta >= 0 ? '+' : ''}${n3(m.delta)})`
      + `${crossed}`);
    console.log(`     ${motifs[p.i].motifId}  ${motifs[p.i].repoName} · ${motifs[p.i].writeBucket}`);
    console.log(`     ${motifs[p.j].motifId}  ${motifs[p.j].repoName} · ${motifs[p.j].writeBucket}`);
  }
  if (!movers.length && !identical) {
    console.log('  NO PAIR MOVED BY MORE THAN 1e-9, and the override is NOT the current weight set.');
    console.log('  Every facet you changed must be absent from every pair — `--facets` says which.');
  }

  const cBefore = clusterStats(motifs, pairs, before, threshold);
  const cAfter = clusterStats(motifs, pairs, after, threshold);
  console.log(`\nclusters at ${threshold}: ${cBefore.multiWindow} → ${cAfter.multiWindow} multi-window · `
    + `>= ${MIN_MOTIF_SUPPORT} sessions ${cBefore.meetsSupport} → ${cAfter.meetsSupport} · `
    + `>= ${PREFERRED_MOTIF_SUPPORT} sessions ${cBefore.meetsPreferred} → ${cAfter.meetsPreferred}`);
  console.log(`support histogram: ${cBefore.hist.map(([k, v]) => `${k}→${v}`).join(' · ') || 'none'}`
    + `   ⇒   ${cAfter.hist.map(([k, v]) => `${k}→${v}`).join(' · ') || 'none'}`);
}

/**
 * Per-facet: is it doing anything?
 *
 * Three measurements, none of them a re-implementation of `similarity`'s internals — every number
 * below comes from CALLING it with a narrowed weight vector, which is why they stay true if the
 * facet definitions change:
 *
 *  - **content on both sides** — `similarity(x, x, { [facet]: 1 })` is 1 when window `x` has
 *    something for that facet and 0 when it does not, because every facet metric here is a
 *    self-similarity of 1 on a non-empty input. A facet with content on 3% of pairs is not earning
 *    its weight regardless of the number assigned to it.
 *  - **mean value when present** — the facet scored ALONE on those pairs. High presence with a mean
 *    near zero means the facet is present and always disagreeing, which is information; high
 *    presence with a mean near one means it agrees with everything, which is not.
 *  - **mean |Δ| if dropped** — the whole score recomputed with this facet's weight set to 0, which
 *    is the only honest measure of its effect: it includes the renormalisation. A facet can carry
 *    real weight and still move the score by nothing, if what it says matches the rest.
 *
 * `pairs flipping 0.27` is the column to read last and act on first: it is how many pairs would
 * change side if this facet were deleted outright.
 *
 * One asymmetry is inherited from `similarity` and is visible in these numbers: `sink`, `shape` and
 * `surface` are scored even when BOTH sides are empty, where the other six drop out and let the
 * rest renormalise. So a "content" count below the pair total does NOT mean those pairs ignored the
 * facet — for those three it means the pair was scored 0 on it and paid the weight anyway. The
 * `empty-but-scored` column measures that directly rather than inferring it.
 */
function runFacets({ motifs, pairs, weights, threshold }) {
  const base = scoreAll(pairs, weights);
  const crossIdx = pairs.map((p, i) => (p.cross ? i : -1)).filter((i) => i >= 0);

  // Content per window per facet — 119 × 9 probes, reused across every pair.
  const hasContent = motifs.map((m) => {
    const row = {};
    for (const f of FACETS) row[f] = similarity(m, m, { weights: { [f]: 1 } }) > 0;
    return row;
  });

  console.log(`\nper-facet analysis over ${crossIdx.length} cross-session pair(s), `
    + `threshold ${threshold}:\n`);
  console.log('  facet        weight  content-both      mean v  mean |Δ| drop  flips  empty-but-scored');

  const rows = [];
  for (const f of FACETS) {
    const isolated = { [f]: 1 };
    const ablated = { ...weights, [f]: 0 };
    let present = 0; let sumV = 0; let sumAbs = 0; let flips = 0; let emptyScored = 0;
    for (const i of crossIdx) {
      const p = pairs[i];
      const both = hasContent[p.i][f] && hasContent[p.j][f];
      const dropped = scoreOne(p, ablated);
      const delta = base[i] - dropped;
      sumAbs += Math.abs(delta);
      if ((base[i] >= threshold) !== (dropped >= threshold)) flips += 1;
      if (both) {
        present += 1;
        sumV += scoreOne({ ...p, bonus: false }, isolated);
      } else if (Math.abs(delta) > 1e-12) {
        // No content on at least one side, yet removing the facet changed the score: it was in the
        // renormalised denominator, contributing a zero and diluting everything else.
        emptyScored += 1;
      }
    }
    rows.push({ f, present, meanV: present ? sumV / present : null, meanAbs: sumAbs / crossIdx.length, flips, emptyScored });
  }

  for (const r of rows) {
    console.log(`  ${r.f.padEnd(12)} ${n3(weights[r.f])}  ${String(r.present).padStart(5)} `
      + `${pct(r.present, crossIdx.length).padStart(6)}  ${(r.meanV === null ? '  n/a' : n3(r.meanV)).padStart(6)}`
      + `  ${n3(r.meanAbs).padStart(13)}  ${String(r.flips).padStart(5)}  ${String(r.emptyScored).padStart(16)}`);
  }

  const dead = rows.filter((r) => r.present === 0);
  const inert = rows.filter((r) => r.present > 0 && r.meanAbs < 1e-9);
  if (dead.length) {
    console.log(`\n  ! ${dead.map((r) => r.f).join(', ')} — content on ZERO pairs. Either the facet is`);
    console.log('  ! genuinely absent from this corpus, or the profiler does not populate the field it');
    console.log('  ! reads. Both are worth knowing and this tool cannot tell them apart: check that');
    console.log('  ! the motif objects carry the field before concluding anything about the weight.');
  }
  if (inert.length) {
    console.log(`\n  ! ${inert.map((r) => r.f).join(', ')} — present, but removing the weight entirely`);
    console.log('  ! moves no score. The facet agrees with the rest of the vector everywhere it is');
    console.log('  ! scored; its weight is buying nothing at this corpus size.');
  }
  console.log('\n  content-both  = both windows have something for this facet (self-similarity probe)');
  console.log('  mean v        = the facet scored alone, on the pairs where both sides have content');
  console.log('  mean |Δ| drop = mean absolute change in the FULL score when this weight is set to 0');
  console.log(`  flips         = pairs that change side of ${threshold} if the facet is dropped`);
  console.log('  empty-but-sc. = pairs with no content, still in the denominator, scored 0 (see header)');
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────────

const USAGE = [
  'usage:',
  '  npm run ms:tune                          # current weights: distribution + cluster counts',
  '  npm run ms:tune -- --set area=0.30,repos=0.00   # override, show the DELTA vs current',
  '  npm run ms:tune -- --facets              # per-facet contribution analysis',
  '',
  `facets: ${FACETS.join(', ')}`,
].join('\n');

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`${err.message}\n\n${USAGE}`);
  process.exit(2);
}
if (opts.help) {
  console.log(USAGE);
  process.exit(0);
}

const config = getConfig();
const weights = facetWeights(config);
const threshold = config.clustering?.motif?.similarityThreshold ?? SIMILARITY_THRESHOLD;

const { motifs } = await loadMotifCorpus();
const pairs = buildPairs(motifs);
const sessions = new Set(motifs.map((m) => m.sessionId)).size;
const crossCount = pairs.filter((p) => p.cross).length;

console.log(`corpus: ${motifs.length} eligible window(s) from ${sessions} real successful session(s) `
  + `→ ${pairs.length} pair(s), ${crossCount} cross-session`);

const drift = reconstructionDrift(pairs, motifs);
if (drift > 1e-12) {
  console.log(`\n!! RECONSTRUCTION DRIFT ${drift.toExponential(2)} — at the DEFAULT weights this file`);
  console.log('!! does not reproduce motifSimilarity(). Every number below describes this tool, not');
  console.log('!! the clusterer. cluster-motif.mjs has grown a rule this file does not model; fix');
  console.log('!! scoreOne() before reading anything else as a measurement.');
} else {
  console.log(`reconstruction: exact against motifSimilarity() on all ${pairs.length} pair(s) `
    + 'at the default weights');
}

printWeights('weights (resolved from config)', weights);

// Does the LIVE clusterer actually read the configured weights? Measured, not assumed: if config
// has moved the weights off the declared defaults and motifSimilarity() still reproduces the
// DEFAULT-weighted score exactly, then nothing has threaded the config through to it and a config
// edit tunes this tool alone. That would be a silent no-op of exactly the shape this repo keeps
// finding, so it is checked rather than trusted.
const configMoved = FACETS.some((k) => Math.abs(weights[k] - FACET_WEIGHTS[k]) > 1e-12);
if (configMoved) {
  const sample = pairs.slice(0, Math.min(200, pairs.length));
  const honoured = sample.some((p) => Math.abs(scoreOne(p, weights) - motifSimilarity(motifs[p.i], motifs[p.j])) > 1e-9);
  console.log(honoured
    ? '  config moves the weights off the declared defaults; motifSimilarity() differs from the'
      + '\n  default-weighted score, consistent with the config reaching the live clusterer.'
    : '  !! config moves the weights off the declared defaults, but motifSimilarity() still matches'
      + '\n  !! the DEFAULT-weighted score on every sampled pair. Nothing is threading the config'
      + '\n  !! through to the live clusterer, so this config edit tunes THIS TOOL ONLY.');
}
console.log(`threshold: ${threshold} (clustering.motif.similarityThreshold)`);

if (opts.set) {
  const override = { ...weights, ...opts.set };
  printWeights('weights (--set override)     ', override, {
    against: weights,
    advice: 'Rebalance before committing it — the delta below is still valid.',
  });
  runSet({ motifs, pairs, weights, override, threshold });
} else if (opts.facets) {
  runFacets({ motifs, pairs, weights, threshold });
} else {
  runDefault({ motifs, pairs, weights, threshold });
}

console.log('\nThe score RANKS and GROUPS; it does not decide. auto-draft-policy.mjs gates on the');
console.log('discrete identity rule, with the score admitted only as an optional floor that is unset');
console.log('by default. Nothing above is evidence that a draft would be right — it is evidence about');
console.log('which windows end up in the same cluster. Edit clustering.similarity.weights by hand.');
