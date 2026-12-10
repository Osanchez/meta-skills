/**
 * skill-usage-history.test.mjs — a skill call maps to its session and the turn it happened under.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skillCallsInStep, skillsUsedInSession } from '../lib/context-signals.mjs';
import { skillUsageHistory, skillUsageSummary } from '../lib/skill-usage-history.mjs';

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('skillCallsInStep: the Skill tool, openskills read, and an INSTALLED SKILL.md read', () => {
  assert.deepEqual(skillCallsInStep({ tool_name: 'Skill', tool_input: { skill: 'ship-pr' } }), [{ skill: 'ship-pr', via: 'skill-tool' }]);
  assert.deepEqual(skillCallsInStep(bash('npx openskills read report-view')), [{ skill: 'report-view', via: 'openskills' }]);
  assert.deepEqual(skillCallsInStep({ tool_name: 'Read', tool_input: { file_path: '/home/u/web-app/.kiro/skills/write-db-tests/SKILL.md' } }),
    [{ skill: 'write-db-tests', via: 'read-skill-md' }]);
  assert.deepEqual(skillCallsInStep(bash('cat ~/.claude/skills/ship-pr/SKILL.md')), [{ skill: 'ship-pr', via: 'read-skill-md' }]);
  // Editing the canonical copy is not using the skill.
  assert.deepEqual(skillCallsInStep({ tool_name: 'Read', tool_input: { file_path: '/r/.ai-shared/skills/ship-pr/SKILL.md' } }), []);
  assert.deepEqual([...skillsUsedInSession({ steps: [bash('npx openskills read a-skill'), { tool_name: 'Skill', tool_input: { skill: 'b-skill' } }] })].sort(), ['a-skill', 'b-skill']);
});

test('skillUsageHistory: session, turn ask and time, subagent flag, context; eval runs left out', async () => {
  const sessions = [
    {
      sessionId: 's1', source: 'kiro', repoName: 'web-app', title: 'Fix the thing', ticket: 'PROJ-1', finalizedAt: '2026-09-01T00:00:00Z',
      turns: [{ turn: 1, ms: Date.parse('2026-09-01T10:00:00Z'), ask: 'please ship it', stepRuns: [[0, 1]], stepStart: 0, stepEnd: 1 }],
      steps: [bash('git status'), bash('npx openskills read ship-pr'), { ...bash('git push'), subagentOf: 'kiro-x' }],
    },
    { sessionId: 's2', repoName: 'web-app-noskill-1', finalizedAt: '2026-09-02T00:00:00Z', steps: [{ tool_name: 'Skill', tool_input: { skill: 'ship-pr' } }] },
  ];
  const r = await skillUsageHistory('ship-pr', { sessions });
  assert.equal(r.events.length, 1, 'the eval-worktree session is excluded');
  assert.equal(r.evalRunsExcluded, 1);
  const e = r.events[0];
  assert.equal(e.sessionId, 's1');
  assert.equal(e.ask, 'please ship it');
  assert.equal(e.at, '2026-09-01T10:00:00.000Z', 'time comes from the user turn');
  assert.equal(e.via, 'openskills');
  assert.equal(e.subagent, false);
  assert.deepEqual(e.context.map((c) => c.call), [false, true, false]);
});

test('skillUsageSummary: one count per session, newest call time, eval runs left out', async () => {
  const sessions = [
    {
      sessionId: 'a', repoName: 'web-app', finalizedAt: '2026-09-29T00:00:00Z',
      turns: [{ ms: Date.parse('2026-09-01T10:00:00Z'), stepRuns: [[0, 0]] }, { ms: Date.parse('2026-09-03T10:00:00Z'), stepRuns: [[1, 1]] }],
      steps: [bash('npx openskills read ship-pr'), { tool_name: 'Skill', tool_input: { skill: 'ship-pr' } }],
    },
    { sessionId: 'b', repoName: 'web-app', turns: [{ ms: Date.parse('2026-09-02T10:00:00Z'), stepRuns: [[0, 0]] }], steps: [bash('npx openskills read ship-pr')] },
    { sessionId: 'c', repoName: 'web-app-noskill-1', steps: [bash('npx openskills read ship-pr')] },
  ];
  const r = await skillUsageSummary({ sessions });
  assert.equal(r.observedSessions, 2);
  assert.deepEqual(r.bySkill['ship-pr'], { sessions: 2, lastUsedAt: '2026-09-03T10:00:00.000Z' },
    'two loads in one session count once; the time is the call, not the finalize time');
});
