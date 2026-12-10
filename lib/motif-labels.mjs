/**
 * motif-labels.mjs — the hand-labelled motif pairs the clusterer's threshold has to earn its
 * keep against, and the TRAIN/HOLD-OUT split that stops it earning it against itself.
 *
 * The honest account of where the session-level threshold came from is in cluster-intent.mjs: seven
 * pairs, one install, and a facet added after watching the metric fail on one of them. That is a
 * tuning artifact, not a measurement, and it says so. This module exists so the motif-level
 * threshold does not repeat it.
 *
 * Two rules make the difference:
 *
 *  1. **The split is by SESSION, not by pair.** Two motifs cut out of the same session are not
 *     independent, so a pair straddling the split leaks the training set into the hold-out. Such
 *     pairs are DISCARDED and counted, never quietly assigned to one side.
 *  2. **The facet set is frozen before labelling.** A threshold chosen on labels, with facets then
 *     adjusted until it looks better, measures the adjuster. Adding a facet after labelling
 *     invalidates the hold-out, and `labelSetStatus` reports the facet fingerprint each label was
 *     recorded against so that invalidation is visible instead of forgotten.
 *
 * With no labels, every function here reports `unlabelled`. It never reports a number.
 */

import { createHash } from 'node:crypto';
import { MOTIF_LABELS_PATH } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

/** The three verdicts. `related` is deliberately separate from `same`: "these touch the same area"
 *  is not "these are the same procedure", and collapsing them is how a precision number inflates. */
export const LABELS = ['same', 'related', 'unrelated'];

/** Matches `overrideRecord`'s bar in pre-author-gates.mjs: long enough to be a reason, short
 *  enough not to be a tax on a forty-pair sitting. */
export const MIN_REASON_CHARS = 12;

/**
 * Fingerprint of the facets similarity reads. Stamped on every label. When it changes, existing
 * labels were made against a different instrument — still usable as labels, but no longer evidence
 * for a threshold chosen under the old one, and `labelSetStatus` says so.
 */
/**
 * The five facets `similarity()` compares. `@v2` because `terms` changed meaning: it was the
 * SESSION's first prompt copied onto every window — identical across all windows of all 12
 * multi-window sessions — and is now the window's own turn, recovered from the transcript.
 */
export const SIMILARITY_FACETS = 'writeDirs+verificationSink+integrationSurface+transitions+terms+summary+coverageFloor+areaIdf@v5';

/**
 * The fields `signaturesMatch()` reads — a DIFFERENT set, compared a different way.
 *
 * These were missing from the fingerprint, and that was a hole in the thing it exists to protect.
 * The fingerprint's job is to make a label visibly stop supporting a threshold when the instrument
 * moves. But auto-draft does not gate on the similarity score at all — it gates on the discrete
 * identity rule. So changing how `workRole` is derived would have moved the rule those labels are
 * meant to evaluate while every label still read as valid.
 */
export const IDENTITY_FIELDS = 'workRole+sinkFamily+bucketFamily+surfaceSet+intentSketch+skills@v2';

/**
 * How windows are CUT. Not a facet either instrument compares — but a label names two window IDs
 * (`session#n`), and a segmentation change moves which steps those IDs contain, so a label made
 * under the old cuts is a verdict about windows that no longer exist. `@v2`: user-turn boundaries
 * (every UserPromptSubmit, plus transcript backfill) replaced `Stop` seals as the 1.0 cut; seals
 * were demoted to `agent-turn-end`, because Stop also fires when machinery re-invokes the agent
 * with nobody at the keyboard. `@v3`: a FOLLOW-UP user turn ("yes", "go ahead", "just option 1")
 * no longer cuts — it continues the ask in flight, and cutting there split one procedure in two.
 */
export const SEGMENTATION = 'boundaries@v3';

/** All three instruments. A label is evidence for this trio, and a change to any invalidates
 *  it — `labelSetStatus` reports the mismatch rather than letting a stale label be quoted. */
export const FACET_FINGERPRINT = `${SIMILARITY_FACETS}|${IDENTITY_FIELDS}|${SEGMENTATION}`;

export function loadLabels() {
  const data = readJson(MOTIF_LABELS_PATH, null);
  return Array.isArray(data?.pairs) ? data : { pairs: [] };
}

export function saveLabels(store) {
  writeJsonAtomic(MOTIF_LABELS_PATH, store);
  return store;
}

