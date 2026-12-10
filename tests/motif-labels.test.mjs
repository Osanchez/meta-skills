import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import {
  recordLabel, loadLabels, saveLabels, partitionLabels, scoreAgainstLabels, labelSetStatus,
  splitOf, LABELS, FACET_FINGERPRINT,
  EVIDENCE_VERSION, evidenceOf, labelsForEvidence, evidenceComparison,
  MIN_REASON_CHARS,
} from '../lib/motif-labels.mjs';
import { MOTIF_LABELS_PATH } from '../lib/paths.mjs';

/** The store is a single file in the state dir; nothing namespaces it per test. */
const wipe = () => rmSync(MOTIF_LABELS_PATH, { force: true });

/** Session ids whose side is pinned below — picked from the hash, not assumed. */
const TRAIN_SESSION = 's-1';
const HOLDOUT_SESSION = 's-2';

const motifs = {
  'm-train-1': { sessionId: TRAIN_SESSION },
  'm-train-2': { sessionId: TRAIN_SESSION },
  'm-train-other': { sessionId: 's-3' },
  'm-hold-1': { sessionId: HOLDOUT_SESSION },
  'm-hold-2': { sessionId: 'sess-b' },
};
const resolve = (id) => motifs[id];

// ─── the split ──────────────────────────────────────────────────────────────

/**
 * A split that moves is a split that can be re-rolled until the numbers look good. These ids are
 * pinned to the sides the current hash gives them, so changing how the split is computed — even to
 * something equally "random" — fails here instead of quietly reshuffling which labels the hold-out
 * was ever measured against.
 */
test('splitOf is deterministic and pinned to the same side for the same session id', () => {
  assert.equal(splitOf(TRAIN_SESSION), 'train');
  assert.equal(splitOf(HOLDOUT_SESSION), 'holdout');
  assert.equal(splitOf('s-3'), 'train');
  assert.equal(splitOf('sess-b'), 'holdout');
  for (let i = 0; i < 20; i++) {
    assert.equal(splitOf(TRAIN_SESSION), 'train', 'repeated calls must not drift');
    assert.equal(splitOf(HOLDOUT_SESSION), 'holdout');
  }
});

test('the hold-out fraction is actually applied, not decorative', () => {
  // The id that is normally hold-out lands in train when nothing is held out, and vice versa.
  assert.equal(splitOf(HOLDOUT_SESSION, 0), 'train');
  assert.equal(splitOf(TRAIN_SESSION, 1), 'holdout');
});

test('splitOf reads the SESSION, so two motifs cut from one session cannot straddle the split', () => {
  assert.equal(splitOf(resolve('m-train-1').sessionId), splitOf(resolve('m-train-2').sessionId));
});

// ─── partitioning ───────────────────────────────────────────────────────────

/**
 * The regression this file exists for. A pair whose motifs sit on opposite sides of the split is
 * training data and hold-out data at once — scoring it on either side leaks one into the other. It
 * is discarded and counted, never assigned to whichever side happens to be shorter.
 */
test('a pair straddling the split is discarded into `leaked`, never assigned to a side', () => {
  const straddling = { key: 'x', a: 'm-train-1', b: 'm-hold-1', label: 'same' };
  const { train, holdout, leaked, stale } = partitionLabels([straddling], resolve);

  assert.deepEqual(leaked, [straddling]);
  assert.deepEqual(train, []);
  assert.deepEqual(holdout, []);
  assert.deepEqual(stale, []);
});

test('same-side pairs land on their own side', () => {
  const trainPair = { key: 't', a: 'm-train-1', b: 'm-train-other', label: 'same' };
  const holdPair = { key: 'h', a: 'm-hold-1', b: 'm-hold-2', label: 'unrelated' };
  const r = partitionLabels([trainPair, holdPair], resolve);

  assert.deepEqual(r.train, [trainPair]);
  assert.deepEqual(r.holdout, [holdPair]);
  assert.equal(r.leaked.length, 0);
});

/** The corpus and the window boundaries both move. A label whose motifs no longer exist is not
 *  evidence any more — but dropping it silently would make a shrinking label set look like a
 *  label set that was never recorded. */
test('a pair naming a motif that no longer exists is reported as stale, not dropped', () => {
  const gone = { key: 'g', a: 'm-train-1', b: 'm-deleted', label: 'same' };
  const alsoGone = { key: 'g2', a: 'm-vanished', b: 'm-also-vanished', label: 'related' };
  const kept = { key: 'k', a: 'm-train-1', b: 'm-train-other', label: 'same' };
  const r = partitionLabels([gone, alsoGone, kept], resolve);

  assert.deepEqual(r.stale.map((p) => p.key), ['g', 'g2']);
  assert.deepEqual(r.train.map((p) => p.key), ['k']);
  assert.equal(r.leaked.length, 0, 'an unresolvable pair is stale, not a leak');
  assert.equal(r.train.length + r.holdout.length + r.leaked.length + r.stale.length, 3,
    'every input pair is accounted for exactly once');
});

