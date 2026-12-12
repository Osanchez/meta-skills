import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAuthorMessages, buildReviseMessages, buildRetryMessages } from '../lib/prompt.mjs';

function fakeCluster(overrides = {}) {
  return { clusterId: 'authoring::repo::Bash', occurrences: 3, repoName: 'test-repo', ...overrides };
}

function fakeSessions() {
  return [
    {
      sessionId: 's1',
      outcome: 'success',
      steps: [{ tool_name: 'Bash', tool_input: { command: 'echo hi' }, tool_response: { stdout: 'hi', stderr: '' } }],
    },
  ];
}

test('buildAuthorMessages includes the skill name, cluster provenance, and the full RUBRIC', () => {
  const [system, user] = buildAuthorMessages({ skillName: 'my-new-skill', cluster: fakeCluster(), sessions: fakeSessions() });
  assert.equal(system.role, 'system');
  assert.match(system.content, /the meta-skills pipeline/);
  assert.equal(user.role, 'user');
  assert.match(user.content, /my-new-skill/);
  assert.match(user.content, /authoring::repo::Bash/);
  assert.match(user.content, /desc\.length/, 'must include the RUBRIC check ids verbatim');
  assert.match(user.content, /assets\.extracted/);
  assert.match(user.content, /echo hi/, 'must include the actual session command');
});

test('buildReviseMessages includes the live skill content to revise, not just the failures', () => {
  const [system, user] = buildReviseMessages({
    skillName: 'existing-skill',
    cluster: fakeCluster({ clusterId: 'heal::repo::Bash' }),
    sessions: fakeSessions(),
    liveSkillContent: '---\nname: existing-skill\n---\nORIGINAL BODY MARKER',
  });
  assert.match(system.content, /correlation is NOT proof/i);
  assert.match(user.content, /ORIGINAL BODY MARKER/);
  assert.match(user.content, /heal::repo::Bash/);
});

test('long session output is truncated for token cost, not silently dropped', () => {
  const hugeOutput = 'x'.repeat(5000);
  const sessions = [{ sessionId: 's1', outcome: 'success', steps: [{ tool_name: 'Bash', tool_input: { command: 'run' }, tool_response: { stdout: hugeOutput, stderr: '' } }] }];
  const small = [{ sessionId: 's1', outcome: 'success', steps: [{ tool_name: 'Bash', tool_input: { command: 'run' }, tool_response: { stdout: 'ok', stderr: '' } }] }];
  const [, user] = buildAuthorMessages({ skillName: 'x', cluster: fakeCluster(), sessions });
  const [, baseline] = buildAuthorMessages({ skillName: 'x', cluster: fakeCluster(), sessions: small });
  assert.match(user.content, /truncated/);
  // Measured as the DELTA against an otherwise identical prompt, not against a fixed slack budget.
  // A budget written as `hugeOutput.length + 3000` silently tracks the size of everything ELSE in
  // the prompt: adding the machine-read test format to it broke this test without anything about
  // truncation changing. The delta only moves if truncation itself does.
  const added = user.content.length - baseline.content.length;
  assert.ok(added < hugeOutput.length / 2,
    `the huge output must actually be cut down, not just annotated (added ${added} chars)`);
});

test('buildRetryMessages appends the prior assistant reply plus precise per-check feedback', () => {
  const priorMessages = buildAuthorMessages({ skillName: 'x', cluster: fakeCluster(), sessions: [] });
  const priorAssistantContent = '{"files":[{"path":"SKILL.md","content":"draft v1"}]}';
  const gateResult = {
    structureScore: 70,
    passingScore: 85,
    rows: [
      { id: 'schema', label: 'Schema — schema', pass: true },
      { id: 'structure.trigger.negative', label: 'negative trigger language', pass: false },
    ],
  };

  const retried = buildRetryMessages(priorMessages, priorAssistantContent, gateResult);
  assert.equal(retried.length, priorMessages.length + 2);
  assert.equal(retried[retried.length - 2].role, 'assistant');
  assert.equal(retried[retried.length - 2].content, priorAssistantContent);
  assert.equal(retried[retried.length - 1].role, 'user');
  assert.match(retried[retried.length - 1].content, /\[structure\.trigger\.negative\]/);
  assert.doesNotMatch(retried[retried.length - 1].content, /\[schema\]/, 'a PASSING check must not show up as feedback to fix');
});

test('the author prompt carries Schema gate prohibited patterns, straight from the gate', async () => {
  // Without these in the prompt the model cannot comply, and it fails for a predictable reason: the
  // sessions it learns from are real transcripts full of .claude/skills/ paths and home directories.
  // One real run scored Structure gate at 100/100 and was still rejected for "references .claude/skills/".
  const { PROHIBITED_IN_SKILLS } = await import('../tooling/validate.mjs');
  const messages = buildAuthorMessages({
    skillName: 'probe',
    cluster: { clusterId: 'c', occurrences: 3, repoName: 'repo' },
    sessions: [],
  });
  const user = messages[1].content;

  assert.match(user, /Hard constraints/);
  for (const { label } of PROHIBITED_IN_SKILLS) {
    assert.ok(user.includes(label), `prompt must list the prohibited pattern: ${label}`);
  }
  // And it must say WHY the transcript is not a template to copy.
  assert.match(user, /real transcript/i);
});

test('every DO_NOT_CAPTURE label appears in author, brief and each revise mode', async () => {
  const { DO_NOT_CAPTURE } = await import('../lib/capture-rules.mjs');
  const { buildBriefMessages, REVISE_MODES } = await import('../lib/prompt.mjs');
  assert.deepEqual(REVISE_MODES, ['heal', 'correction', 'extend', 'consolidate']);
  const prompts = {
    author: buildAuthorMessages({ skillName: 'p', cluster: fakeCluster(), sessions: [] }),
    brief: buildBriefMessages({ skillName: 'p', brief: { purpose: 'x' }, guideExcerpt: '' }),
  };
  for (const mode of REVISE_MODES) {
    prompts[mode] = buildReviseMessages({
      skillName: 'p', cluster: fakeCluster(), sessions: fakeSessions(), liveSkillContent: 'LIVE', mode,
      corrections: ['s1#turn4'], members: [{ skill: 'a', skillContent: 'A BODY', contractContent: 'A CONTRACT' }],
    });
  }
  for (const [name, msgs] of Object.entries(prompts)) {
    const text = msgs.map((m) => m.content).join('\n');
    for (const { label } of DO_NOT_CAPTURE) assert.ok(text.includes(label), `${name} must list: ${label}`);
    assert.doesNotMatch(text, /\{\{[A-Z_]+\}\}/, `${name} left a placeholder unfilled`);
  }
  assert.match(prompts.consolidate[1].content, /A CONTRACT/);
  assert.match(prompts.correction[1].content, /s1#turn4/);
  assert.match(prompts.extend[0].content, /MODE extend/);
  assert.throws(() => buildReviseMessages({ skillName: 'p', cluster: fakeCluster(), sessions: [], liveSkillContent: '', mode: 'nope' }));
});
