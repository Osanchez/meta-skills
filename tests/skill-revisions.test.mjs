import { test } from 'node:test';
import assert from 'node:assert/strict';
import { revisionsFor, reuseAfter } from '../lib/skill-revisions.mjs';

const skill = 'ms-test-rev';
const cand = (id, mergedAt, extra = {}) => ({ id, skillName: skill, status: 'merged', mergedAt, ...extra });
function sess(id, finalizedAt, name = skill) {
  return {
    sessionId: id, finalizedAt, outcome: 'success',
    steps: [{ ts: finalizedAt, tool_name: 'Skill', tool_use_id: 't', tool_input: { skill: name }, tool_response: {} }],
  };
}

test('revisionsFor: numbers merged candidates by mergedAt and chains windows; ignores other skills and non-merged', () => {
  const revs = revisionsFor(skill, [
    cand('c3', '2026-03-01T00:00:00.000Z'),
    cand('c1', '2026-01-01T00:00:00.000Z'),
    cand('c2', '2026-02-01T00:00:00.000Z'),
    { ...cand('x', '2026-01-15T00:00:00.000Z'), status: 'failed' },
    { ...cand('y', '2026-01-16T00:00:00.000Z'), skillName: 'other' },
  ]);
  assert.deepEqual(revs.map((r) => [r.candidateId, r.generation, r.of]), [['c1', 1, 3], ['c2', 2, 3], ['c3', 3, 3]]);
  assert.equal(revs[0].to, '2026-02-01T00:00:00.000Z');
  assert.equal(revs[2].to, null);
});

test('reuseAfter: counts per window, half-open at the boundary, and never double-counts a replay', () => {
  const revs = revisionsFor(skill, [cand('c1', '2026-01-01T00:00:00.000Z'), cand('c2', '2026-02-01T00:00:00.000Z')]);
  const sessions = [
    sess('a', '2025-12-31T00:00:00.000Z'),
    sess('b', '2026-01-10T00:00:00.000Z'),
    sess('c', '2026-02-01T00:00:00.000Z'), // exactly at c2's merge: belongs to rev 2
    sess('d', '2026-02-05T00:00:00.000Z'),
    sess('e', '2026-02-06T00:00:00.000Z', 'other'),
  ];
  const once = reuseAfter(revs, sessions);
  assert.equal(once[0].invocations, 1);
  assert.equal(once[1].invocations, 2);
  assert.equal(once[1].firstReuseAt, '2026-02-01T00:00:00.000Z');
  assert.equal(once[1].lastReuseAt, '2026-02-05T00:00:00.000Z');
  const replayed = reuseAfter(revs, [...sessions, ...sessions]);
  assert.deepEqual(replayed, once);
});

test('reuseAfter: a revision with no use reports zero and null timestamps', () => {
  const revs = revisionsFor(skill, [cand('c1', '2026-01-01T00:00:00.000Z')]);
  assert.deepEqual(reuseAfter(revs, []), [{ generation: 1, invocations: 0, firstReuseAt: null, lastReuseAt: null }]);
});