// ─── scoring ────────────────────────────────────────────────────────────────

/**
 * `0.000 precision` says the detector fired and was always wrong. "No positive predictions" says
 * it never fired. Rendering the second as the first is the exact class of silent-no-op bug this
 * subsystem keeps finding in itself.
 */
test('precision is null, not 0, when nothing was predicted positive', () => {
  const pairs = [
    { a: 'm-train-1', b: 'm-train-2', label: 'same' },
    { a: 'm-train-1', b: 'm-train-other', label: 'unrelated' },
  ];
  const r = scoreAgainstLabels(pairs, () => 0.05, 0.27);

  assert.equal(r.tp, 0);
  assert.equal(r.fp, 0);
  assert.equal(r.precision, null, 'an undefined rate must not render as 0.000');
  assert.equal(r.f1, null, 'f1 built on an undefined precision is itself undefined');
  assert.equal(r.recall, 0, 'recall IS defined here — one same-pair was missed, and that is a real 0');
  assert.equal(r.fn, 1);
  assert.equal(r.tn, 1);
  assert.equal(r.n, 2);
});

test('recall is null when no pair is labelled `same` — there is nothing to recall', () => {
  const r = scoreAgainstLabels([{ a: 'm-train-1', b: 'm-train-other', label: 'unrelated' }], () => 0.9, 0.27);
  assert.equal(r.recall, null);
  assert.equal(r.precision, 0, 'precision IS defined: it fired once and was wrong');
  assert.equal(r.fp, 1);
});

test('scoreAgainstLabels counts a real confusion matrix when the scorer discriminates', () => {
  const score = new Map([['ab', 0.5], ['cd', 0.5], ['ef', 0.1], ['gh', 0.1]]);
  const pairs = [
    { key: 'ab', label: 'same' },       // linked + same    -> tp
    { key: 'cd', label: 'unrelated' },  // linked + not     -> fp
    { key: 'ef', label: 'same' },       // not linked + same-> fn
    { key: 'gh', label: 'related' },    // not linked + not -> tn
  ];
  const r = scoreAgainstLabels(pairs, (p) => score.get(p.key), 0.27);

  assert.deepEqual({ tp: r.tp, fp: r.fp, fn: r.fn, tn: r.tn }, { tp: 1, fp: 1, fn: 1, tn: 1 });
  assert.equal(r.precision, 0.5);
  assert.equal(r.recall, 0.5);
  assert.equal(r.f1, 0.5);
});

/** `related` is not `same`. Collapsing the two is how a precision number inflates without anyone
 *  changing a threshold. */
test('a `related` label counts against precision exactly like `unrelated`', () => {
  const r = scoreAgainstLabels([{ label: 'related' }], () => 0.9, 0.27);
  assert.equal(r.tp, 0);
  assert.equal(r.fp, 1);
  assert.equal(r.precision, 0);
});

// ─── the store and its status ───────────────────────────────────────────────

test('labelSetStatus on an empty store says unlabelled and reports no numbers', (t) => {
  t.after(wipe);
  const status = labelSetStatus({ pairs: [] });

  assert.equal(status.status, 'unlabelled');
  assert.equal(status.pairs, 0);
  assert.equal(status.byLabel, undefined, 'no distribution over zero labels');
  assert.equal(status.labelledUnderOldFacets, undefined);
  assert.match(status.note, /NO evidence/);
  // And the same via the on-disk store, which does not exist yet.
  assert.equal(labelSetStatus().status, 'unlabelled');
  assert.deepEqual(loadLabels(), { pairs: [] }, 'a missing store reads as empty, never throws');
});

test('recordLabel persists a judgement stamped with the facet set it was made under', (t) => {
  t.after(wipe);
  recordLabel({ a: 'm-train-1', b: 'm-train-other', label: 'same', by: 'sam', note: 'both are PR reviews' });

  const [entry] = loadLabels().pairs;
  assert.equal(entry.label, 'same');
  assert.equal(entry.by, 'sam');
  assert.equal(entry.facets, FACET_FINGERPRINT);
  assert.ok(!Number.isNaN(Date.parse(entry.at)));

  const status = labelSetStatus();
  assert.equal(status.status, 'labelled');
  assert.deepEqual(status.byLabel, { same: 1 });
  assert.equal(status.note, null, 'a named PERSON is a human labeller — "by" was never the literal string human');
  assert.equal(status.proxyLabelled, 0);
});

