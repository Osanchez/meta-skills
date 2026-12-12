/**
 * eval-state.test.mjs — the evaluation state machine.
 *
 * The assertions that matter here are the ones about NOT over-claiming: an unmeasured skill must
 * never reach a measured state, and a measured skill must lose that state the moment it is edited.
 * A state machine that only ever moves forward would let one edit leave a stale number on display
 * forever.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluationState, EVAL_STATES, EVAL_STEPS, EVAL_STATE_BY_ID } from '../lib/eval-state.mjs';
import { TIER3_STATE } from '../lib/library-eval.mjs';

const CURRENT = TIER3_STATE.CURRENT;

// testSpecs defaults to 1 — "a skill that HAS a test". Nearly every case here is about what its
// RESULTS look like, which presupposes something runnable; the no-tests case is tested explicitly.
const snap = (tier3 = {}, name = 'demo', testSpecs = 1) => ({
  name,
  testSpecs,
  tier3: {
    liftMeasured: false, liftVintage: TIER3_STATE.UNMEASURED, liftK: null,
    regressionMeasured: false, regressionVintage: TIER3_STATE.UNMEASURED, regressionRunsPerCondition: null,
    ...tier3,
  },
});

const both = (k) => ({
  liftMeasured: true, liftVintage: CURRENT, liftK: k,
  regressionMeasured: true, regressionVintage: CURRENT, regressionRunsPerCondition: k,
});

test('every state is defined with a label, an explanation and a tone', () => {
  for (const s of EVAL_STATES) {
    assert.ok(s.id && s.label && s.short && s.long && s.tone, `${s.id} is fully defined`);
    assert.equal(EVAL_STATE_BY_ID.get(s.id), s);
  }
  // The steps are the two independent experiments — never collapsed into one.
  assert.deepEqual(EVAL_STEPS.map((s) => s.id), ['lift', 'regression']);
});

test('a skill nobody has run is screened, and says so rather than looking clean', () => {
  const r = evaluationState(snap());
  assert.equal(r.state, 'screened');
  assert.deepEqual(r.missing, ['lift', 'regression']);
  assert.match(r.nextCommand, /run-skill-test\.mjs demo/);
});

test('a skill with NO tests is not told to run a command that cannot work', () => {
  // Measured on this corpus: only 4 of 36 skills carry tests, so this is the common case. Offering
  // `run-skill-test.mjs <skill>` there hands out a command that exits "no lift tests for <skill>" —
  // which reads as a broken tool rather than as work not yet done.
  const r = evaluationState(snap({}, 'demo', 0));
  assert.equal(r.nextCommand, null, 'no command is better than one that always fails');
  assert.match(r.nextBlockedReason, /no tests/i);
  assert.match(r.nextBlockedReason, /tests\//, 'says where to put one');
  // The state itself is unchanged — it is still unmeasured, just blocked on a different thing.
  assert.equal(r.state, 'screened');
});

test('a skill WITH tests but no runs still gets its run command', () => {
  const r = evaluationState(snap({}, 'demo', 2));
  assert.match(r.nextCommand, /run-skill-test\.mjs demo/);
  assert.equal(r.nextBlockedReason, null);
});

test('an unreadable skill is unscreened — a broken file, not a result', () => {
  const r = evaluationState(null);
  assert.equal(r.state, 'unscreened');
  assert.deepEqual(r.missing, ['lift', 'regression']);
});

test('one half measured is piloted, and names WHICH half is missing', () => {
  // The real shape on this machine: negative transfer run, lift never run. A linear machine would
  // have called this "screened" and buried the run that actually happened.
  const r = evaluationState(snap({ regressionMeasured: true, regressionVintage: CURRENT, regressionRunsPerCondition: 3 }));
  assert.equal(r.state, 'piloted');
  assert.deepEqual(r.missing, ['lift']);
  assert.match(r.nextCommand, /run-skill-test\.mjs/, 'next step is the missing half');

  // And the mirror image reaches the same state from the other side.
  const mirror = evaluationState(snap({ liftMeasured: true, liftVintage: CURRENT, liftK: 3 }));
  assert.equal(mirror.state, 'piloted');
  assert.deepEqual(mirror.missing, ['regression']);
  assert.match(mirror.nextCommand, /run-skill-regression\.mjs/);
});

test('both halves under K=3 is measured, not confirmed, and says what is short', () => {
  const r = evaluationState(snap(both(1)));
  assert.equal(r.state, 'measured');
  assert.deepEqual(r.underpowered, ['lift', 'regression']);
  assert.equal(r.minK, 3);
  assert.ok(r.nextCommand, 'measured is not a dead end — it names the run that would confirm it');
});

test('both halves at K>=3 is confirmed, and confirmed has nothing outstanding', () => {
  const r = evaluationState(snap(both(3)));
  assert.equal(r.state, 'confirmed');
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.underpowered, []);
  assert.equal(r.nextCommand, null);
});

test('a mixed K reports measured and points at the SHORT half only', () => {
  const r = evaluationState(snap({
    liftMeasured: true, liftVintage: CURRENT, liftK: 5,
    regressionMeasured: true, regressionVintage: CURRENT, regressionRunsPerCondition: 1,
  }));
  assert.equal(r.state, 'measured');
  assert.deepEqual(r.underpowered, ['regression'], 'the well-sampled half is not re-run');
  assert.match(r.nextCommand, /run-skill-regression\.mjs/);
});

test('editing a confirmed skill demotes it to stale — the machine moves backwards', () => {
  const confirmed = evaluationState(snap(both(5)));
  assert.equal(confirmed.state, 'confirmed');

  const edited = evaluationState(snap({ ...both(5), liftVintage: TIER3_STATE.STALE }));
  assert.equal(edited.state, 'stale', 'an edit costs the skill its evidence');
  assert.deepEqual(edited.stale, ['lift']);
  assert.match(edited.nextCommand, /run-skill-test\.mjs/);
  // Staleness is checked BEFORE any measured state can be claimed, so K=5 cannot keep it green.
  assert.notEqual(edited.state, 'confirmed');
});

test('unknown vintage is not treated as stale — absence of a fingerprint is not evidence of an edit', () => {
  const r = evaluationState(snap({
    ...both(3),
    liftVintage: TIER3_STATE.UNKNOWN_VINTAGE,
    regressionVintage: TIER3_STATE.UNKNOWN_VINTAGE,
  }));
  assert.equal(r.state, 'confirmed');
  assert.deepEqual(r.stale, []);
});

test('an unmeasured half can never be stale — it is missing, which is a different problem', () => {
  const r = evaluationState(snap({ liftVintage: TIER3_STATE.STALE }));
  assert.deepEqual(r.stale, [], 'a never-run half is not "stale"');
  assert.deepEqual(r.missing, ['lift', 'regression']);
  assert.equal(r.state, 'screened');
});

import { evaluationStateOutsideLibrary } from '../lib/eval-state.mjs';
import { stageDetail } from '../web/app/src/evalTerms.js';

test('an in-review candidate takes its stage from its results and links to its review entry', () => {
  const r = evaluationStateOutsideLibrary(snap({ liftMeasured: true, liftVintage: CURRENT, liftK: 2 }), { id: 'c1', status: 'awaiting_review' });
  assert.equal(r.state, 'piloted');
  assert.equal(r.inReview.id, 'c1');
  assert.equal(r.notInLibrary, false);
});

test('a skill in neither the library nor review is "not in the library", not unreadable', () => {
  const r = evaluationStateOutsideLibrary(null, null);
  assert.equal(r.state, 'unscreened');
  assert.equal(r.notInLibrary, true);
  assert.equal(r.inReview, null);
  assert.match(stageDetail({ ...r, runCount: 4 }), /not in the library/);
});

test('"no agent has run it" is impossible when runs were recorded', () => {
  const base = { missing: ['lift', 'regression'], stale: [], underpowered: [], k: { lift: 0, regression: 0 }, minK: 3 };
  assert.equal(stageDetail({ ...base, runCount: 0 }), 'no agent has run it');
  assert.doesNotMatch(stageDetail({ ...base, runCount: 4 }), /no agent has run it/);
});
