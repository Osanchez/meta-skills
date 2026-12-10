import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labelMetrics, aucOf, GO_LINE, STRATEGY_SCORE, strategyReconciliation } from '../lib/label-metrics.mjs';
import { BLOB_STRATEGIES } from '../lib/blob-guard.mjs';
import { FACET_FINGERPRINT } from '../lib/motif-labels.mjs';

const win = (sessionId, over = {}) => ({
  motifId: `${sessionId}#1`, sessionId, day: '2026-08-01',
  writeFiles: [], readFiles: [], writeDirs: [], verificationSink: [], integrationSurface: [],
  primaryAreas: [], changedRepos: [], tickets: [], terms: new Set(), transitions: {},
  ...over,
});

// QUOTABLE by default. `semantic-v1` was the old pair screen, whose card showed the subject of the
// work while the verdict asked about its shape; those labels are excluded from every figure now, so
// a fixture using one would assert against an empty set and pass for the wrong reason.
const label = (a, b, verdict, over = {}) => ({
  a, b, label: verdict, by: 'model:test(blind)', note: 'because', at: '2026-08-01T00:00:00.000Z',
  evidence: 'sort-v1', facets: FACET_FINGERPRINT, ...over,
});

// ─── AUC ────────────────────────────────────────────────────────────────────────────────────────

test('aucOf: a perfect ranker is 1, a reversed one is 0, a constant one is exactly 0.5', () => {
  assert.equal(aucOf([{ same: true, score: 0.9 }, { same: false, score: 0.1 }]).auc, 1);
  assert.equal(aucOf([{ same: true, score: 0.1 }, { same: false, score: 0.9 }]).auc, 0);
  // Ties count a half. Without that, a measure returning one value for everything scores 0 or 1
  // depending only on comparison order — a broken measure must read as a coin flip, not as perfect.
  assert.equal(aucOf([{ same: true, score: 0.5 }, { same: false, score: 0.5 }]).auc, 0.5);
});

test('aucOf reports null, never a number, when one class is missing', () => {
  const r = aucOf([{ same: true, score: 1 }, { same: true, score: 0 }]);
  assert.equal(r.auc, null, 'an AUC with no negatives is undefined — it must not render as 0 or 1');
});

// ─── undefined rates ────────────────────────────────────────────────────────────────────────────

/** The standing rule: "not measured" must never render as "measured and fine" — nor as
 *  "measured and bad", which a 0.0% is. Every rate in this module can come back null. */
test('an empty label set produces nulls and no invented rates', () => {
  const m = labelMetrics({ pairs: [], resolve: () => undefined, windowPool: [] });
  assert.equal(m.counts.total, 0);
  assert.equal(m.similarity.auc, null);
  assert.equal(m.similarity.holdout, null);
  assert.equal(m.similarity.humanOnly, null);
  assert.equal(m.goLine.precision, null);
  assert.equal(m.goLine.met, false);
  assert.equal(m.strategies, null, 'with no contrast there is nothing to rank, so no strategy block');
});

test('a label naming a window the corpus no longer produces is EXCLUDED and COUNTED, never dropped silently', () => {
  const a = win('s1'); const b = win('s2');
  const index = new Map([[a.motifId, a], [b.motifId, b]]);
  const m = labelMetrics({
    pairs: [label(a.motifId, b.motifId, 'same'), label('gone#4', b.motifId, 'same')],
    resolve: (id) => index.get(id),
    windowPool: [a, b],
  });
  assert.equal(m.counts.total, 2);
  assert.equal(m.counts.resolvable, 1);
  assert.equal(m.counts.unresolvable, 1, 'a set that silently shrank is indistinguishable from a capture that stopped working');
});

// ─── provenance ─────────────────────────────────────────────────────────────────────────────────

test('a proxy-only set says so, and the go line reads HUMAN labels only', () => {
  const a = win('s1'); const b = win('s2');
  const index = new Map([[a.motifId, a], [b.motifId, b]]);
  const pairs = [label(a.motifId, b.motifId, 'same'), label(a.motifId, b.motifId, 'unrelated')];
  const m = labelMetrics({ pairs, resolve: (id) => index.get(id), windowPool: [a, b] });
  assert.equal(m.counts.proxy, 2);
  assert.equal(m.counts.human, 0);
  assert.equal(m.goLine.proxyOnly, true);
  assert.equal(m.goLine.met, false, 'a proxy set can never meet the go line, whatever it scores');

  const human = labelMetrics({
    pairs: pairs.map((p) => ({ ...p, by: 'sam' })),
    resolve: (id) => index.get(id), windowPool: [a, b],
  });
  assert.equal(human.counts.human, 2);
  assert.equal(human.goLine.proxyOnly, false);
  assert.equal(human.goLine.met, false, `still below n>=${GO_LINE.minHumanLabels}`);
});

