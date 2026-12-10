/**
 * calibrate-strategies.mjs — re-score every cohesion strategy AND the similarity metric against
 * whatever labels are on disk right now.
 *
 *   npm run ms:calibrate:strategies
 *
 * Free and deterministic: no agent, no model, no worktree.
 *
 * WHY THIS EXISTS. The AUCs quoted in `blob-guard.mjs` and in the Settings help text came out of a
 * one-off research script that no longer runs. Nothing recomputed them, so a labelling round
 * changed a file on disk and changed no number anywhere — the work was invisible, which is a good
 * way to stop anyone doing it.
 *
 * The arithmetic lives in `lib/label-metrics.mjs`, NOT here, because more than one caller shows the
 * same figures live while a person is labelling. Two implementations would drift, and the one that
 * drifts is always the one nobody re-reads.
 */

import { loadMotifCorpus } from '../lib/motif-worklist.mjs';
import { loadLabels } from '../lib/motif-labels.mjs';
import { labelMetrics, GO_LINE } from '../lib/label-metrics.mjs';
import { getConfig } from '../lib/config.mjs';

/** An undefined rate must never render as `0.0%` — the two are opposite findings. */
const pct = (x) => (x === null || x === undefined || Number.isNaN(x) ? 'unmeasured' : `${(100 * x).toFixed(1)}%`);
const num = (x) => (x === null || x === undefined || Number.isNaN(x) ? '  n/a' : x.toFixed(3));

const config = getConfig();
const { motifs, index } = await loadMotifCorpus();
const store = loadLabels();
const m = labelMetrics({
  pairs: store.pairs || [],
  resolve: (id) => index.get(id),
  windowPool: motifs,
  config,
});

const c = m.counts;
console.log(`labels on disk: ${c.total} · resolvable ${c.resolvable} · HUMAN ${c.human} · proxy ${c.proxy}`);
if (c.unresolvable) {
  console.log(`  ${c.unresolvable} label(s) name a window this corpus no longer produces — excluded, not deleted`);
}
console.log(`  verdicts: ${Object.entries(c.byVerdict).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
console.log(`facet fingerprint: ${c.fingerprint}`);
if (c.stale) {
  console.log(`  ${c.stale} label(s) were made under a DIFFERENT fingerprint and are scored below`);
  console.log('  anyway — read them as indicative, not as calibration.');
}

const s = m.similarity;
console.log(`\nSIMILARITY METRIC  (coverage floor ${s.coverageFloor}, threshold ${s.threshold})`);
console.log(`  AUC ${num(s.auc)}   — probability it ranks a \`same\` pair above a not-same one; 0.5 is a coin flip`);
console.log(`  at the threshold, all ${s.all.n}: precision ${pct(s.all.precision)}  recall ${pct(s.all.recall)}`
  + `  (tp ${s.all.tp} fp ${s.all.fp} fn ${s.all.fn} tn ${s.all.tn})`);
if (s.holdout) {
  console.log(`  HOLD-OUT (n=${s.holdout.n}): precision ${pct(s.holdout.precision)}  recall ${pct(s.holdout.recall)}`
    + `  (tp ${s.holdout.tp} fp ${s.holdout.fp} fn ${s.holdout.fn} tn ${s.holdout.tn})`);
  if (s.holdoutProxyCount) {
    console.log(`    ! ${s.holdoutProxyCount} of ${s.holdout.n} hold-out label(s) are PROXY labels — provisional, not the calibration`);
  }
}
console.log(`  split: ${s.train} train · ${s.holdout?.n ?? 0} hold-out · ${s.leaked} discarded as a split leak`);

const id = m.identity;
console.log(`\nIDENTITY RULE (discrete — a rate, never an AUC)`);
console.log(`  evaluable on ${id.evaluable}/${id.of} pair(s) — it needs a discriminating runner or an`);
console.log('  external surface on BOTH sides to fire at all. A rate over pairs it cannot evaluate');
console.log('  reads as "the rule fails" when it means "this set cannot test it".');
if (id.onEvaluable) {
  console.log(`  on those ${id.evaluable} (${id.sameInEvaluable} labelled same): precision ${pct(id.onEvaluable.precision)}`
    + `  recall ${pct(id.onEvaluable.recall)}  (tp ${id.onEvaluable.tp} fp ${id.onEvaluable.fp} fn ${id.onEvaluable.fn})`);
}
const clauses = Object.entries(id.byClause);
if (clauses.length) console.log(`  fired by clause/label: ${clauses.map(([k, v]) => `${k} ${v}`).join(' · ')}`);

if (m.strategies) {
  console.log('\nCOHESION STRATEGIES  (scored as 2-member clusters — one labelled pair each)');
  for (const st of m.strategies) {
    console.log(`  ${st.name.padEnd(18)} AUC ${num(st.auc)}   on ${st.scored}/${c.resolvable} pair(s)`
      + ` (${st.pos} same / ${st.neg} other)${st.unmeasured ? ` · ${st.unmeasured} UNMEASURED` : ''}`);
  }
  const r = m.reconciliation;
  console.log(`\nRECONCILIATION with docs/cohesion-research.md — ${r.status}`);
  console.log(`  documented: ${Object.entries(r.documented).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  for (const line of r.why.match(/.{1,86}(\s|$)/g)) console.log(`  ${line.trim()}`);
}

const g = m.goLine;
console.log('\nGO LINE for unattended auto-draft');
console.log(`  needs: >= ${g.minPrecision * 100}% precision against HUMAN labels at n >= ${g.minHumanLabels}`);
console.log(`  have:  ${g.humanLabels} human label(s), precision ${pct(g.precision)} — ${g.met ? 'MET' : 'NOT MET'}`);
if (g.proxyOnly) {
  console.log('\n! EVERY label above is a PROXY label — a model that read the same windows these');
  console.log('  measures are computed from. Every figure here is an UPPER BOUND, not a measurement:');
  console.log('  part of any agreement is two readers of one document agreeing with each other.');
  console.log('  Label with `node bench/calibrate-motifs.mjs label <a> <b> <verdict> --by <your-name>`');
  console.log('  to produce numbers that');
  console.log('  can settle something.');
} else if (g.humanLabels < GO_LINE.minHumanLabels) {
  console.log(`\n! ${g.humanLabels} human label(s) is below n>=${GO_LINE.minHumanLabels}. Report these as observations, not rates.`);
}
