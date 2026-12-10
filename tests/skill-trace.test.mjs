import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skillTrajectories, draftContractStub } from '../lib/skill-trace.mjs';

// A synthetic session where `demo` fires, then runs two commands. Short sessions fall below motif
// eligibility, so this exercises the unwindowed fallback (fire -> end) deterministically.
const session = (over = {}) => ({
  sessionId: 's1', finalizedAt: '2026-09-10T00:00:00Z', repoName: 'web-app', prompt: 'do it',
  steps: [
    { tool_name: 'Bash', tool_input: { command: 'ls' } },
    { tool_name: 'Skill', tool_input: { skill: 'demo' } },
    { tool_name: 'Bash', tool_input: { command: 'flagctl.sh enable team-alpha 1 feat' } },
    { tool_name: 'Bash', tool_input: { command: 'flagctl.sh check-feature team-alpha 1 feat' } },
  ],
  ...over,
});

test('skillTrajectories attributes the commands from the fire onward', () => {
  const cands = skillTrajectories([session()], 'demo');
  assert.equal(cands.length, 1);
  assert.equal(cands[0].commandCount, 2, 'the pre-fire "ls" is not attributed');
  assert.ok(cands[0].trace.some((l) => /flagctl\.sh enable/.test(l)));
  assert.ok(!cands[0].trace.some((l) => l === '$ ls'));
});

test('an openskills-read command counts as a fire', () => {
  const s = session({ steps: [
    { tool_name: 'Bash', tool_input: { command: 'npx openskills read demo' } },
    { tool_name: 'Bash', tool_input: { command: 'flagctl.sh config' } },
  ] });
  const cands = skillTrajectories([s], 'demo');
  assert.equal(cands.length, 1);
  assert.ok(cands[0].trace.some((l) => /flagctl\.sh config/.test(l)));
});

test('eval-provenance sessions are excluded from attribution', () => {
  const evalSession = session({ repoName: 'web-app-noskill-1' });
  assert.equal(skillTrajectories([evalSession], 'demo').length, 0);
});

test('a skill that never fired yields no candidates', () => {
  assert.equal(skillTrajectories([session()], 'ship-pr').length, 0);
  assert.equal(draftContractStub([session()], 'ship-pr'), null);
});

test('draftContractStub emits a case: happy block seeded with the attributed trace', () => {
  const draft = draftContractStub([session()], 'demo');
  assert.ok(draft.stub.includes('## case: happy'));
  assert.ok(draft.stub.includes('```trace'));
  assert.ok(/flagctl\.sh enable/.test(draft.stub));
});
