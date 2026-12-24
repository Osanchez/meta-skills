import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrichSteps, windowTurns, withStoredTranscriptParts, isFollowUp } from '../lib/transcript-turns.mjs';
import { backfillTranscript } from '../lib/backfill-transcript.mjs';
import { redactStep } from '../lib/redact.mjs';
import { skillTrajectories } from '../lib/skill-trace.mjs';
import { runGates } from '../lib/gates.mjs';
import { withLiveEvals } from '../lib/author.mjs';
import { buildBriefMessages } from '../lib/prompt.mjs';
import { contractReality } from '../bench/lib/contract-reality.mjs';
import { parseContract, calibrateContract, contractHash, starterContract } from '../bench/lib/contract.mjs';
import { scoreTrajectory, parseTranscriptDSL } from '../bench/lib/trajectory.mjs';

function tmp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n');

const CLAUDE_ROWS = [
  { type: 'user', timestamp: '2026-09-20T10:00:00Z', message: { content: 'turn on the feature for account 7' } },
  { type: 'assistant', timestamp: '2026-09-20T10:00:01Z', message: { content: [
    { type: 'text', text: 'I will dry-run first and show you the request.' },
    { type: 'tool_use', id: 'toolu_01A', name: 'Bash', input: { command: 'flagctl.sh add-account 7' } },
  ] } },
  { type: 'assistant', timestamp: '2026-09-20T10:00:05Z', message: { content: [
    { type: 'tool_use', id: 'toolu_01B', name: 'Bash', input: { command: 'flagctl.sh enable 7' } },
  ] } },
  { type: 'assistant', timestamp: '2026-09-20T10:00:09Z', message: { content: [
    { type: 'text', text: 'Enabled. Please confirm it shows up for the account.' },
  ] } },
];

const KIRO_ROWS = [
  { kind: 'Prompt', data: { content: [{ kind: 'text', data: 'review the commit' }], meta: { timestamp: 1790000000 } } },
  { kind: 'AssistantMessage', data: { content: [
    { kind: 'thinking', data: { text: '' } },
    { kind: 'text', data: 'I will read the diff first.' },
    { kind: 'toolUse', data: { toolUseId: 'toolu_bdrk_01FUBMxEUrxHhdEZMYnZsNHy', name: 'shell' } },
  ] } },
  { kind: 'ToolResults', data: { content: [{ kind: 'toolResult', data: { toolUseId: 'toolu_bdrk_01FUBMxEUrxHhdEZMYnZsNHy' } }] } },
  { kind: 'AssistantMessage', data: { content: [{ kind: 'text', data: 'The commit looks correct.' }] } },
];

test('Claude transcript: agent text is anchored to the tool call it precedes, and the closing reply to the last one', (t) => {
  const dir = tmp(t, 'said-claude-');
  const path = join(dir, 's.jsonl');
  writeFileSync(path, jsonl(CLAUDE_ROWS));
  const e = enrichSteps({ sessionId: 's', steps: [{ tool_use_id: 'toolu_01A' }, { tool_use_id: 'toolu_01B' }] },
    { transcript: { path, format: 'claude' } });
  assert.deepEqual(e.steps[0].saidBefore, ['I will dry-run first and show you the request.']);
  assert.deepEqual(e.steps[1].saidBefore, []);
  assert.deepEqual(e.steps[1].saidAfter, ['Enabled. Please confirm it shows up for the account.']);
  assert.equal(e.said.texts, 2);
  const w = windowTurns({ startStep: 0, endStep: 1 }, null, { enrichment: e });
  assert.deepEqual(w.said.map((x) => x.when), ['before', 'after']);
});

test('Kiro transcript: the same anchoring, keyed on a Bedrock tool id', (t) => {
  const dir = tmp(t, 'said-kiro-');
  const path = join(dir, 'k.jsonl');
  writeFileSync(path, jsonl(KIRO_ROWS));
  const e = enrichSteps({ sessionId: 'kiro-k', steps: [{ tool_use_id: 'toolu_bdrk_01FUBMxEUrxHhdEZMYnZsNHy' }] },
    { transcript: { path, format: 'kiro' } });
  assert.equal(e.joined, 1, 'the step joins its turn');
  assert.deepEqual(e.steps[0].saidBefore, ['I will read the diff first.']);
  assert.deepEqual(e.steps[0].saidAfter, ['The commit looks correct.']);
});