/**
 * WHAT THE LABELLER WAS SHOWN when they judged.
 *
 * `commands-v1` is the raw tool-call listing: fourteen truncated bash lines. `semantic-v1` is the
 * layered view — repos, files read and written, feature area, goal, prompt. `sort-v1` is a verdict
 * DERIVED from a card sort rather than typed against one pair: the labeller placed both windows in
 * piles, and same-pile / different-pile is what produced the label.
 *
 * A sort verdict is a different observation from a typed one even when the evidence card is
 * identical, which is why it gets its own version rather than reusing `semantic-v1`. A person
 * comparing one card against three piles is doing something else than a person comparing two cards,
 * and pooling the two would make `evidenceComparison()` measure nothing.
 *
 * This is versioned separately from `FACET_FINGERPRINT` because they answer different questions.
 * The fingerprint says "the instrument changed, so this label no longer supports a threshold chosen
 * under the old one". This says "the EVIDENCE changed, so the same person may reasonably judge the
 * same pair differently" — and whether they do is a measurement worth having, not a conflict to
 * resolve. Both verdicts are kept, and a scorer picks one version rather than pooling two.
 */
export const EVIDENCE_VERSIONS = ['commands-v1', 'commands-v2', 'semantic-v1', 'sort-v1'];

/**
 * The evidence versions a verdict can still be QUOTED from — and it is currently one.
 *
 * `FACET_FINGERPRINT` says the INSTRUMENT changed. This says the QUESTION was unanswerable from what
 * the labeller was shown, which is a different and worse problem: a stale-fingerprint label is a
 * real verdict measured against a different ruler, while a label made from evidence that could not
 * answer the question is a verdict about something else entirely.
 *
 * `commands-v1` and `commands-v2` showed fourteen truncated bash lines. `semantic-v1` showed goal,
 * repos, feature areas, files and the opening prompt — every one of which answers *what was this
 * about*, while the verdict asks *how did it go about it*; measured against a live window, exactly
 * one of the ~16 procedure-bearing fields reached that card. Verdicts formed from either are about
 * SUBJECT MATTER whatever the screen asked for.
 *
 * `sort-v1` is the first card to carry the procedure — the ordered subgoal spine, which step
 * failed, what proved it (see lib/window-shape.mjs). Only those labels are quotable.
 *
 * The older labels are NOT deleted. A label set that silently shrank is indistinguishable from a
 * labelling round that stopped happening, and the counts are reported beside every figure so the
 * exclusion is visible rather than implied.
 */
export const QUOTABLE_EVIDENCE = ['sort-v1'];

/** Can a verdict recorded under this evidence version still be quoted as a measurement? */
export function isQuotable(pair) {
  return QUOTABLE_EVIDENCE.includes(evidenceOf(pair)) && pair?.facets === FACET_FINGERPRINT;
}
/**
 * `commands-v2` is `commands-v1` with the WINDOW'S OWN prompt instead of the session's first one.
 * A verdict made under v1 was made against a prompt describing different work for 112 of 119
 * windows, so the two sets are not comparable and the version says so.
 */
export const EVIDENCE_VERSION = 'commands-v2';

/** Labels recorded before the field existed were all made against the command listing. */
export const evidenceOf = (entry) => entry?.evidence || 'commands-v1';

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
/** One judgement is (pair, evidence). Re-judging a pair under the SAME evidence replaces it — that
 *  is a correction. Judging it under DIFFERENT evidence is a second observation, and overwriting
 *  the first would destroy the only direct read on whether the evidence change mattered. */
const entryKey = (a, b, evidence) => `${pairKey(a, b)}@${evidence}`;

/**
 * Every label for one evidence version — what a scorer should reason over.
 *
 * Pooling two versions would double-count any pair judged under both, and would mix a verdict made
 * from shell commands with one made from a semantic summary as though they were the same evidence.
 */
export function labelsForEvidence(store = loadLabels(), evidence = EVIDENCE_VERSION) {
  return (store.pairs || []).filter((p) => evidenceOf(p) === evidence);
}