/**
 * A model's judgement is a PROXY for the human judgement the hold-out exists to test, and the two
 * must never be countable as the same evidence. Proxy-ness is carried by a `model:`/`agent:` prefix
 * on `by`, because the field has always held free-text names and "not the literal string human"
 * would classify `sam` as a model.
 */
test('a label made by a model is counted and reported as a proxy, a named person is not', (t) => {
  t.after(wipe);
  recordLabel({ a: 'm-train-1', b: 'm-train-other', label: 'same', by: 'model:claude-opus-5' });
  recordLabel({ a: 'm-train-1', b: 'm-holdout-1', label: 'unrelated', by: 'sam', note: 'fixture reason for the test' });

  const status = labelSetStatus();
  assert.equal(status.proxyLabelled, 1);
  assert.equal(status.humanLabelled, 1);
  assert.match(status.note, /NOT made by a human/);
  assert.match(status.note, /model:claude-opus-5/);
  assert.deepEqual(status.byProvenance, { 'model:claude-opus-5': 1, sam: 1 });
});

test('recordLabel refuses a label with no provenance', () => {
  assert.throws(
    () => recordLabel({ a: 'm-train-1', b: 'm-train-other', label: 'same', by: '  ', note: 'fixture reason for the test' }),
    /provenance/,
  );
});

/** The pair (a,b) and the pair (b,a) are one judgement. Two rows for it would double its weight in
 *  every count the threshold is argued from. */
test('re-labelling the same pair in either order replaces it rather than appending', (t) => {
  t.after(wipe);
  recordLabel({ a: 'm-train-1', b: 'm-train-other', label: 'same', note: 'fixture reason for the test' });
  recordLabel({ a: 'm-train-other', b: 'm-train-1', label: 'unrelated', note: 'fixture reason for the test' });

  const { pairs } = loadLabels();
  assert.equal(pairs.length, 1, 'order must not create a second row');
  assert.equal(pairs[0].label, 'unrelated', 'the later judgement wins');
  assert.deepEqual(labelSetStatus().byLabel, { unrelated: 1 });
});

test('recordLabel refuses a verdict outside the vocabulary and a pair of one motif', (t) => {
  t.after(wipe);
  assert.throws(() => recordLabel({ a: 'm-train-1', b: 'm-train-2', label: 'maybe', note: 'fixture reason for the test' }), /must be one of/);
  assert.throws(() => recordLabel({ a: 'm-train-1', b: 'm-train-1', label: 'same', note: 'fixture reason for the test' }), /two distinct motif ids/);
  assert.throws(() => recordLabel({ a: 'm-train-1', label: 'same', note: 'fixture reason for the test' }), /two distinct motif ids/);
  assert.deepEqual(loadLabels().pairs, [], 'a rejected label leaves no trace');
  assert.deepEqual(LABELS, ['same', 'related', 'unrelated']);
});

/**
 * Adding a facet after the labels were made invalidates the hold-out: the threshold would be
 * chosen on an instrument the labeller never saw. That has already happened once at session grain
 * (the integration-surface facet), so at motif grain it has to be visible rather than remembered.
 */
test('a label recorded under a different facet fingerprint flips the status to facets-changed', (t) => {
  t.after(wipe);
  recordLabel({ a: 'm-train-1', b: 'm-train-other', label: 'same', note: 'fixture reason for the test' });
  recordLabel({ a: 'm-hold-1', b: 'm-hold-2', label: 'unrelated', note: 'fixture reason for the test' });
  assert.equal(labelSetStatus().status, 'labelled', 'both fresh to begin with');

  const store = loadLabels();
  store.pairs[0].facets = 'writeDirs+verificationSink+transitions+terms@v0';
  saveLabels(store);

  const status = labelSetStatus();
  assert.equal(status.status, 'facets-changed');
  assert.equal(status.pairs, 2, 'the old label is still a label');
  assert.equal(status.labelledUnderOldFacets, 1);
  assert.match(status.note, /no longer supported/);
});

/**
 * A verdict made from a different VIEW of the same pair is a second observation, not a correction.
 *
 * The labelling tab first showed fourteen truncated bash commands, which asks a person to judge a
 * procedure from shell syntax. Replacing that with a semantic view (repos, files, feature area,
 * goal) changes what a reasonable person would answer — and how often it changes the answer is the
 * measurement that says whether the command view was misleading. Overwriting the first verdict
 * would destroy exactly that.
 */
