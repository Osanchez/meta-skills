import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctionsInSession, detectCorrectionHeals, classifyCorrection } from '../lib/corrections.mjs';

const SKILLS = ['deploy-helper', 'db-tool'];
const opts = { skillNames: SKILLS };
const cfg = (over = {}) => ({
  corrections: { enabled: true, windowTurns: 1, minSessions: 2, minRate: 0.25, ...over },
  clustering: { heal: { windowDays: 30 } },
});
const fire = (skill) => ({ tool_name: 'Skill', tool_input: { skill } });
const turn = (ask, extra = {}) => ({ ask, pasted: false, stepRuns: [], reply: null, ...extra });

function session(id, turns, skill = 'deploy-helper', over = {}) {
  return {
    sessionId: id, finalizedAt: new Date().toISOString(), repoName: 'r',
    steps: [fire(skill)],
    turns: [turn('deploy it', { stepRuns: [[0, 0]] }), ...turns],
    ...over,
  };
}

test('fire then a negating turn is one correction, by reference only', () => {
  const s = session('a', [turn('no, use the staging DB')]);
  const r = correctionsInSession(s, cfg(), opts);
  assert.deepEqual(r, [{ skill: 'deploy-helper', fireStep: 0, fireTurn: 0, correctionTurn: 1, cls: 'negate' }]);
  assert.ok(!JSON.stringify(r).includes('staging'));
});

test('assent after a fire is not a correction', () => {
  assert.equal(correctionsInSession(session('a', [turn('ok')]), cfg(), opts).length, 0);
});

test('bare "no" after an agent question is an answer', () => {
  const s = session('a', [turn('no')]);
  s.turns[0].reply = 'Push now?';
  assert.equal(correctionsInSession(s, cfg(), opts).length, 0);
  s.turns[0].reply = 'Pushed.';
  assert.equal(correctionsInSession(s, cfg(), opts).length, 1);
});

test('pasted output is skipped', () => {
  assert.equal(correctionsInSession(session('a', [turn("don't touch this", { pasted: true })]), cfg(), opts).length, 0);
});

test('window: a correction two turns later is outside windowTurns 1', () => {
  const s = session('a', [turn('looks fine, next'), turn('undo that')]);
  assert.equal(correctionsInSession(s, cfg(), opts).length, 0);
  assert.equal(correctionsInSession(s, cfg({ windowTurns: 2 }), opts).length, 1);
});

test('skills outside the library are ignored', () => {
  const s = session('a', [turn('stop')], 'not-in-library');
  assert.equal(correctionsInSession(s, cfg(), opts).length, 0);
});

test('lexicon classes', () => {
  assert.equal(classifyCorrection('stop that'), 'stop');
  assert.equal(classifyCorrection("Don't do that"), 'dont');
  assert.equal(classifyCorrection('please revert the change'), 'undo');
  assert.equal(classifyCorrection('instead, use yarn'), 'redirect');
  assert.equal(classifyCorrection('looks good'), null);
});

test('disabled and missing turns yield nothing', () => {
  assert.equal(correctionsInSession(session('a', [turn('no')]), cfg({ enabled: false }), opts).length, 0);
  assert.equal(correctionsInSession({ ...session('a', []), turns: undefined }, cfg(), opts).length, 0);
});

const corrected = (id) => session(id, [turn('no, wrong one')]);
const clean = (id) => session(id, [turn('thanks, carry on')]);

test('aggregation: minSessions boundary', () => {
  const two = detectCorrectionHeals([corrected('a'), corrected('b')], cfg(), opts);
  assert.equal(two.length, 1);
  assert.equal(two[0].clusterId, 'correction::deploy-helper');
  assert.equal(two[0].kind, 'heal');
  assert.equal(two[0].correctedSessions, 2);
  assert.equal(detectCorrectionHeals([corrected('a'), clean('b')], cfg(), opts).length, 0);
});

test('aggregation: minRate boundary (2 of 8 = 0.25 raises, 2 of 9 does not)', () => {
  const mk = (n) => [corrected('a'), corrected('b'), ...Array.from({ length: n - 2 }, (_, i) => clean(`c${i}`))];
  assert.equal(detectCorrectionHeals(mk(8), cfg(), opts).length, 1);
  assert.equal(detectCorrectionHeals(mk(9), cfg(), opts).length, 0);
});

test('old sessions fall outside the window; no-turn sessions are counted apart', () => {
  const old = corrected('o'); old.finalizedAt = new Date(Date.now() - 60 * 86400000).toISOString();
  assert.equal(detectCorrectionHeals([old, corrected('b')], cfg(), opts).length, 0);
  const lost = { ...clean('l'), turns: undefined };
  const r = detectCorrectionHeals([corrected('a'), corrected('b'), lost], cfg(), opts);
  assert.equal(r[0].noTurnData, 1);
  assert.equal(r[0].fires, 2);
});

test('clusterId namespace never collides with heal:: or canary::', () => {
  const r = detectCorrectionHeals([corrected('a'), corrected('b')], cfg(), opts);
  for (const c of r) assert.ok(!/^(heal|canary)::/.test(c.clusterId));
});

test('output carries no user text', () => {
  const r = detectCorrectionHeals([corrected('a'), corrected('b')], cfg(), opts);
  assert.ok(!JSON.stringify(r).includes('wrong one'));
});
