/**
 * run-cost.test.mjs — the per-skill cost figure that replaced the budget cap.
 *
 * The thing under test is not arithmetic, it is HONESTY. A mean is trivial to compute; what this
 * module has to get right is everything around the mean, because each of these was a real way for
 * the old flat `$2.25/trial` estimate to mislead:
 *
 *   - an unpriced trial averaged in as $0 (it cost credits, not nothing)
 *   - another population's mean standing in for a skill that has never been measured
 *   - a mean of one trial rendered as an average
 *   - a spread of $0.11–$1.80 hidden behind its own mean
 *
 * Sessions are stubbed via `readSessions`, so nothing here reads the real eval log and no number
 * depends on what this install happens to have run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costPerRun, projectRunCost, THIN_HISTORY } from '../lib/run-cost.mjs';

/** A session shaped like readEvalSessions() returns, carrying the trial rows that matter here. */
const session = (skill, kind, costs, model = 'claude-sonnet-5') => ({
  skill, kind, model,
  trials: costs.map((c) => ({
    skill, kind, model,
    agentRan: c !== 'skipped',
    usage: typeof c === 'number' ? { costUsd: c } : null,
  })),
});

/** Serves a fixed corpus, honouring the `skill` filter the way the real reader does. */
const stub = (sessions) => ({ skill = null } = {}) =>
  (skill ? sessions.filter((s) => s.skill === skill) : sessions);

test('the mean is over TRIALS, and the spread travels with it', () => {
  const c = costPerRun({
    skill: 'a', kind: 'lift',
    readSessions: stub([session('a', 'lift', [0.10, 0.20, 0.60])]),
  });
  assert.equal(c.basis, 'skill');
  assert.equal(c.scope, 'skill:lift');
  assert.equal(c.trials, 3);
  assert.ok(Math.abs(c.costPerRunUsd - 0.30) < 1e-9, 'mean of the three trials');
  assert.equal(c.minUsd, 0.10);
  assert.equal(c.maxUsd, 0.60);
  assert.equal(c.thin, false, 'three trials clears the thin bar');
});

/**
 * The session is NOT the unit. A session's own `costUsd` is a sum over its trials, so averaging
 * sessions answers "what does a session cost" — a figure that moves with K and the case count and
 * therefore describes no repeatable thing. Two sessions of different sizes prove the difference:
 * per-trial is 0.20 either way, per-session would be 0.30.
 */
test('a big session and a small one give the same per-trial figure', () => {
  const c = costPerRun({
    skill: 'a', kind: 'lift',
    readSessions: stub([session('a', 'lift', [0.20, 0.20, 0.20, 0.20]), session('a', 'lift', [0.20, 0.20])]),
  });
  assert.ok(Math.abs(c.costPerRunUsd - 0.20) < 1e-9);
  assert.equal(c.trials, 6, 'all six trials, not two sessions');
});

/**
 * An unpriced trial cost REAL credits; averaging it in as $0 drags the mean toward a number no run
 * ever cost. It is excluded from the mean and counted separately, so a surface can say why the
 * sample is smaller than the run history suggests.
 */
test('unpriced trials are excluded and counted — never averaged in as $0', () => {
  const c = costPerRun({
    skill: 'a', kind: 'lift',
    readSessions: stub([session('a', 'lift', [1.00, null, null, 1.00])]),
  });
  assert.equal(c.trials, 2, 'only the priced trials feed the mean');
  assert.equal(c.costPerRunUsd, 1.00, 'not 0.50, which is what averaging in the zeros would give');
  assert.equal(c.unpricedTrials, 2, 'and the excluded ones are reported, not silently dropped');
});

test('an agent-free (--skip-agent) trial is no work at all — neither priced nor unpriced', () => {
  const c = costPerRun({
    skill: 'a', kind: 'lift',
    readSessions: stub([session('a', 'lift', [1.00, 'skipped'])]),
  });
  assert.equal(c.trials, 1);
  assert.equal(c.unpricedTrials, 0, 'a plumbing check is not an unpriced measurement');
});

/**
 * Lift runs the skill's own task, regression runs a foreign probe. There is no reason to assume the
 * two cost the same, so same-kind history wins when it exists — and when it does not, pooling is
 * allowed but is NAMED on the record rather than blended in silently.
 */
test('same-kind history wins; pooling across kinds is labelled, not hidden', () => {
  const sessions = [session('a', 'lift', [1.00, 1.00]), session('a', 'regression', [5.00, 5.00])];
  const lift = costPerRun({ skill: 'a', kind: 'lift', readSessions: stub(sessions) });
  assert.equal(lift.costPerRunUsd, 1.00, 'regression trials do not pollute the lift figure');
  assert.equal(lift.scope, 'skill:lift');

  // No lift history at all: it pools, and says so.
  const pooled = costPerRun({
    skill: 'a', kind: 'lift',
    readSessions: stub([session('a', 'regression', [5.00, 5.00])]),
  });
  assert.equal(pooled.costPerRunUsd, 5.00);
  assert.equal(pooled.scope, 'skill:any-kind', 'the weaker claim is on the record');
  assert.equal(pooled.basis, 'skill', 'still this skill\'s own trials, though');
});

