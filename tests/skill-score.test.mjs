/**
 * skill-score.test.mjs — the combined score must not repeat Structure gate's mistake.
 *
 * Structure gate scored 34 of 36 skills at exactly 100/100 while 32 of them had no test and none had been
 * measured. The whole point of this score is that structure alone cannot buy a pass.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { combinedScore, passes, explainScore, PASS_THRESHOLD, WEIGHTS } from '../lib/skill-score.mjs';
import { MIN_CONSISTENCY_RUNS } from '../lib/skill-eval.mjs';

const gate = ({ structure = 100, test: hasTest = false, template = 0, safety = [] } = {}) => ({
  structureScore: structure,
  rows: [
    { id: 'tests', pass: hasTest, templateCount: template },
    { id: 'advisory.safety', pass: safety.length === 0, blocking: safety },
  ],
});
// Runs per condition default to a K that can actually support a verdict — a helper that quietly
// produced K=0 would make every test here a test of the unmeasurable path by accident.
const t3 = (verdict, runs = MIN_CONSISTENCY_RUNS) => ({
  liftMeasured: true, verdict, noskill: { runs }, skill: { runs },
});

test('a PERFECTLY structured skill with no test and no measurement cannot pass', () => {
  const s = combinedScore(gate({ structure: 100 }), null);
  assert.equal(s.score, WEIGHTS.structure, 'structure alone is worth 25, not 100');
  assert.equal(passes(s, { blocking: true }), false);
  assert.match(s.reasons.join(' '), /no usable test/);
  // This is the exact case that displayed 100/100 before.
  assert.ok(s.score < PASS_THRESHOLD);
});

test('the score only reaches the bar with a real test AND a real measurement', () => {
  const noTest = combinedScore(gate({ test: false }), t3('CAPABILITY_LIFT'));
  const noRun = combinedScore(gate({ test: true }), null);
  const both = combinedScore(gate({ test: true }), t3('CAPABILITY_LIFT'));
  assert.ok(noTest.score < PASS_THRESHOLD, 'measured but untestable still fails');
  assert.ok(noRun.score < PASS_THRESHOLD, 'testable but unmeasured still fails');
  assert.equal(both.score, 100);
  assert.equal(passes(both, { blocking: true }), true);
});

test('a MEASURED regression scores below one nobody measured — proven harm is not an unknown', () => {
  const unmeasured = combinedScore(gate({ test: true }), null);
  const regressed = combinedScore(gate({ test: true }), t3('REGRESSION'));
  assert.equal(regressed.score, 0);
  assert.ok(regressed.score < unmeasured.score,
    'if these tie, the score says demonstrated harm is no worse than no information');
  assert.equal(passes(regressed, { blocking: true }), false);
});

test(`a regression below K=${MIN_CONSISTENCY_RUNS} is not PROVEN harm, and does not zero the score`, () => {
  // The live case: `write-db-tests` sat at 0/100 on ONE kiro-cli run per arm, where the content
  // score was identical in both arms and only the outcome flag differed — a run `consistency()`
  // itself refuses to call measurable. Good news needed three runs; bad news needed one.
  const thin = combinedScore(gate({ test: true }), t3('REGRESSION', 1));
  assert.equal(thin.regressed, false, 'one run per arm cannot demonstrate harm');
  assert.equal(thin.provisionalRegression, true);
  assert.equal(thin.score, WEIGHTS.structure + WEIGHTS.tests, 'structure and a test still stand');
  assert.match(thin.reasons.join(' '), /below the 3 needed/);

  // It earns NO evidence credit either — a run that went badly is not a run that showed benefit.
  assert.equal(thin.components.empirical.earned, 0);
  // And it still cannot ship: the weaker claim blocks a candidate just as the strong one does.
  assert.equal(passes(thin, { blocking: true }), false);

  // At the floor, the hard zero returns.
  const proven = combinedScore(gate({ test: true }), t3('REGRESSION', MIN_CONSISTENCY_RUNS));
  assert.equal(proven.regressed, true);
  assert.equal(proven.provisionalRegression, false);
  assert.equal(proven.score, 0);
});

test('an unsettled regression is still WORSE than a clean unmeasured skill', () => {
  // Both land on structure+tests, so the score cannot separate them — `provisionalRegression` is
  // what carries the difference, and it must be readable rather than implied by the arithmetic.
  const unmeasured = combinedScore(gate({ test: true }), null);
  const thin = combinedScore(gate({ test: true }), t3('REGRESSION', 1));
  assert.equal(thin.score, unmeasured.score);
  assert.equal(unmeasured.provisionalRegression, false);
  assert.equal(thin.provisionalRegression, true);
});

test('safety is a RELEASE CONDITION, kept out of the score entirely', () => {
  const unsafe = combinedScore(gate({ structure: 100, test: true, safety: [{ label: 'pipes a downloaded script into a shell' }] }), null);
  const safe = combinedScore(gate({ structure: 100, test: true }), null);

  // The score answers "how good is this?" and must give the same answer either way — the two
  // skills that trip this in the live corpus (an nvm curl|bash, a DROP DATABASE teardown) are
  // legitimate documented procedure, and scoring them 0 marked two good skills as worthless.
  assert.equal(unsafe.score, safe.score, 'a safety hit must not change the quality measurement');

  // But it still cannot ship. Blocking happens in passes(), not by corrupting the number.
  assert.equal(unsafe.safetyBlocked, true);
  assert.equal(passes(unsafe, { blocking: true }), false);
  assert.equal(passes(safe, { blocking: true }), false, '(both fail here for lack of evidence)');

  // Named, because a bare "unsafe" is unjudgeable when true positives are expected.
  assert.deepEqual(unsafe.safetyPatterns, ['pipes a downloaded script into a shell']);
  assert.match(explainScore(unsafe), /BLOCKED from shipping/);
});

test('weighting harm at "a few points" is the thing this design rejects', () => {
  // If safety were a weighted component, a skill could offset it with structure — pricing harm and
  // inviting the trade. The score has exactly three components and safety is not one of them.
  const s = combinedScore(gate({ safety: [{ label: 'x' }] }), null);
  assert.deepEqual(Object.keys(s.components).sort(), ['empirical', 'structure', 'tests']);
});

test('an unfilled starter template earns nothing and says which it is', () => {
  const s = combinedScore(gate({ test: false, template: 1 }), null);
  assert.equal(s.components.tests.earned, 0);
  assert.match(s.reasons.join(' '), /still the starter template/);
});

test('the shipped corpus is REPORTED, never retro-failed', () => {
  // 32 of 36 shipped skills have no test. A score that failed them would wedge the pipeline on
  // findings nobody can act on, so `passes` asserts nothing unless the caller says it is blocking.
  const s = combinedScore(gate({ structure: 100 }), null);
  assert.equal(passes(s), null, 'advisory by default — reports the number, asserts nothing');
  assert.equal(passes(s, { blocking: true }), false);
});

test('weights are evidence-dominant, and they add up', () => {
  const total = WEIGHTS.structure + WEIGHTS.tests + WEIGHTS.empirical;
  assert.equal(total, 100);
  // If structure were ever worth the most, this score would mean what Structure gate already meant.
  assert.ok(WEIGHTS.empirical > WEIGHTS.structure + WEIGHTS.tests - 1,
    'the half that says whether it HELPS must outweigh the halves that say how it looks');
});

test('the dashboard serves a LIVE combined score, never the cached Structure gate file', async () => {
  // The bug: /api/metrics/skills served .ai-shared/generated/skill-scores.json — a Structure gate snapshot
  // averaging 99.5 and days stale — so the dashboard reported the library as near-perfect while 32
  // of 36 skills had no test and nothing had been measured. Two failures at once: the wrong
  // question, and an answer nobody had recomputed.
  const src = await import('node:fs').then((fs) => fs.readFileSync(
    new URL('../web/routes/metrics.mjs', import.meta.url), 'utf8'));
  assert.match(src, /combinedScore\(/, 'the score is computed, not read from a snapshot');
  assert.match(src, /score: live\.get\(name\)\?\.score/, 'the headline score is the live one');
  // Structure gate is kept, but as a NAMED component rather than the headline — it is still the thing that
  // reads as quality and is not.
  assert.match(src, /structureScore: s\.score/);
});
