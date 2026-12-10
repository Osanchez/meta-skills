/**
 * label-metrics.mjs — everything the labels currently say, computed in one place.
 *
 * WHY THIS IS A LIBRARY AND NOT A BENCH SCRIPT. The numbers a labeller is shown while labelling and
 * the numbers the CLI prints afterwards must be the SAME numbers. Two implementations of "what do
 * the labels say" would drift, and the one that drifts is always the one nobody re-reads — which in
 * this pipeline is the one on screen while a person is making the decisions the other one reports.
 * Same argument `motif-worklist.mjs` already makes for pair selection.
 *
 * Every rate here can come back `null`. That is deliberate and load-bearing: an undefined rate must
 * never render as `0.000`, because "we have no evidence" and "we measured zero" are opposite
 * findings and the second one is a verdict. Callers render `null` as `unmeasured`.
 *
 * Free and deterministic — no agent, no model, no network.
 */

import {
  similarityDetail, coverageFloor, facetWeights, areaIdfIndex, SIMILARITY_THRESHOLD,
} from './cluster-intent.mjs';
import { BLOB_STRATEGIES } from './blob-guard.mjs';
import { signatureOf, signaturesMatch } from './procedure-signature.mjs';
import { identityEvaluable } from './motif-worklist.mjs';
import {
  partitionLabels, scoreAgainstLabels, isProxyLabeller, FACET_FINGERPRINT,
  isQuotable, QUOTABLE_EVIDENCE, evidenceOf,
} from './motif-labels.mjs';

/** The auto-draft go line, from the steering doc: >=70% precision against HUMAN labels at n>=20. */
export const GO_LINE = { minHumanLabels: 20, minPrecision: 0.70 };

/**
 * AUC — the probability the measure ranks a `same` pair above a not-same pair. 0.5 is a coin flip.
 *
 * Used instead of precision-at-a-threshold because it scores a measure WITHOUT first having to pick
 * that measure's bar, which is the thing there is least evidence for. Ties count a half, which is
 * what makes a measure that returns one constant score exactly 0.5 rather than accidentally 0 or 1.
 */
export function aucOf(scored) {
  const pos = scored.filter((r) => r.same).map((r) => r.score);
  const neg = scored.filter((r) => !r.same).map((r) => r.score);
  if (!pos.length || !neg.length) return { auc: null, pos: pos.length, neg: neg.length };
  let wins = 0;
  for (const x of pos) for (const y of neg) wins += x > y ? 1 : x === y ? 0.5 : 0;
  return { auc: wins / (pos.length * neg.length), pos: pos.length, neg: neg.length };
}

/**
 * How to read ONE continuous number out of each cohesion strategy's verdict.
 *
 * They measure different things and report different fields, so higher must be made to mean "more
 * cohesive" here, beside the strategy it belongs to, rather than inside the AUC routine. A p-value
 * runs the other way and is flipped.
 *
 * THESE CHOICES ARE NOT THE RESEARCH'S. See `strategyReconciliation` below.
 */
export const STRATEGY_SCORE = {
  containment: (v) => v.measured?.min,
  'fisher-surprise': (v) => (v.measured?.worstP === undefined ? undefined : 1 - v.measured.worstP),
  'null-percentile': (v) => v.measured?.percentile,
  absolute: (v) => (v.measured?.jaccard === undefined ? undefined
    : Math.max(v.measured.jaccard, v.measured.overlap ?? 0)),
};

/**
 * The standing caveat on the strategy block, returned as data so the CLI and the UI state it
 * identically and neither can quietly drop it.
 *
 * The AUCs quoted in `blob-guard.mjs` and in the Settings help came from a one-off research script
 * that scored whole CLUSTERS. A labelled pair is a 2-member cluster — degenerate for containment's
 * min-aggregation, and the thinnest possible sample for fisher-surprise's hypergeometric tail — so
 * these figures are measured at a different grain by extractors the research never checked.
 */
export const strategyReconciliation = () => ({
  status: 'UNCALIBRATED',
  documented: { containment: 0.832, 'fisher-surprise': 0.845, 'null-percentile': 'documented failure' },
  why: 'The documented AUCs were measured at CLUSTER grain by docs/cohesion-research.md. A labelled '
    + 'pair is a 2-member cluster, which is degenerate for containment (min over one pair IS that '
    + 'pair) and gives fisher-surprise its smallest possible sample. STRATEGY_SCORE also picks one '
    + 'field per strategy to rank on, and those choices are this module\'s, not the research\'s. '
    + 'Keep quoting the documented figures for cluster-grain behaviour until someone reconciles the '
    + 'two. The similarity block is unaffected — it is pairwise by construction, which is its grain.',
});