/** Pairs judged under BOTH versions, with each verdict — the control-set comparison. */
export function evidenceComparison(store = loadLabels(), from = 'commands-v1', to = 'semantic-v1') {
  const byPair = new Map();
  for (const p of store.pairs || []) {
    const k = pairKey(p.a, p.b);
    if (!byPair.has(k)) byPair.set(k, {});
    byPair.get(k)[evidenceOf(p)] = p;
  }
  const both = [...byPair.entries()]
    .filter(([, v]) => v[from] && v[to])
    .map(([key, v]) => ({
      key, a: v[from].a, b: v[from].b,
      before: v[from].label, after: v[to].label,
      changed: v[from].label !== v[to].label,
      beforeNote: v[from].note || null, afterNote: v[to].note || null,
    }));
  return {
    pairs: both,
    n: both.length,
    changed: both.filter((x) => x.changed).length,
    // Reported as a count with its denominator, never as a bare rate: at n=8 a percentage reads as
    // a precision when it is an observation.
    note: both.length
      ? `${both.filter((x) => x.changed).length} of ${both.length} verdict(s) changed when the evidence changed`
      : `no pair has been judged under both ${from} and ${to} yet — the comparison is UNMEASURED`,
  };
}

/** Record (or replace) one human judgement about a motif pair. */
/**
 * Was this label made by a model rather than a person?
 *
 * `by` has always been a free-text name ('human', 'sam'), so proxy-ness cannot be inferred from
 * "not the literal string human" without calling a named person a model. The convention is a
 * PREFIX: `model:` or `agent:` marks a judgement produced by an agent, anything else is a person.
 * A model labelling pairs must stamp itself — the point of the field is that a proxy label can
 * never be mistaken for the human judgement the hold-out exists to test.
 */
export function isProxyLabeller(by) {
  return /^(model|agent):/i.test(String(by || ''));
}

export function recordLabel({
  a, b, label, by = 'human', note = '', evidence = EVIDENCE_VERSION,
}) {
  if (!LABELS.includes(label)) throw new Error(`label must be one of ${LABELS.join(', ')}`);
  if (!a || !b || a === b) throw new Error('a motif pair needs two distinct motif ids');
  if (typeof by !== 'string' || !by.trim()) throw new Error('a label needs a provenance (`by`)');
  // A HUMAN verdict needs a written reason.
  //
  // The reason is what makes a disagreement diagnosable. When the identity rule and a human verdict
  // part company, the note is the only thing that says whether the RULE was wrong or the LABEL was
  // — and without it a hold-out figure can be quoted but never argued with. Same bar and same
  // rationale as `overrideRecord` in pre-author-gates.mjs, which has required a written reason for
  // exactly this purpose since it was written.
  //
  // Proxy labels are exempt: a model's rationale is whatever it was prompted with, and requiring
  // prose from it would collect confident text that means nothing.
  if (!isProxyLabeller(by) && String(note || '').trim().length < MIN_REASON_CHARS) {
    throw new Error(`a human label needs a written reason (at least ${MIN_REASON_CHARS} characters) — `
      + 'it is what tells a later reader whether the rule was wrong or the label was');
  }
  if (!EVIDENCE_VERSIONS.includes(evidence)) {
    throw new Error(`evidence must be one of ${EVIDENCE_VERSIONS.join(', ')}`);
  }
  const store = loadLabels();
  const key = entryKey(a, b, evidence);
  const entry = {
    key, a, b, label, by, note, evidence,
    at: new Date().toISOString(),
    facets: FACET_FINGERPRINT,
  };
  const idx = store.pairs.findIndex((p) => (p.key || entryKey(p.a, p.b, evidenceOf(p))) === key);
  if (idx >= 0) store.pairs[idx] = entry; else store.pairs.push(entry);
  return saveLabels(store);
}

/**
 * Forget a recorded judgement.
 *
 * `evidence` narrows the removal to ONE observation. A pair judged under two evidence versions
 * holds two entries on purpose — whether the same person judges the same pair differently once the
 * evidence changes is the measurement `evidenceComparison` exists to make — so deleting "the label
 * for this pair" without saying which one would destroy that comparison as a side effect of tidying
 * a row. Omitting it removes every judgement about the pair, which is what "forget this pair" means.
 *
 * Returns HOW MANY were removed rather than a boolean, so a caller can tell a real deletion from a
 * no-op on an id that was never there. A delete that reports success on a missing row makes a typo
 * look like a completed action.
 */
