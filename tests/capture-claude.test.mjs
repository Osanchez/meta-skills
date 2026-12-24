/** The Claude Code adapter. Every transcript here is invented and written to a temp folder. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { adapter } from '../lib/capture/adapters/claude.mjs';
import { buildRecord } from '../lib/capture/record.mjs';

const SID = '00000000-0000-4000-8000-000000000001';
const T0 = Date.parse('2026-09-01T10:00:00Z');
const CWD = '/work/demo';

let uid = 0;
const row = (type, at, message, over = {}) => ({
  uuid: `u${uid += 1}`, sessionId: SID, type, timestamp: new Date(T0 + at * 1000).toISOString(), cwd: CWD, version: '9.9.9',
  message: { role: type, content: message }, ...over,
});
const user = (at, content, over) => row('user', at, content, over);
const human = (at, content, over) => user(at, content, { origin: { kind: 'human' }, ...over });
const says = (at, text) => row('assistant', at, [{ type: 'text', text }]);
const call = (at, id, name = 'Bash', input = { command: `echo ${id}` }, over = {}) => row('assistant', at, [{ type: 'tool_use', id, name, input }], over);
const result = (at, id, content, toolUseResult, over = {}) => user(at, [{ type: 'tool_result', tool_use_id: id, content, ...over }], { toolUseResult });

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), 'capture-claude-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const mainPath = (h) => join(h, '.claude', 'projects', '-work-demo', `${SID}.jsonl`);
const childPath = (h, agentId) => join(h, '.claude', 'projects', '-work-demo', SID, 'subagents', `agent-${agentId}.jsonl`);
function write(path, rows, tail = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n${tail}`);
  return path;
}
async function eventsOf(path, opts) {
  const out = [];
  for await (const ev of adapter.events(path, opts)) out.push(ev);
  return out;
}
const read = (t, rows, tail) => eventsOf(write(mainPath(home(t)), rows, tail));
const only = (events, k) => events.filter((e) => e.k === k);
async function record(path) {
  return buildRecord({ header: await adapter.header(path), events: adapter.events(path), folder: { key: 'demo', path: CWD }, allowedRoots: [CWD], harness: adapter.id, matcher: '*' });
}

test('presence tells a missing folder from one that is there', (t) => {
  const h = home(t);
  assert.equal(adapter.presence(h), 'absent');
  write(mainPath(h), []);
  assert.equal(adapter.presence(h), 'found');
});

test('files lists sessions and their subagents, and nothing else', async (t) => {
  const h = home(t);
  assert.deepEqual(await adapter.files(h), []);
  const main = write(mainPath(h), [human(0, 'hello')]);
  const child = write(childPath(h, 'abc'), [user(1, 'task')]);
  write(join(dirname(child), 'agent-abc.meta.json'), []);
  write(join(dirname(main), SID, 'tool-results', 'big.jsonl'), []);
  const files = await adapter.files(h);
  assert.deepEqual(files.map((f) => f.path).sort(), [main, child].sort());
  const st = statSync(main);
  assert.deepEqual(files.find((f) => f.path === main), { path: main, size: st.size, mtimeMs: st.mtimeMs });
});

test('the header is the first row with a working directory', async (t) => {
  const path = write(mainPath(home(t)), [
    { type: 'mode', sessionId: SID },
    { type: 'queue-operation', timestamp: new Date(T0).toISOString() },
    human(5, `please ${'x'.repeat(300)}`),
    human(6, 'later', { cwd: '/work/other' }),
  ]);
  const header = await adapter.header(path);
  assert.deepEqual({ ...header, opening: null }, { sessionId: SID, cwd: CWD, startedAt: T0, version: '9.9.9', parentId: null, opening: null });
  assert.equal(header.opening, `please ${'x'.repeat(300)}`.slice(0, 200));
});

test('a file with no working directory yet is undecided', async (t) => {
  assert.deepEqual(await adapter.header(write(mainPath(home(t)), [{ type: 'mode' }])), { undecided: true });
});

test('the header read stops after 1 MB', async (t) => {
  const path = write(mainPath(home(t)), [{ type: 'mode', pad: 'x'.repeat(1024 * 1024) }, human(0, 'hello')]);
  assert.deepEqual(await adapter.header(path), { undecided: true });
});

test('a call is paired with its result by id, at the time and place it was made', async (t) => {
  const events = await read(t, [
    human(0, 'run both'),
    call(1, 'a'),
    call(2, 'b', 'Read', { file_path: 'x.md' }, { cwd: '/work/demo/sub' }),
    result(3, 'b', [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }], { type: 'text' }),
    result(4, 'a', 'merged', { stdout: 'out', stderr: 'warn' }),
  ]);
  const turnId = only(events, 'turn')[0].id;
  assert.deepEqual(only(events, 'step').sort((x, y) => x.seq - y.seq), [
    { k: 'step', id: 'a', ts: T0 + 1000, seq: 1, turnId, cwd: CWD, name: 'Bash', input: { command: 'echo a' }, stdout: 'out', stderr: 'warn', exitCode: null },
    { k: 'step', id: 'b', ts: T0 + 2000, seq: 2, turnId, cwd: '/work/demo/sub', name: 'Read', input: { file_path: 'x.md' }, stdout: 'one\ntwo', stderr: '', exitCode: null },
  ]);
});

test('a failed call is kept, with its message in stderr', async (t) => {
  const path = write(mainPath(home(t)), [
    human(0, 'run it'), call(1, 'a'), result(2, 'a', 'Exit code 2\nno such thing', 'Error: Exit code 2', { is_error: true }),
  ]);
  const { record: rec } = await record(path);
  assert.deepEqual(rec.steps.map((s) => s.tool_response), [{ stdout: '', stderr: 'Exit code 2\nno such thing' }]);
});

test('two results in one row do not share the row\'s streams', async (t) => {
  const both = user(3, ['a', 'b'].map((id) => ({ type: 'tool_result', tool_use_id: id, content: `from ${id}` })), { toolUseResult: { stdout: 'wrong', stderr: '' } });
  const events = await read(t, [call(1, 'a'), call(2, 'b'), both]);
  assert.deepEqual(only(events, 'step').map((s) => s.stdout), ['from a', 'from b']);
});

test('a call with no result is still a step, and a repeated one is counted once', async (t) => {
  const events = await read(t, [call(1, 'a'), result(2, 'a', 'ok'), call(1, 'a'), result(2, 'a', 'ok'), call(3, 'b')]);
  assert.deepEqual(only(events, 'step').map((s) => [s.id, s.stdout]), [['a', 'ok'], ['b', '']]);
});

test('a prompt sent as a list of blocks is a turn', async (t) => {
  const events = await read(t, [human(0, [{ type: 'text', text: 'first' }, { type: 'image' }, { type: 'text', text: 'second' }])]);
  assert.deepEqual(only(events, 'turn').map((e) => e.text), ['first\nsecond']);
});

test('rows nobody typed are not turns', async (t) => {
  const events = await read(t, [
    user(0, 'typed, from a version with no origin'),
    human(1, 'typed'),
    user(2, 'added by the harness', { isMeta: true }),
    user(3, 'from another agent', { origin: { kind: 'peer' } }),
    user(4, 'a task finished', { origin: { kind: 'task-notification' } }),
    user(5, 'inside a subagent', { isSidechain: true }),
    user(6, '<task-notification>done</task-notification>'),
    user(7, '<command-name>/clear</command-name>'),
    user(8, 'This session is being continued from a previous conversation that ran out of context.'),
    call(9, 'a'),
    result(10, 'a', [{ type: 'text', text: 'a result' }]),
  ]);
  const turns = only(events, 'turn');
  assert.deepEqual(turns.map((e) => e.text), ['typed, from a version with no origin', 'typed']);
  assert.equal(only(events, 'step')[0].turnId, turns[1].id, 'they do not end the turn either');
});

const queued = (at, prompt, over = {}, rowOver = {}) => ({
  ...row('attachment', at, undefined), message: undefined,
  attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, source_uuid: `q${at}`, prompt, ...over }, ...rowOver,
});

test('a message sent while the agent works is a turn at its own time', async (t) => {
  const events = await read(t, [
    human(0, 'start'), call(1, 'a'), queued(2, 'also this'), result(3, 'a', 'ok'), call(4, 'b'), result(5, 'b', 'ok'),
    queued(6, [{ type: 'text', text: 'as a list' }, { type: 'image' }]),
  ]);
  const turns = only(events, 'turn');
  assert.deepEqual(turns.map((e) => [e.text, e.ts]), [['start', T0], ['also this', T0 + 2000], ['as a list', T0 + 6000]]);
  assert.deepEqual(only(events, 'step').map((s) => s.turnId), [turns[0].id, turns[1].id]);
});

test('a queued message delivered again as a user row is one turn; the same words sent again are two', async (t) => {
  const again = await read(t, [queued(1, 'yes'), human(2, 'yes', { uuid: 'q1' })]);
  assert.deepEqual(only(again, 'turn').map((e) => e.ts), [T0 + 1000]);
  const twice = await read(t, [queued(1, 'yes'), human(2, 'yes')]);
  assert.equal(only(twice, 'turn').length, 2);
});

test('other attachments and other senders are never turns', async (t) => {
  const events = await read(t, [
    queued(0, 'x', { origin: { kind: 'peer' } }), queued(1, 'x', { origin: { kind: 'task-notification' } }),
    queued(2, 'x', { origin: undefined }), queued(3, 'x', { isMeta: true }), queued(4, 'x', {}, { isSidechain: true }),
    queued(5, 'x', { type: 'edited_text_file' }), queued(6, '<task-notification>x</task-notification>'),
  ]);
  assert.deepEqual(events, []);
});

test('an interruption and command output are not turns', async (t) => {
  const events = await read(t, [
    human(0, [{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
    user(1, '<bash-stdout>out</bash-stdout><bash-stderr></bash-stderr>'),
    user(2, '<bash-stderr>err</bash-stderr>'),
    human(3, 'why was the [Request interrupted by user] line there?'),
  ]);
  assert.deepEqual(only(events, 'turn').map((e) => e.ts), [T0 + 3000]);
});

test('text other people wrote is taken out of a prompt', async (t) => {
  const tag = 'artifact-content-authored-by-others';
  const block = `<${tag} id="1">OTHER</${tag}>`;
  const cases = [
    [`${block}\nfix this`, 'fix this'],
    [`look: ${block} and ${block} please`, 'look:  and  please'],
    [block, null],
    [`<${tag}/>\nOTHER`, null],
    [`<${tag}/>\nThis session is being continued from a previous conversation. OTHER`, null],
    [`mine <${tag}>OTHER, never closed`, 'mine'],
    [`<${tag}>OTHER <${tag}>OTHER</${tag}> OTHER</${tag}> mine`, 'mine'],
  ];
  for (const [text, want] of cases) {
    for (const make of [human, queued]) {
      const events = await read(t, [make(0, text)]);
      assert.deepEqual(only(events, 'turn').map((e) => e.text.trim()), want === null ? [] : [want], text);
    }
  }
  const child = write(childPath(home(t), 'abc'), [user(0, block), user(1, 'a later message')]);
  assert.deepEqual(await eventsOf(child), [], 'a later message does not become the task');
});

test('work after an image with no text is not given to the prompt before it', async (t) => {
  const events = await read(t, [human(0, 'one'), human(1, [{ type: 'image' }]), call(2, 'a'), result(3, 'a', 'ok')]);
  assert.equal(only(events, 'turn').length, 1);
  assert.equal(only(events, 'step')[0].turnId, null);
});

test('what the agent said joins its turn; other blocks are counted by type', async (t) => {
  const events = await read(t, [human(0, 'go'), row('assistant', 1, [{ type: 'thinking', thinking: 'private' }]), says(2, 'on it')]);
  assert.deepEqual(only(events, 'said'), [{ k: 'said', ts: T0 + 2000, turnId: only(events, 'turn')[0].id, text: 'on it' }]);
  assert.deepEqual(only(events, 'unmapped'), [{ k: 'unmapped', type: 'thinking' }]);
  assert.ok(!JSON.stringify(events).includes('private'));
});

test('a subagent links to the call that launched it', async (t) => {
  const h = home(t);
  const main = write(mainPath(h), [
    human(0, 'delegate'),
    call(1, 'launch', 'Agent', { prompt: 'task' }),
    call(2, 'parallel'),
    result(3, 'parallel', 'ok'),
    result(4, 'launch', [{ type: 'text', text: 'started' }], { agentId: 'abc', status: 'async_launched' }),
    result(5, 'launch', [{ type: 'text', text: 'started' }], { agentId: 'abc', status: 'async_launched' }),
  ]);
  const child = write(childPath(h, 'abc'), [
    user(2, 'the task', { isSidechain: true, agentId: 'abc' }),
    call(3, 'c1', 'Bash', { command: 'ls' }, { isSidechain: true }),
    result(4, 'c1', 'ok'),
    user(5, 'a later message', { isSidechain: true }),
  ]);
  const parent = await record(main);
  const kid = await record(child);
  assert.deepEqual(parent.children, [{ childId: `${SID}-agent-abc`, anchorToolUseId: 'launch' }]);
  assert.equal(kid.record.sessionId, parent.children[0].childId);
  assert.equal(kid.record.parentSessionId, SID);
  assert.equal(kid.record.prompt, 'the task');
  assert.equal(kid.record.turnCount, 0);
  assert.equal(only(await eventsOf(child), 'turn').length, 1);
  assert.equal((await adapter.header(child)).opening, 'the task');
});

test('a truncated last line is counted, not fatal', async (t) => {
  // Cut before its `type`, which Claude Code writes after the message.
  const events = await read(t, [human(0, 'go'), call(1, 'a'), result(2, 'a', 'ok')], '{"uuid":"z","message":{"content":[{"te');
  assert.equal(only(events, 'bad').length, 1);
  assert.equal(only(events, 'step').length, 1);
});

test('nothing past `end` is read', async (t) => {
  const path = write(mainPath(home(t)), [human(0, 'go')]);
  const end = statSync(path).size;
  appendFileSync(path, `${JSON.stringify(human(1, 'more'))}\n`);
  assert.deepEqual(only(await eventsOf(path, { end }), 'turn').map((e) => e.text), ['go']);
  assert.equal(only(await eventsOf(path), 'turn').length, 2);
});
