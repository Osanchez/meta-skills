/**
 * skill-chat.test.mjs — the conversational authoring path, without calling a model.
 *
 * The properties worth pinning: it starts from the draft's REAL state, it never writes on its own,
 * and a reply that is not valid JSON still reaches the user instead of failing the turn.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { skillChatTurn, intakeChatTurn, buildChatMessages, buildChatContext, MAX_TURNS } from '../lib/skill-chat.mjs';
import { createCandidate, transition } from '../lib/candidates.mjs';
import { writeStagedSkill, listStagedTree } from '../lib/staging.mjs';
import { candidatePath, stagingSkillDir } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

function staged(skillName, gateResult) {
  const c = createCandidate({
    skillName, clusterId: `c-${randomHex(3)}`, clusterKind: 'authoring',
    brief: { purpose: 'Diagnose a stuck queue', failureMode: 'people restart before looking' },
  });
  writeStagedSkill(c.id, skillName, [{ path: 'SKILL.md', content: `---\nname: ${skillName}\n---\nbody\n` }]);
  transition(c.id, 'authoring'); transition(c.id, 'gated', { gateResult });
  return transition(c.id, 'awaiting_review', { gateResult });
}
const clean = (c) => {
  rmSync(candidatePath(c.id), { force: true });
  rmSync(stagingSkillDir(c.id, c.skillName), { recursive: true, force: true });
};

const FAILING = { rows: [{ id: 'tests', label: 'Tests — ships a test', pass: false, findings: ['none found'] }] };
const reply = (obj) => async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }] });

test('the agent is seeded with the brief, the files and the FAILING checks', (t) => {
  const c = staged(`ms-chat-${randomHex(4)}`, FAILING);
  t.after(() => clean(c));
  const ctx = buildChatContext(c);
  assert.match(ctx, /Diagnose a stuck queue/, 'the brief');
  assert.match(ctx, /people restart before looking/, 'the failure mode');
  assert.match(ctx, /SKILL\.md/, 'the current files');
  assert.match(ctx, /Tests — ships a test/, 'what is failing right now');
  assert.match(ctx, /found: none found/, 'and the specific finding');
});

test('the system prompt states the writable paths and refuses the generated dirs', (t) => {
  const c = staged(`ms-chat-${randomHex(4)}`, FAILING);
  t.after(() => clean(c));
  const [sys] = buildChatMessages({ candidate: c, message: 'hi' });
  assert.match(sys.content, /tests\/<anything>/);
  assert.match(sys.content, /Never reference \.claude\/skills\//);
  // The cheapest way to pass a check is to delete whatever trips it.
  assert.match(sys.content, /Do not weaken or delete content/);
  // And it must not promise that a placeholder test counts.
  assert.match(sys.content, /placeholders does not count|full of placeholders/i);
});

test('a turn PROPOSES files and writes nothing', async (t) => {
  const c = staged(`ms-chat-${randomHex(4)}`, FAILING);
  t.after(() => clean(c));

  const before = listStagedTree(c.id, c.skillName).files;
  const turn = await skillChatTurn(c.id, { message: 'write the test' }, {
    chatCompletion: reply({ reply: 'Here is a test.', files: [{ path: 'tests/x.md', content: 'body' }] }),
  });

  assert.equal(turn.reply, 'Here is a test.');
  assert.deepEqual(turn.files.map((f) => f.path), ['tests/x.md']);
  // The whole point: a chat must not rewrite a package under review on its own.
  assert.deepEqual(listStagedTree(c.id, c.skillName).files, before, 'nothing was written');
});

test('a conversational reply with no files is fine — it is not an authoring failure', async (t) => {
  const c = staged(`ms-chat-${randomHex(4)}`, FAILING);
  t.after(() => clean(c));
  const turn = await skillChatTurn(c.id, { message: 'why is it failing?' }, {
    chatCompletion: reply({ reply: 'Because it ships no test.' }),
  });
  assert.deepEqual(turn.files, []);
  assert.match(turn.reply, /no test/);
});

test('a non-JSON reply still reaches the user rather than failing the turn', async (t) => {
  const c = staged(`ms-chat-${randomHex(4)}`, FAILING);
  t.after(() => clean(c));
  const turn = await skillChatTurn(c.id, { message: 'hi' }, {
    chatCompletion: async () => ({ choices: [{ message: { content: 'just some prose' } }] }),
  });
  // Losing a useful answer to a formatting slip is worse than showing it unstructured.
  assert.equal(turn.structured, false);
  assert.match(turn.reply, /just some prose/);
});

test('the transcript is bounded, and the newest turn is last', (t) => {
  const c = staged(`ms-chat-${randomHex(4)}`, FAILING);
  t.after(() => clean(c));
  const history = Array.from({ length: MAX_TURNS + 10 }, (_, i) => ({ role: 'user', content: `turn ${i}` }));
  const [, user] = buildChatMessages({ candidate: c, history, message: 'newest' });
  // Re-sent every turn, so an unbounded transcript grows cost quadratically.
  assert.ok(!user.content.includes('turn 0'), 'the oldest turns are dropped');
  assert.ok(user.content.trim().endsWith('ENGINEER: newest'));
});

test('an empty message is refused before any model call', async (t) => {
  const c = staged(`ms-chat-${randomHex(4)}`, FAILING);
  t.after(() => clean(c));
  let called = false;
  await assert.rejects(
    () => skillChatTurn(c.id, { message: '   ' }, { chatCompletion: async () => { called = true; return {}; } }),
    /message is required/,
  );
  assert.equal(called, false, 'an empty prompt is pure spend');
});

// ── intake: the interview BEFORE a skill exists ──────────────────────────────

test('intake sees the existing library, so an overlap is caught before authoring', async () => {
  let saw = '';
  await intakeChatTurn({ message: 'a skill for report views' }, {
    existingSkills: ['report-view', 'ship-pr'],
    chatCompletion: async ({ messages }) => {
      saw = messages[1].content;
      return { choices: [{ message: { content: JSON.stringify({ reply: 'report-view already covers that.' }) } }] };
    },
  });
  // The duplicate gate would otherwise only report this after a draft had been authored and gated.
  assert.match(saw, /report-view/);
});

test('a proposal is offered only when COMPLETE and legally named', async () => {
  const turn = (proposal) => intakeChatTurn({ message: 'go' }, {
    existingSkills: [],
    chatCompletion: async () => ({ choices: [{ message: { content: JSON.stringify({ reply: 'x', proposal }) } }] }),
  });

  // A half-filled proposal would put a Create button in front of the engineer that the create
  // endpoint then rejects — the validation has to match, or the button lies.
  assert.equal((await turn({ skillName: 'BAD NAME', purpose: 'a'.repeat(30) })).proposal, null);
  assert.equal((await turn({ skillName: 'ok-name', purpose: 'too short' })).proposal, null);
  assert.equal((await turn(undefined)).proposal, null);

  const good = await turn({ skillName: 'diagnose-stuck-queue', purpose: 'a'.repeat(30), failureMode: 'f', testing: 't' });
  assert.equal(good.proposal.skillName, 'diagnose-stuck-queue');
});

test('intake asks rather than proposing on the first vague turn', async () => {
  const r = await intakeChatTurn({ message: 'something for queues' }, {
    existingSkills: [],
    chatCompletion: async () => ({ choices: [{ message: { content: JSON.stringify({ reply: 'What goes wrong today?' }) } }] }),
  });
  assert.equal(r.proposal, null, 'no Create button until there is something to create');
  assert.match(r.reply, /What goes wrong/);
});

test('intake refuses an empty message before any model call', async () => {
  let called = false;
  await assert.rejects(
    () => intakeChatTurn({ message: '  ' }, { chatCompletion: async () => { called = true; return {}; } }),
    /message is required/,
  );
  assert.equal(called, false);
});

test('intake is told to CONFIRM what it heard rather than re-ask it', async () => {
  // Found by running the interview by hand: re-asking a field the engineer had already covered
  // reads as not listening, and — more usefully — a confirmation invites the additions an open
  // question misses. There is usually more than one failure mode.
  let sys = '';
  await intakeChatTurn({ message: 'x' }, {
    existingSkills: [],
    chatCompletion: async ({ messages }) => {
      sys = messages[0].content;
      return { choices: [{ message: { content: '{"reply":"ok"}' } }] };
    },
  });
  assert.match(sys, /NEVER re-ask/);
  assert.match(sys, /anything ELSE applies/);
});