/**
 * Everything the labels say, right now.
 *
 * @param {object} opts
 * @param {Array} opts.pairs        the label records (`store.pairs`)
 * @param {(id: string) => object|undefined} opts.resolve  motif id → window
 * @param {Array} opts.windowPool   every window, for the strategies' document-frequency stoplist
 * @param {object} [opts.config]    resolves weights and the coverage floor
 * @param {number} [opts.threshold]
 * @param {boolean} [opts.includeStrategies] the strategy block is the expensive half; the labelling
 *   tab asks for it only when a reader opens that panel.
 */
export function labelMetrics({
  pairs = [], resolve, windowPool = [], config = {},
  threshold = SIMILARITY_THRESHOLD, includeStrategies = true,
} = {}) {
  const weights = facetWeights(config);
  const floor = coverageFloor(config);
  // The same index the clusterer builds, from the same population. Scoring a label against a
  // different df than the pipeline uses would report a number nothing acts on.
  const areaIdf = areaIdfIndex(windowPool);

  const resolved = [];
  const unresolvable = [];
  for (const p of pairs) {
    const a = resolve(p.a); const b = resolve(p.b);
    if (!a || !b) { unresolvable.push(p); continue; }
    resolved.push({
      p, a, b,
      same: p.label === 'same',
      human: !isProxyLabeller(p.by),
      stale: p.facets !== FACET_FINGERPRINT,
      quotable: isQuotable(p),
    });
  }

  // EVERY RATE BELOW IS COMPUTED ON QUOTABLE LABELS ONLY, and this is the whole point of the split.
  //
  // Before it, the panel reported `AUC 0.661 · precision 28.6% · hold-out 15.4%` while, three lines
  // above, listing `stale (different facet fingerprint): 54` — it counted the labels it knew were
  // unusable and then computed from them anyway. Of the 63 on disk, 54 were recorded against a
  // different facet fingerprint and the remaining 9 were made on the pair screen, whose card showed
  // the subject of the work while asking about its shape. Every input was invalid, for one of two
  // different reasons, and the output read as a measurement.
  //
  // A rate over an empty set comes back `null`, which callers render as `unmeasured` — never 0.000.
  // "We have no evidence" and "we measured zero" are opposite findings and only the second is a
  // verdict, and this pipeline exists because that distinction keeps getting lost.
  const quotable = resolved.filter((r) => r.quotable);
  const quotablePairs = quotable.map((r) => r.p);

  const byVerdict = {};
  for (const p of pairs) byVerdict[p.label] = (byVerdict[p.label] || 0) + 1;
  const humans = resolved.filter((r) => r.human);
  const counts = {
    total: pairs.length,
    resolvable: resolved.length,
    // A label naming a window this corpus no longer produces is EXCLUDED, never deleted — a set
    // that silently shrank is indistinguishable from a capture that stopped working.
    unresolvable: unresolvable.length,
    human: humans.length,
    proxy: resolved.length - humans.length,
    stale: resolved.filter((r) => r.stale).length,
    byVerdict,
    fingerprint: FACET_FINGERPRINT,
    // What is actually being measured, and what was set aside to get there. Reported as counts
    // beside every figure so the exclusion is visible rather than implied — a smaller n that nobody
    // is told about is how a stale result survives a correction.
    quotable: quotable.length,
    quotableHuman: quotable.filter((r) => r.human).length,
    excluded: {
      staleFacets: resolved.filter((r) => r.stale).length,
      staleEvidence: resolved.filter((r) => !r.stale && !r.quotable).length,
      evidenceVersions: [...new Set(resolved.filter((r) => !r.quotable).map((r) => evidenceOf(r.p)))],
      quotableEvidence: QUOTABLE_EVIDENCE,
    },
  };

  const quotableHumans = quotable.filter((r) => r.human);
  const scoreOf = (r) => similarityDetail(r.a, r.b, { weights, coverageFloor: floor, areaIdf }).score;
  const byId = new Map(resolved.map((r) => [`${r.p.a}|${r.p.b}`, r]));
  const scoreOfLabel = (p) => {
    const r = byId.get(`${p.a}|${p.b}`);
    return r ? scoreOf(r) : 0;
  };

  const split = partitionLabels(quotablePairs, resolve);
  const scored = quotable.map((r) => ({ same: r.same, score: scoreOf(r) }));
  const hasContrast = scored.some((s) => s.same) && scored.some((s) => !s.same);

  const similarity = {
    threshold,
    coverageFloor: floor,
    auc: hasContrast ? aucOf(scored).auc : null,
    all: quotablePairs.length ? scoreAgainstLabels(quotablePairs, scoreOfLabel, threshold) : null,
    holdout: split.holdout.length ? scoreAgainstLabels(split.holdout, scoreOfLabel, threshold) : null,
    holdoutProxyCount: split.holdout.filter((p) => isProxyLabeller(p.by)).length,
    train: split.train.length,
    leaked: split.leaked.length,
    // HUMAN AND QUOTABLE. The go line reads this, so it must not be satisfiable by nine verdicts
    // formed on a screen that could not show the procedure.
    humanOnly: quotableHumans.length
      ? scoreAgainstLabels(quotableHumans.map((r) => r.p), scoreOfLabel, threshold) : null,
    humanAuc: (() => {
      const hs = quotableHumans.map((r) => ({ same: r.same, score: scoreOf(r) }));
      return hs.some((x) => x.same) && hs.some((x) => !x.same) ? aucOf(hs).auc : null;
    })(),
  };

  // Identity is DISCRETE, so it has no AUC — only a rate, and only on the pairs where its clauses
  // can fire at all. A 0% over pairs it cannot evaluate reads as "the rule fails" when it means
  // "this set cannot test it", which is why `evaluable` is reported beside every figure.
  const identityRows = quotable.map((r) => {
    let sa; let sb; let verdict = null; let canFire = false;
    try {
      sa = signatureOf(r.a); sb = signatureOf(r.b);
      verdict = signaturesMatch(sa, sb);
      canFire = identityEvaluable(sa, sb);
    } catch { /* a window the signature layer cannot describe is simply not evaluable */ }
    return { ...r, verdict, canFire };
  });
  const evaluableRows = identityRows.filter((r) => r.canFire);
  const fired = new Map(identityRows.map((r) => [r.p, r.verdict?.ok ? 1 : 0]));
  const identity = {
    evaluable: evaluableRows.length,
    of: identityRows.length,
    all: scoreAgainstLabels(identityRows.map((r) => r.p), (p) => fired.get(p) ?? 0, 1),
    // The honest denominator. A rate over pairs the rule cannot evaluate reads as "the rule fails"
    // when it means "this set cannot test it".
    onEvaluable: evaluableRows.length
      ? scoreAgainstLabels(evaluableRows.map((r) => r.p), (p) => fired.get(p) ?? 0, 1) : null,
    sameInEvaluable: evaluableRows.filter((r) => r.same).length,
    byClause: identityRows.filter((r) => r.verdict?.ok).reduce((acc, r) => {
      const k = `${r.verdict.clause}/${r.p.label}`;
      return { ...acc, [k]: (acc[k] || 0) + 1 };
    }, {}),
  };

  let strategies = null;
  if (includeStrategies && hasContrast) {
    strategies = Object.entries(BLOB_STRATEGIES).map(([name, strategy]) => {
      const rows = []; let unmeasured = 0;
      for (const r of quotable) {
        let v;
        try { v = strategy.fn([r.a, r.b], { config, windowPool }); } catch { unmeasured += 1; continue; }
        const score = STRATEGY_SCORE[name]?.(v);
        if (score === undefined || Number.isNaN(score)) { unmeasured += 1; continue; }
        rows.push({ same: r.same, score });
      }
      const { auc, pos, neg } = aucOf(rows);
      return { name, label: strategy.label ?? name, auc, scored: rows.length, pos, neg, unmeasured };
    });
  }

  const goLine = {
    ...GO_LINE,
    // Quotable human labels, not every human label. Counting the nine made on the old pair screen
    // would let the auto-draft flag be flipped by verdicts about subject matter.
    humanLabels: quotableHumans.length,
    humanLabelsExcluded: humans.length - quotableHumans.length,
    precision: similarity.humanOnly?.precision ?? null,
    met: quotableHumans.length >= GO_LINE.minHumanLabels
      && (similarity.humanOnly?.precision ?? 0) >= GO_LINE.minPrecision,
    // The single most important caveat in this module. Every figure above is an UPPER BOUND while
    // the set is proxy-only: the labelling model read the same windows these measures are computed
    // from, so part of any agreement is two readers of one document agreeing with each other.
    proxyOnly: humans.length === 0,
  };

  return {
    counts, similarity, identity, strategies,
    reconciliation: strategies ? strategyReconciliation() : null,
    goLine,
  };
}