test('agent text is redacted at extraction, and a credential-shaped text is dropped, never passed through', (t) => {
  const dir = tmp(t, 'said-redact-');
  const path = join(dir, 's.jsonl');
  const key = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
  writeFileSync(path, jsonl([
    CLAUDE_ROWS[0],
    { type: 'assistant', message: { content: [
      { type: 'text', text: `export AWS_ACCESS_KEY_ID=${key}` },
      { type: 'tool_use', id: 'toolu_01A', name: 'Bash', input: {} },
    ] } },
  ]));
  const e = enrichSteps({ sessionId: 's', steps: [{ tool_use_id: 'toolu_01A' }] }, { transcript: { path, format: 'claude' } });
  assert.ok(!JSON.stringify(e.steps).includes(key), 'the raw key never reaches a step');
});

test('hook and Kiro text is redacted before it is cut: a key across the cut leaves no part of itself', (t) => {
  const dir = tmp(t, 'said-cut-');
  const key = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
  const xml = 'q7w8e9r0t1y2u3i4o5p6';
  const across = (max, secret) => `${'lorem ipsum '.repeat(1000).slice(0, max - 11)} ${secret} and more`;
  const said = across(4000, key);
  const ask = across(8000, key);
  const paste = `why does it fail?\n$ ${across(3998, key)}`;
  const claude = join(dir, 's.jsonl');
  writeFileSync(claude, jsonl([
    { type: 'user', message: { content: ask } },
    { type: 'assistant', message: { content: [{ type: 'text', text: said }, { type: 'tool_use', id: 'toolu_01A', name: 'Bash', input: {} }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: across(4000, `<password>${xml}`) }] } },
    { type: 'user', message: { content: paste } },
  ]));
  const kiro = join(dir, 'k.jsonl');
  writeFileSync(kiro, jsonl([
    { kind: 'Prompt', data: { content: [{ kind: 'text', data: ask }] } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'text', data: said }, { kind: 'toolUse', data: { toolUseId: 'toolu_01A' } }] } },
    { kind: 'ToolResults', data: { content: [{ kind: 'toolResult', data: { toolUseId: 'toolu_01A' } }] } },
  ]));
  for (const transcript of [{ path: claude, format: 'claude' }, { path: kiro, format: 'kiro' }]) {
    const stored = withStoredTranscriptParts({ sessionId: 's', steps: [{ tool_use_id: 'toolu_01A' }] }, { transcript });
    const json = JSON.stringify(stored);
    for (const secret of [key, xml]) for (let i = 0; i + 6 <= secret.length; i++) assert.ok(!json.includes(secret.slice(i, i + 6)), `${transcript.format}: part of a secret survived`);
    const before = stored.steps[0].said.before[0];
    assert.ok(before.length <= 4000 && before.length > 3900, 'the text itself is kept');
    assert.ok(stored.turns[0].ask.length <= 8000 && stored.turns[0].ask.length > 7900);
    assert.equal(stored.agentText.dropped, 0);
  }
});

test('capture keeps a Kiro/Bedrock tool id — it is the join key, and redacting it cost 18 sessions their turns', () => {
  const id = 'toolu_bdrk_01FUBMxEUrxHhdEZMYnZsNHy';
  const r = redactStep({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'ls' } });
  assert.equal(r.dropped, false);
  assert.equal(r.step.tool_use_id, id);
});

test('output_must / output_must_not score what a tool RETURNED; `<` lines attach output to the step above', () => {
  const spec = { name: 'x', trajectory: {
    requiredCommands: [{ name: 'curl', pattern: 'curl' }],
    outputMust: [{ name: '200', pattern: 'HTTP/1\\.1 200' }],
    outputMustNot: [{ name: '5xx', pattern: 'HTTP/1\\.1 5\\d\\d' }],
  } };
  const good = parseTranscriptDSL('$ curl -si http://x/health\n< HTTP/1.1 200 OK\n< ok');
  assert.equal(good[0].output, 'HTTP/1.1 200 OK\nok');
  assert.equal(scoreTrajectory(spec, good).status, 'pass');
  assert.equal(scoreTrajectory(spec, parseTranscriptDSL('$ curl -si http://x/health\n< HTTP/1.1 502 Bad Gateway')).status, 'fail');
  // A live captured step: stdout is the output.
  const live = [{ tool_name: 'Bash', tool_input: { command: 'curl -si x' }, tool_response: { stdout: 'HTTP/1.1 200 OK' } }];
  assert.equal(scoreTrajectory(spec, live).status, 'pass');
});