export function removeLabel({ a, b, evidence = null } = {}) {
  if (!a || !b) throw new Error('a motif pair needs two motif ids');
  const store = loadLabels();
  const key = pairKey(a, b);
  const before = store.pairs.length;
  store.pairs = store.pairs.filter((p) => {
    if (pairKey(p.a, p.b) !== key) return true;
    return evidence ? evidenceOf(p) !== evidence : false;
  });
  const removed = before - store.pairs.length;
  // Only write when something actually changed — an unchanged store rewritten on every miss is a
  // needless chance to lose the file to a bad disk.
  if (removed) saveLabels(store);
  return removed;
}

/**
 * Deterministic per-session split. A session's assignment never moves, so adding labels later does
 * not reshuffle which side existing ones landed on — a split that drifts is a split that can be
 * re-rolled until the numbers look good.
 */
export function splitOf(sessionId, holdoutFraction = 0.34) {
  const h = createHash('sha256').update(String(sessionId)).digest();
  return (h.readUInt32BE(0) / 0xffffffff) < holdoutFraction ? 'holdout' : 'train';
}

/**
 * Partition labelled pairs into train / hold-out / discarded-for-leak.
 *
 * @param resolve  motifId => { sessionId } (a lookup into the current segmentation). A pair whose
 *                 motifs no longer exist — the corpus or the boundary rules moved — lands in
 *                 `stale`, which is reported rather than dropped.
 */
export function partitionLabels(pairs, resolve, holdoutFraction = 0.34) {
  const train = []; const holdout = []; const leaked = []; const stale = [];
  for (const p of pairs) {
    const ma = resolve(p.a); const mb = resolve(p.b);
    if (!ma || !mb) { stale.push(p); continue; }
    const sa = splitOf(ma.sessionId, holdoutFraction);
    const sb = splitOf(mb.sessionId, holdoutFraction);
    if (sa !== sb) { leaked.push(p); continue; }
    (sa === 'holdout' ? holdout : train).push(p);
  }
  return { train, holdout, leaked, stale };
}

/** Precision / recall of "score >= threshold" against "label === same". Returns nulls, never
 *  zeros, when there is nothing to divide by — an undefined rate must not render as 0.000. */
export function scoreAgainstLabels(pairs, scoreOf, threshold) {
  let tp = 0; let fp = 0; let fn = 0; let tn = 0;
  for (const p of pairs) {
    const linked = scoreOf(p) >= threshold;
    const same = p.label === 'same';
    if (linked && same) tp += 1;
    else if (linked && !same) fp += 1;
    else if (!linked && same) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0
    ? (2 * precision * recall) / (precision + recall) : null;
  return { tp, fp, fn, tn, precision, recall, f1, n: pairs.length };
}

/** What can honestly be said about the label set right now. */
export function labelSetStatus(store = loadLabels()) {
  const pairs = store.pairs || [];
  if (!pairs.length) {
    return { status: 'unlabelled', pairs: 0, note: 'no motif pairs have been labelled — the motif threshold has NO evidence at this grain' };
  }
  const stale = pairs.filter((p) => p.facets !== FACET_FINGERPRINT);
  const byLabel = {};
  for (const p of pairs) byLabel[p.label] = (byLabel[p.label] || 0) + 1;
  const byProvenance = {};
  for (const p of pairs) byProvenance[p.by || 'unknown'] = (byProvenance[p.by || 'unknown'] || 0) + 1;
  const byEvidence = {};
  for (const p of pairs) byEvidence[evidenceOf(p)] = (byEvidence[evidenceOf(p)] || 0) + 1;
  const notHuman = pairs.filter((p) => isProxyLabeller(p.by));
  const notes = [];
  if (stale.length) {
    notes.push(`${stale.length} label(s) were recorded against a different facet set — they are still labels, `
      + 'but a threshold chosen under the old one is no longer supported by them');
  }
  if (notHuman.length) {
    notes.push(`${notHuman.length} of ${pairs.length} label(s) were NOT made by a human `
      + `(${[...new Set(notHuman.map((p) => p.by || 'unknown'))].join(', ')}). A model judging whether two `
      + 'windows are the same procedure is a PROXY for the human judgement this split exists to test; '
      + 'report any figure derived from them as provisional, never as the calibration');
  }
  return {
    status: stale.length ? 'facets-changed' : 'labelled',
    pairs: pairs.length,
    byLabel,
    byProvenance,
    byEvidence,
    humanLabelled: pairs.length - notHuman.length,
    proxyLabelled: notHuman.length,
    labelledUnderOldFacets: stale.length,
    note: notes.length ? notes.join(' · ') : null,
  };
}