test('`related` is a NEGATIVE — folding it into `same` would inflate every figure here', () => {
  const a = win('s1'); const b = win('s2');
  const index = new Map([[a.motifId, a], [b.motifId, b]]);
  const m = labelMetrics({
    pairs: [label(a.motifId, b.motifId, 'related')],
    resolve: (id) => index.get(id), windowPool: [a, b],
  });
  assert.equal(m.counts.byVerdict.related, 1);
  assert.equal(m.similarity.all.tp + m.similarity.all.fn, 0, 'no positives: `related` is not `same`');
});

// ─── the registry cannot drift ──────────────────────────────────────────────────────────────────

/** Same guard as blob-guard.test.mjs keeps on the Settings dropdown: a strategy without an
 *  extractor is scored as UNMEASURED forever and reads as "this measure does not work". */
test('every registered blob strategy has a score extractor', () => {
  assert.deepEqual(Object.keys(STRATEGY_SCORE).sort(), Object.keys(BLOB_STRATEGIES).sort());
});

test('the strategy block always carries its reconciliation caveat', () => {
  const r = strategyReconciliation();
  assert.equal(r.status, 'UNCALIBRATED');
  assert.match(r.why, /CLUSTER grain/);
  assert.ok(r.documented.containment, 'the documented figures travel WITH the contradicting ones');
});

// ─── what may be quoted ─────────────────────────────────────────────────────────────────────────

/**
 * The panel printed `AUC 0.661 · precision 28.6% · hold-out 15.4%` three lines under
 * `stale (different facet fingerprint): 54`. It counted the labels it knew were unusable and then
 * computed from them anyway — the exact failure this whole layer exists to catch, on its own
 * dashboard.
 */
test('a label made against a different INSTRUMENT is counted and never scored', () => {
  const a = win('s1'); const b = win('s2');
  const index = new Map([[a.motifId, a], [b.motifId, b]]);
  const m = labelMetrics({
    pairs: [label(a.motifId, b.motifId, 'same', { facets: 'some-older-fingerprint' })],
    resolve: (id) => index.get(id), windowPool: [a, b],
  });
  assert.equal(m.counts.resolvable, 1, 'it is still on disk and still counted');
  assert.equal(m.counts.quotable, 0);
  assert.equal(m.counts.excluded.staleFacets, 1);
  assert.equal(m.similarity.auc, null, 'a rate over an excluded label must be unmeasured, not a number');
  assert.equal(m.similarity.all, null);
});

test('a label made against EVIDENCE that could not answer the question is excluded too', () => {
  const a = win('s1'); const b = win('s2');
  const index = new Map([[a.motifId, a], [b.motifId, b]]);
  const m = labelMetrics({
    pairs: [label(a.motifId, b.motifId, 'same', { evidence: 'semantic-v1', by: 'human' })],
    resolve: (id) => index.get(id), windowPool: [a, b],
  });
  assert.equal(m.counts.quotable, 0, 'the fingerprint is current, but the card showed the wrong thing');
  assert.equal(m.counts.excluded.staleEvidence, 1);
  assert.deepEqual(m.counts.excluded.evidenceVersions, ['semantic-v1'],
    'the reader has to be told WHICH evidence was set aside');
  assert.equal(m.similarity.auc, null);
});

test('the GO LINE cannot be met by human labels made from unusable evidence', () => {
  const wins = Array.from({ length: 30 }, (_, i) => win(`s${i}`));
  const index = new Map(wins.map((w) => [w.motifId, w]));
  const pairs = wins.slice(0, 25).map((w, i) => label(
    w.motifId, wins[(i + 1) % wins.length].motifId, i % 2 ? 'same' : 'unrelated',
    { by: 'human', evidence: 'semantic-v1' }));
  const m = labelMetrics({ pairs, resolve: (id) => index.get(id), windowPool: wins });
  assert.equal(m.goLine.humanLabels, 0, 'none of these may be counted toward the go line');
  assert.equal(m.goLine.humanLabelsExcluded, 25, 'and the reader is told how many were set aside');
  assert.equal(m.goLine.met, false, 'twenty-five verdicts about subject matter must not flip auto-draft');
});

test('a quotable human label DOES count toward the go line', () => {
  const a = win('s1'); const b = win('s2');
  const index = new Map([[a.motifId, a], [b.motifId, b]]);
  const m = labelMetrics({
    pairs: [label(a.motifId, b.motifId, 'same', { by: 'human' })],
    resolve: (id) => index.get(id), windowPool: [a, b],
  });
  assert.equal(m.counts.quotable, 1);
  assert.equal(m.goLine.humanLabels, 1);
  assert.equal(m.goLine.humanLabelsExcluded, 0);
});