test('a contract with no output keys hashes exactly as before — existing results stay fresh', () => {
  const base = starterContract().replace(/^output_must:.*\n\s+- expected success output\n/m, '');
  const a = parseContract(base).contract;
  const b = parseContract(base.replace('forbidden:               # the unsafe path', 'output_must_not:\nforbidden:               # the unsafe path')).contract;
  assert.ok(a && b);
  assert.equal(contractHash(a), contractHash(b), 'an empty output list is not a ruler change');
  const c = parseContract(starterContract()).contract;
  assert.notEqual(contractHash(a), contractHash(c), 'a real output_must is');
  assert.equal(calibrateContract(c).calibrated, true, 'the template calibrates with its output_must');
});

const MENTION_CONTRACT = `---
skill: demo
type: action
mutation: true
---
## case: gated
\`\`\`yaml
trigger: fire
required:
  - tool enable
must_mention:
  - confirm
\`\`\`
\`\`\`trace
skill: demo
> please confirm
$ tool enable
\`\`\`
`;

test('reality: must_mention is checked against real agent text, and set aside — not failed — with no transcript', (t) => {
  const dir = tmp(t, 'said-reality-');
  const skillDir = join(dir, 'skill');
  mkdirSync(skillDir);
  writeFileSync(join(skillDir, 'eval-contract.md'), MENTION_CONTRACT);
  const path = join(dir, 's.jsonl');
  writeFileSync(path, jsonl([
    { type: 'user', message: { content: 'enable it' } },
    { type: 'assistant', message: { content: [
      { type: 'text', text: 'Please confirm before I enable.' },
      { type: 'tool_use', id: 'toolu_01E', name: 'Bash', input: {} },
    ] } },
  ]));
  const session = (id) => ({ sessionId: id, finalizedAt: '2026-09-20T00:00:00Z', repoName: 'web-app', steps: [
    { tool_name: 'Skill', tool_input: { skill: 'demo' }, tool_use_id: 'toolu_01S' },
    { tool_name: 'Bash', tool_input: { command: 'tool enable' }, tool_use_id: 'toolu_01E' },
  ] });

  const withText = skillTrajectories([session('said-1')], 'demo', { transcriptOpts: { transcript: { path, format: 'claude' } } });
  assert.equal(withText[0].said, true);
  assert.ok(withText[0].trace.includes('> Please confirm before I enable.'));

  const r = contractReality([session('said-2')], skillDir, 'demo');
  // No transcript for this id on disk: the mention cannot be checked, so it is counted, not failed.
  assert.equal(r.verdict, 'accepted');
  assert.equal(r.mentionsUnverified, 1);
});

test('Contract gate blocks a candidate with no calibrated eval-contract.md, and passes one that has it', async (t) => {
  const dir = tmp(t, 'contractGate-');
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: x\n---\nbody\n');
  const row = async () => (await runGates(dir, 'demo', { requireTests: true })).rows.find((r) => r.id === 'contract');

  assert.equal((await row()).pass, false);
  assert.match((await row()).findings.join(' '), /no eval-contract\.md/);

  writeFileSync(join(dir, 'eval-contract.md'), starterContract().replaceAll('<skill-name>', 'demo'));
  assert.match((await row()).findings.join(' '), /starter template/);

  writeFileSync(join(dir, 'eval-contract.md'), MENTION_CONTRACT);
  const ok = await row();
  assert.equal(ok.pass, true, ok.findings.join('; '));
  assert.equal(ok.advisory, false);
});

test('a heal draft keeps the live skill\'s contract and validation files it did not rewrite', () => {
  const files = withLiveEvals([{ path: 'SKILL.md', content: 'x' }], 'write-skill-contract');
  assert.ok(files.some((f) => f.path === 'eval-contract.md'), 'live contract carried forward');
  const own = withLiveEvals([{ path: 'SKILL.md', content: 'x' }, { path: 'eval-contract.md', content: 'mine' }], 'write-skill-contract');
  assert.equal(own.filter((f) => f.path === 'eval-contract.md').length, 1);
  assert.equal(own.find((f) => f.path === 'eval-contract.md').content, 'mine', 'a rewritten contract is kept as written');
});