/**
 * THE LOAD-BEARING ONE. A skill nobody has measured gets NO number — not the library mean, not a
 * constant, nothing — even though a whole corpus of other skills' costs is sitting right there.
 *
 * The temptation is that a library mean feels better than a blank. It is not: the live corpus spans
 * $0.13 to $5.32 a trial, so borrowing it answers a different question while looking like an answer
 * to this one. That is the deleted flat `$2.25/trial` estimate returning under a per-skill label,
 * and this test exists so it cannot come back by someone helpfully adding a fallback.
 */
test('a never-measured skill gets NO figure, even with a rich corpus around it', () => {
  const c = costPerRun({
    skill: 'newbie', kind: 'lift',
    readSessions: stub([session('other', 'lift', [2.00, 4.00]), session('third', 'lift', [1.00])]),
  });
  assert.equal(c.basis, 'none');
  assert.equal(c.costPerRunUsd, null, 'no borrowed mean, no constant, no guess');
  assert.equal(c.trials, 0, 'other skills\' trials are not this skill\'s sample');
});

test('no priced trial anywhere reports NOTHING rather than a zero', () => {
  const c = costPerRun({ skill: 'a', kind: 'lift', readSessions: stub([session('a', 'lift', [null, null])]) });
  assert.equal(c.basis, 'none');
  assert.equal(c.costPerRunUsd, null, 'null is "unknown"; 0 would read as "free"');
  assert.equal(c.unpricedTrials, 2);
});

test('a single trial is flagged thin — one observation is not an average', () => {
  const c = costPerRun({ skill: 'a', kind: 'lift', readSessions: stub([session('a', 'lift', [0.75])]) });
  assert.equal(c.trials, 1);
  assert.equal(c.thin, true);
  assert.ok(THIN_HISTORY > 1, 'the bar is above a single observation');
});

/**
 * Pooling two models' prices into one figure is precisely what the flat estimate did wrong. This
 * does not refuse to pool — on this corpus that would return nothing almost everywhere — but the
 * models come back on the record so a reader can see when the mean spans two.
 */
test('every model that fed the mean is named', () => {
  const c = costPerRun({
    skill: 'a', kind: 'lift',
    readSessions: stub([session('a', 'lift', [1.00], 'claude-sonnet-5'), session('a', 'lift', [3.00], 'claude-opus-5')]),
  });
  assert.deepEqual(c.models, ['claude-opus-5', 'claude-sonnet-5']);
  assert.equal(c.costPerRunUsd, 2.00);
});

test('the projection is the mean times the planned trials, and carries its basis', () => {
  const p = projectRunCost({
    skill: 'a', kind: 'lift', trials: 6,
    readSessions: stub([session('a', 'lift', [0.50, 0.50])]),
  });
  assert.equal(p.plannedTrials, 6);
  assert.equal(p.projectedUsd, 3.00);
  assert.equal(p.basis, 'skill', 'the basis rides onto the projection — a library-derived one must be visible');
});

test('nothing to average projects to nothing, never to $0', () => {
  const p = projectRunCost({ skill: 'a', kind: 'lift', trials: 6, readSessions: stub([]) });
  assert.equal(p.projectedUsd, null);
});

/**
 * A mean whose model is UNKNOWN is not a mean over one model. Early sessions in this log recorded
 * no model at all (`report-view`'s twenty lift trials, live), so `models` comes back empty — and an
 * empty list must not render like a single-model mean, or the flat-estimate failure arrives by
 * omission instead of by design. The view says so; this pins the data it says it from.
 */
test('an unrecorded model yields an empty model list, distinguishable from one model', () => {
  const c = costPerRun({
    skill: 'a', kind: 'lift',
    readSessions: stub([session('a', 'lift', [1.00, 2.00], null)]),
  });
  assert.deepEqual(c.models, [], 'absent, not guessed and not defaulted to a name');
  assert.equal(c.costPerRunUsd, 1.50, 'the mean is still computed — only its provenance is unknown');
});

/**
 * The projection follows the figure: no measured history means no projected total, never a total
 * assembled from other skills. Same rule as above, one layer up — a caller that renders the
 * projection must not be able to get a number the cost row refused to give.
 */
test('a never-measured skill projects nothing, however many trials are planned', () => {
  const p = projectRunCost({
    skill: 'newbie', kind: 'lift', trials: 6,
    readSessions: stub([session('other', 'lift', [2.00, 4.00])]),
  });
  assert.equal(p.projectedUsd, null);
  assert.equal(p.basis, 'none');
});