test('a pair judged under two evidence versions keeps BOTH verdicts', (t) => {
  t.after(wipe);
  recordLabel({ a: 'm-1', b: 'm-2', label: 'unrelated', evidence: 'commands-v1', note: 'looked different' });
  recordLabel({ a: 'm-1', b: 'm-2', label: 'same', evidence: 'semantic-v1', note: 'same area and files' });

  const all = loadLabels().pairs;
  assert.equal(all.length, 2, 'two observations, not one overwritten');
  assert.equal(labelsForEvidence(loadLabels(), 'commands-v1').length, 1);
  assert.equal(labelsForEvidence(loadLabels(), 'semantic-v1').length, 1);
});

test('re-judging under the SAME evidence still replaces — that is a correction', (t) => {
  t.after(wipe);
  recordLabel({ a: 'm-1', b: 'm-2', label: 'unrelated', evidence: 'commands-v1', note: 'fixture reason for the test' });
  recordLabel({ a: 'm-2', b: 'm-1', label: 'related', evidence: 'commands-v1', note: 'fixture reason for the test' });
  const all = loadLabels().pairs;
  assert.equal(all.length, 1, 'the pair in either order is one judgement');
  assert.equal(all[0].label, 'related');
});

/**
 * A label with no `evidence` field predates the field, and every such label was made against the
 * raw command listing with the session's FIRST prompt on it. Migrating it to whatever the current
 * version happens to be would claim it was made from evidence that did not exist yet.
 */
test('labels recorded before the field existed count as the ORIGINAL command listing', () => {
  assert.equal(evidenceOf({ a: 'x', b: 'y', label: 'same' }), 'commands-v1');
  assert.notEqual(EVIDENCE_VERSION, 'commands-v1',
    'the current version has moved on — the migration default must not follow it');
});

test('an unknown evidence version is refused rather than silently stored', () => {
  assert.throws(
    () => recordLabel({ a: 'm-1', b: 'm-2', label: 'same', evidence: 'made-up', note: 'fixture reason for the test' }),
    /evidence must be one of/,
  );
});

/** The control-set comparison: how many verdicts moved when the evidence did. Reported as a count
 *  with its denominator — at n=8 a percentage reads as a precision when it is an observation. */
test('evidenceComparison reports what changed, and says UNMEASURED when nothing is comparable', (t) => {
  t.after(wipe);
  assert.match(evidenceComparison().note, /UNMEASURED/);

  recordLabel({ a: 'm-1', b: 'm-2', label: 'unrelated', evidence: 'commands-v1', note: 'fixture reason for the test' });
  recordLabel({ a: 'm-1', b: 'm-2', label: 'same', evidence: 'semantic-v1', note: 'fixture reason for the test' });
  recordLabel({ a: 'm-3', b: 'm-4', label: 'related', evidence: 'commands-v1', note: 'fixture reason for the test' });
  recordLabel({ a: 'm-3', b: 'm-4', label: 'related', evidence: 'semantic-v1', note: 'fixture reason for the test' });

  const cmp = evidenceComparison();
  assert.equal(cmp.n, 2, 'only pairs judged under BOTH are comparable');
  assert.equal(cmp.changed, 1);
  assert.match(cmp.note, /1 of 2 verdict\(s\) changed/);
});

/**
 * A human verdict without a reason is refused.
 *
 * When the identity rule and a human part company, the note is the only thing that says whether the
 * RULE was wrong or the LABEL was. Without it a hold-out figure can be quoted but never argued
 * with, which is the failure mode this whole layer exists to avoid.
 */
test('a human label is refused without a written reason', (t) => {
  t.after(wipe);
  wipe();
  assert.throws(
    () => recordLabel({ a: 'm-1', b: 'm-2', label: 'same' }),
    /written reason/,
  );
  assert.throws(
    () => recordLabel({ a: 'm-1', b: 'm-2', label: 'same', note: 'too short' }),
    /written reason/,
  );
  assert.equal(loadLabels().pairs.length, 0, 'nothing was stored');

  recordLabel({ a: 'm-1', b: 'm-2', label: 'same', note: 'both prove the frontend with vitest' });
  assert.equal(loadLabels().pairs.length, 1);
  assert.ok(MIN_REASON_CHARS >= 12);
});

/** A model's rationale is whatever it was prompted with. Requiring prose from it would collect
 *  confident text that means nothing, so proxy labels are exempt. */
test('a proxy label does not need one', (t) => {
  t.after(wipe);
  wipe();
  recordLabel({ a: 'm-1', b: 'm-2', label: 'related', by: 'model:x' });
  assert.equal(loadLabels().pairs.length, 1);
});