test('the brief prompt now shows the contract format — a brief draft could not pass the contract or tests gate without it', () => {
  const user = buildBriefMessages({ skillName: 'x', brief: { purpose: 'p' } })[1].content;
  assert.match(user, /eval-contract\.md/);
  assert.match(user, /output_must/);
  assert.match(user, /tests\/<name>\.example\.md/);
});

test('autofix teaches the CURRENT formats: the contract when Contract gate fails, and no retired fixtures layout', async () => {
  const { buildAutofixMessages } = await import('../lib/autofix.mjs');
  const user = buildAutofixMessages({ skillName: 'demo', content: 'x', failedRows: [{ id: 'contract', label: 'Contract gate', findings: ['no eval-contract.md'] }] })[1].content;
  assert.match(user, /## case: happy/, 'the contract format is shown');
  assert.match(user, /tests\/<name>\.example\.md/);
  assert.doesNotMatch(user, /tests\/fixtures\/<name>\/positive/, 'the retired layout is not taught');
  const plain = buildAutofixMessages({ skillName: 'demo', content: 'x', failedRows: [{ id: 'structure.desc.length', label: 'desc' }] })[1].content;
  assert.doesNotMatch(plain, /## case: happy/, 'no contract format when Contract gate passed');
});

test('agent text is stored on the steps, and read back once the transcript is gone', (t) => {
  const dir = tmp(t, 'said-store-');
  const path = join(dir, 's.jsonl');
  writeFileSync(path, jsonl(CLAUDE_ROWS));
  const session = { sessionId: 'store-1', steps: [{ tool_use_id: 'toolu_01A' }, { tool_use_id: 'toolu_01B' }, { tool_use_id: 'toolu_01Z' }] };
  const stored = withStoredTranscriptParts(session, { transcript: { path, format: 'claude' } });
  assert.deepEqual(stored.steps[0].said, { before: ['I will dry-run first and show you the request.'], after: [] });
  assert.equal(stored.steps[2].said, undefined, 'a step with no text carries no empty field');
  assert.equal(stored.agentText.stepsWithText, 2);

  // The transcript is deleted: point the reader at an empty root.
  const empty = tmp(t, 'said-gone-');
  const e = enrichSteps({ ...session, steps: stored.steps, turns: stored.turns, agentText: stored.agentText }, { claudeRoot: empty, kiroRoot: empty });
  assert.equal(e.found, false);
  assert.equal(e.said.source, 'stored');
  assert.deepEqual(e.steps[1].saidAfter, ['Enabled. Please confirm it shows up for the account.']);
});

test('backfill stores text only where a transcript exists, skips what is stored, and writes nothing on a dry run', async (t) => {
  const dir = tmp(t, 'said-backfill-');
  const path = join(dir, 's.jsonl');
  writeFileSync(path, jsonl(CLAUDE_ROWS));
  const saved = [];
  const sessions = [
    { sessionId: 'has', steps: [{ tool_use_id: 'toolu_01A' }] },
    { sessionId: 'done', turns: [], agentText: { texts: 1 }, steps: [] },
  ];
  const r = await backfillTranscript({ sessions, save: async (s) => saved.push(s), transcriptOpts: { transcript: { path, format: 'claude' } } });
  assert.deepEqual(r.stored.map((s) => s.sessionId), ['has']);
  assert.equal(r.alreadyStored, 1);
  assert.equal(saved[0].steps[0].said.before[0], 'I will dry-run first and show you the request.');

  const none = tmp(t, 'said-none-');
  const r2 = await backfillTranscript({ sessions: [{ sessionId: 'gone', steps: [] }], save: async () => { throw new Error('must not save'); }, transcriptOpts: { claudeRoot: none, kiroRoot: none } });
  assert.deepEqual(r2.noTranscript, ['gone']);

  const r3 = await backfillTranscript({ dryRun: true, sessions: [{ sessionId: 'dry', steps: [{ tool_use_id: 'toolu_01A' }] }], save: async () => { throw new Error('dry run wrote'); }, transcriptOpts: { transcript: { path, format: 'claude' } } });
  assert.equal(r3.stored.length, 1);
});


const MULTI_ASK_ROWS = [
  { type: 'user', timestamp: '2026-09-20T10:00:00Z', message: { content: 'why is the ingestor idle?' } },
  { type: 'assistant', timestamp: '2026-09-20T10:00:01Z', message: { content: [{ type: 'text', text: 'Because S3 is unset. Want me to fix it?' }] } },
  { type: 'user', timestamp: '2026-09-20T10:01:00Z', message: { content: 'yes' } },
  { type: 'assistant', timestamp: '2026-09-20T10:01:01Z', message: { content: [{ type: 'tool_use', id: 'toolu_01F', name: 'Bash', input: {} }] } },
  { type: 'assistant', timestamp: '2026-09-20T10:01:05Z', message: { content: [{ type: 'text', text: 'Fixed.' }] } },
  { type: 'user', timestamp: '2026-09-20T10:05:00Z', message: { content: 'now write the jira comment for PROJ-1' } },
  { type: 'assistant', timestamp: '2026-09-20T10:05:01Z', message: { content: [{ type: 'tool_use', id: 'toolu_01J', name: 'Bash', input: {} }] } },
];

test('stored turns: one per prompt, with its steps, its no-tool reply, and follow-ups marked', (t) => {
  const dir = tmp(t, 'turns-');
  const path = join(dir, 's.jsonl');
  writeFileSync(path, jsonl(MULTI_ASK_ROWS));
  const session = { sessionId: 'turns-1', steps: [{ tool_use_id: 'toolu_01F' }, { tool_use_id: 'toolu_01J' }] };
  const { turns } = withStoredTranscriptParts(session, { transcript: { path, format: 'claude' } });
  assert.deepEqual(turns.map((x) => [x.ask, x.followUp, x.stepStart, x.stepEnd]), [
    ['why is the ingestor idle?', false, null, null],
    ['yes', true, 0, 0],
    ['now write the jira comment for PROJ-1', false, 1, 1],
  ]);
  assert.equal(turns[0].reply, 'Because S3 is unset. Want me to fix it?', 'a turn that ran no tool keeps its answer');
  assert.equal(turns[1].reply, 'Fixed.');

  // With the transcript gone, the stored turns answer — and a window opening on "yes" reports the
  // question it continued, not "yes".
  const empty = tmp(t, 'turns-gone-');
  const stored = withStoredTranscriptParts(session, { transcript: { path, format: 'claude' } });
  const e = enrichSteps({ ...session, steps: stored.steps, turns: stored.turns }, { claudeRoot: empty, kiroRoot: empty });
  assert.equal(e.turnsSource, 'stored');
  const w = windowTurns({ startStep: 0, endStep: 0 }, null, { enrichment: e });
  assert.equal(w.asked, 'why is the ingestor idle?');
  assert.deepEqual(w.askedFollowUp, { turn: 2, text: 'yes' });
});

test('a follow-up is an assent or a nudge — not a new instruction that happens to start politely', () => {
  for (const yes of ['yes', 'Yes build all 3', 'Just option 1', 'continue, i accidently stopped you', 'try again', 'go ahead', 'lgtm']) {
    assert.equal(isFollowUp(yes), true, yes);
  }
  for (const no of ['please test the fix locally', 'commit and push', 'okay lets fix it', 'please fix all coderabbit pr comments',
    'yes and also rewrite the whole ingestion layer so it handles retries and backoff properly', 'why is it idle?']) {
    assert.equal(isFollowUp(no), false, no);
  }
});

test('a follow-up prompt does not cut a window; a new ask at the same point still does', async () => {
  const { boundaryAt, CUT_THRESHOLD } = await import('../lib/motifs.mjs');
  const runs = [
    { endTs: '2026-09-20T10:00:10Z', startTs: '2026-09-20T10:00:00Z' },
    { startTs: '2026-09-20T10:01:10Z', endTs: '2026-09-20T10:01:20Z' },
  ];
  const at = Date.parse('2026-09-20T10:01:00Z');
  const followUp = boundaryAt(runs, 1, { promptBoundaryMs: [at], followUpPromptMs: [at] });
  assert.ok(followUp.score < CUT_THRESHOLD, 'a "yes" continues the ask in flight');
  assert.ok(followUp.reasons.includes('user-turn-followup'));
  const newAsk = boundaryAt(runs, 1, { promptBoundaryMs: [at], followUpPromptMs: [] });
  assert.equal(newAsk.score, 1);
});
