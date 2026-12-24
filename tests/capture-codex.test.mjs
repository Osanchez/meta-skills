/** The Codex adapter. Every session here is invented and written to a temp folder. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { adapter } from '../lib/capture/adapters/codex.mjs';
import { buildRecord } from '../lib/capture/record.mjs';

const T0 = Date.parse('2026-09-01T10:00:00Z');

/** A row as Codex writes it: `at` is the start in ms after T0, `n` the ordinal. */
const row = (n, type, payload) => ({ timestamp: new Date(T0 + n).toISOString(), ordinal: n, type, payload });
const meta = (over = {}) => row(1, 'session_meta', {
  id: 'T', session_id: 'T', timestamp: '2026-09-01T10:00:00.000Z', cwd: '/work/demo', cli_version: '0.180.0', thread_source: 'user', ...over,
});
const child = (over = {}) => meta({ thread_source: 'subagent', parent_thread_id: 'P', session_id: 'ROOT', ...over });
const item = (n, body, { at = n, turn = 'U', thread = 'T' } = {}) => row(n, 'event_msg', {
  type: 'item_completed', thread_id: thread, turn_id: turn, started_at_ms: T0 + at, completed_at_ms: T0 + at + 1, item: { id: `i${n}`, ...body },
});
const command = (over = {}) => ({
  type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'npm test'], cwd: 'file:///work/demo', status: 'completed', exit_code: 0, aggregated_output: 'ok', ...over,
});
const user = (text) => ({ type: 'UserMessage', content: [{ type: 'text', text, text_elements: [] }] });
const agent = (text) => ({ type: 'AgentMessage', content: [{ type: 'Text', text }] });
const mcp = (over = {}) => ({
  type: 'McpToolCall', server: 'docs', tool: 'search', arguments: { q: 'x' }, status: 'completed',
  result: { content: [{ type: 'text', text: 'one' }, { type: 'image', data: 'zz' }, { type: 'text', text: 'two' }], isError: false }, ...over,
});
const changes = (map) => ({ type: 'FileChange', status: 'completed', stdout: '', stderr: '', changes: map });

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), 'capture-codex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function session(t, rows, { tail = '' } = {}) {
  const path = join(home(t), '.codex', 'sessions', '2026', '09', '01', 'rollout-2026-09-01T10-00-00-T.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join('') + tail);
  return path;
}
async function read(path, opts = {}) {
  const header = await adapter.header(path);
  const events = [];
  for await (const ev of adapter.events(path, { end: statSync(path).size, header, ...opts })) events.push(ev);
  return events;
}
const readItems = async (t, ...items) => read(session(t, [meta(), ...items]));
const only = (events, k) => events.filter((e) => e.k === k);

test('the header comes from the first row, and a second header is ignored', async (t) => {
  const path = session(t, [child({ id: 'C' }), row(2, 'session_meta', { id: 'P', cwd: '/work/other' }), item(3, command(), { thread: 'C' })]);
  assert.deepEqual(await adapter.header(path), {
    sessionId: 'codex-C', cwd: '/work/demo', startedAt: T0, version: '0.180.0', parentId: 'codex-P', opening: null,
  });
  assert.equal(only(await read(path), 'step').length, 1, 'the second header does not change whose items count');
});

test('a user session has no parent, even one forked from another', async (t) => {
  assert.equal((await adapter.header(session(t, [meta({ forked_from_id: 'F', parent_thread_id: 'P' })]))).parentId, null);
});

test('a file that does not start with a whole session header is undecided', async (t) => {
  assert.deepEqual(await adapter.header(session(t, [])), { undecided: true });
  assert.deepEqual(await adapter.header(session(t, [], { tail: '{"type":"session_me' })), { undecided: true });
  assert.deepEqual(await adapter.header(session(t, [item(1, command()), meta()])), { undecided: true });
});

test('a user message is a turn with its text only', async (t) => {
  const message = { type: 'UserMessage', content: [{ type: 'text', text: 'look' }, { type: 'local_image', path: '/x.png' }, { type: 'text', text: 'here' }] };
  assert.deepEqual(await readItems(t, item(2, message)), [{ k: 'turn', id: 'i2', ts: T0 + 2, text: 'look\nhere' }]);
});

test('a message with only images is no turn, so its steps stay with the message before it', async (t) => {
  const events = await readItems(t, item(2, user('go')), item(3, { type: 'UserMessage', content: [{ type: 'image', image_url: 'data:' }] }), item(4, command()));
  assert.equal(only(events, 'turn').length, 1);
  assert.equal(only(events, 'step')[0].turnId, 'i2');
});

test('an answer to a question is a follow-up without its tags', async (t) => {
  const tag = 'send_user_message_question_reply';
  const [answer, quoted] = await readItems(t, item(2, user(`<${tag}>\nthe second one\n</${tag}>`)), item(3, user(`what is <${tag}>?`)));
  assert.deepEqual([answer.text, answer.followUp], ['the second one', true]);
  assert.deepEqual([quoted.text, quoted.followUp], [`what is <${tag}>?`, undefined]);
});

test('a step joins the latest message of its turn sent before it started', async (t) => {
  const events = await readItems(
    t,
    item(2, user('a'), { at: 10 }), item(3, user('b'), { at: 20 }),
    item(4, command(), { at: 15 }), item(5, command(), { at: 25 }), item(6, command(), { at: 5 }),
    item(7, command(), { turn: 'V' }),
  );
  assert.deepEqual(only(events, 'step').map((s) => s.turnId), ['i2', 'i3', 'i2', null]);
});

test('a step written before the first message of its turn joins that message', async (t) => {
  const events = await readItems(t, item(2, command()), item(3, agent('hi')), item(4, user('a')), item(5, command(), { turn: 'V' }));
  assert.deepEqual(only(events, 'step').map((s) => s.turnId), ['i4', null]);
  assert.equal(only(events, 'said')[0].turnId, 'i4');
});

test('waiting for a message loses no step, however many there are', async (t) => {
  const many = Array.from({ length: 60 }, (_, i) => item(i + 2, command()));
  assert.deepEqual(only(await readItems(t, ...many), 'step').map((s) => s.id).sort(), many.map((r) => r.payload.item.id).sort());
});

test('an agent message is what the agent said', async (t) => {
  assert.deepEqual(only(await readItems(t, item(2, user('a')), item(3, agent('Running it.'))), 'said'), [{ k: 'said', ts: T0 + 3, turnId: 'i2', text: 'Running it.' }]);
});

test('a command becomes a Bash step', async (t) => {
  assert.deepEqual(await readItems(t, item(2, command())), [{
    k: 'step', id: 'i2', ts: T0 + 2, seq: 2, turnId: null, cwd: '/work/demo', name: 'Bash',
    input: { command: 'npm test' }, stdout: 'ok', stderr: '', exitCode: 0,
  }]);
});

test('a command of any other shape is joined with spaces', async (t) => {
  const steps = await readItems(t, item(2, command({ command: ['git', 'status'] })), item(3, command({ command: ['git', 'log', '-1'] })));
  assert.deepEqual(steps.map((s) => s.input.command), ['git status', 'git log -1']);
});

test('the directory may be a URI, a plain path or missing, and one that cannot be decoded is in no project', async (t) => {
  const cwds = ['file:///work/my%20demo', '/work/demo', undefined, 'file:///bad%2Fpath'];
  const steps = await readItems(t, ...cwds.map((cwd, i) => item(i + 2, command({ cwd }))));
  assert.deepEqual(steps.map((s) => s.cwd), ['/work/my demo', '/work/demo', null, '/']);
});

test('a failed command says so in stderr', async (t) => {
  const [failed, declined] = await readItems(
    t, item(2, command({ exit_code: 2, status: 'failed', aggregated_output: 'boom' })), item(3, command({ exit_code: null, status: 'declined' })),
  );
  assert.deepEqual([failed.stdout, failed.stderr, failed.exitCode], ['boom', 'exit code 2', 2]);
  assert.deepEqual([declined.stderr, declined.exitCode], ['declined', null]);
});

test('an added file is a Write, with one step per file', async (t) => {
  const steps = await readItems(t, item(2, changes({ '/a': { type: 'add', content: 'A' }, '/b': { type: 'add', content: 'B' }, '/c': { type: 'add', content: 'C' } })));
  assert.deepEqual(steps.map((s) => [s.id, s.name, s.input]), [
    ['i2', 'Write', { file_path: '/a', content: 'A' }],
    ['i2_2', 'Write', { file_path: '/b', content: 'B' }],
    ['i2_3', 'Write', { file_path: '/c', content: 'C' }],
  ]);
});

test('an updated file is an Edit holding both sides of the diff', async (t) => {
  const diff = '--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n keep\n--- old item\n+++ new item\n\n@@ -9 +9 @@\n-last\n+end\n\\ No newline at end of file\n';
  const [edit, moved] = await readItems(
    t, item(2, changes({ '/x': { type: 'update', unified_diff: diff, move_path: null }, '/y': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b', move_path: '/z' } })),
  );
  assert.equal(edit.name, 'Edit');
  assert.deepEqual(edit.input, { file_path: '/x', old_string: 'keep\n-- old item\n\nlast', new_string: 'keep\n++ new item\n\nend' });
  assert.deepEqual(moved.input, { file_path: '/z', old_string: 'a', new_string: 'b' });
});

test('any other file change is an Edit with nothing in it, and a failed one says so', async (t) => {
  const [step] = await readItems(t, item(2, { ...changes({ '/x': { type: 'delete', content: 'gone' } }), status: 'failed' }));
  assert.deepEqual([step.name, step.input, step.stderr], ['Edit', { file_path: '/x', old_string: '', new_string: '' }, 'failed']);
});

test('an MCP call keeps its text, in stderr when it failed', async (t) => {
  const result = { content: [{ type: 'text', text: 'no' }], isError: true };
  const steps = await readItems(
    t, item(2, mcp()), item(3, mcp({ result })), item(4, mcp({ status: 'failed', result: { ...result, isError: false } })),
    item(5, mcp({ status: 'failed', result: undefined, error: { message: 'timed out' }, arguments: null })),
  );
  assert.deepEqual([steps[0].name, steps[0].input], ['mcp__docs__search', { q: 'x' }]);
  assert.deepEqual(steps.map((s) => [s.stdout, s.stderr]), [['one\ntwo', ''], ['', 'no'], ['', 'no'], ['', 'timed out']]);
  assert.deepEqual(steps[3].input, {});
});

test('only the start of a subagent links it', async (t) => {
  const activity = (kind) => ({ type: 'SubAgentActivity', kind, agent_thread_id: 'C' });
  assert.deepEqual(await readItems(t, item(2, activity('started')), item(3, activity('interacted')), item(4, activity('completed'))),
    [{ k: 'child', childId: 'codex-C', ts: T0 + 2, seq: 2 }]);
});

test('steps carry their start time, so the record puts them in the order they ran', async (t) => {
  const path = session(t, [meta(), item(2, user('go')), item(3, command(), { at: 30 }), item(4, command(), { at: 20 }), item(5, command(), { at: 20 })]);
  const header = await adapter.header(path);
  const { record } = await buildRecord({ header, events: adapter.events(path, { header }), folder: { key: 'demo', path: '/work/demo' }, harness: adapter.id, matcher: '*' });
  assert.deepEqual(record.steps.map((s) => s.tool_use_id), ['i4', 'i5', 'i3']);
  assert.deepEqual([record.sessionId, record.turns[0].stepRuns], ['codex-T', [[0, 2]]]);
});

test('an item type with no equivalent is counted, known or not', async (t) => {
  const events = await readItems(t, ...['ImageView', 'Extension', 'Reasoning', 'ContextCompaction', 'CollabAgentToolCall', 'Brand'].map((type, i) => item(i + 2, { type })));
  assert.deepEqual(events.map((e) => `${e.k} ${e.type}`), ['ImageView', 'Extension', 'Reasoning', 'ContextCompaction', 'CollabAgentToolCall', 'Brand'].map((x) => `unmapped ${x}`));
});

const call = (n) => row(n, 'response_item', { type: 'custom_tool_call', name: 'exec', input: 'npm test' });

test('the history copied from the parent yields no step', async (t) => {
  const path = session(t, [child({ subagent_history_start_ordinal: 5 }), call(2), item(3, command(), { thread: 'P' }), call(5), item(6, command())]);
  assert.deepEqual((await read(path)).map((e) => e.id), ['i6']);
});

test('tool calls without any item are an unsupported format', async (t) => {
  await assert.rejects(read(session(t, [meta(), call(2)])), { code: 'unsupported-format' });
  await assert.rejects(read(session(t, [child({ subagent_history_start_ordinal: 5 }), call(2), call(5)])), { code: 'unsupported-format' });
});

test('a session with no tool call of its own is not called unsupported', async (t) => {
  assert.deepEqual(await read(session(t, [child({ subagent_history_start_ordinal: 5 }), call(2)])), []);
  const quoted = row(2, 'response_item', { type: 'message', content: [{ type: 'input_text', text: JSON.stringify(call(1)) }] });
  assert.deepEqual(await read(session(t, [meta(), quoted])), []);
});

test('a line cut short and a malformed item are counted, and the rest is kept', async (t) => {
  const path = session(t, [meta(), item(2, command({ cwd: null })), item(3, changes({ '/x': null })), row(4, 'event_msg', { type: 'item_completed', thread_id: 'T' })], { tail: '{"timestamp":"2026-09-01T10' });
  assert.deepEqual((await read(path)).map((e) => e.k), ['step', 'step', 'bad', 'bad']);
});

test('nothing past `end` is read', async (t) => {
  const path = session(t, [meta(), item(2, command())]);
  const end = statSync(path).size;
  writeFileSync(path, `${JSON.stringify(item(3, command()))}\n`, { flag: 'a' });
  assert.deepEqual((await read(path, { end })).map((e) => e.id), ['i2']);
});

test('files lists the session files with size and time, and nothing else', async (t) => {
  const path = session(t, [meta()]);
  const root = join(dirname(path), '..', '..', '..', '..', '..');
  writeFileSync(join(dirname(path), 'notes.jsonl'), '');
  writeFileSync(join(root, '.codex', 'sessions', 'rollout-top.jsonl'), '');
  const { size, mtimeMs } = statSync(path);
  assert.deepEqual(await adapter.files(root), [{ path, size, mtimeMs }]);
  assert.deepEqual(await adapter.files(home(t)), []);
});

test('presence tells found, absent and unreadable apart', (t) => {
  const root = home(t);
  assert.equal(adapter.presence(root), 'absent');
  const dir = join(root, '.codex', 'sessions');
  mkdirSync(dir, { recursive: true });
  assert.equal(adapter.presence(root), 'found');
  if (process.getuid?.() === 0) return; // root reads everything
  chmodSync(dir, 0o000);
  try { assert.equal(adapter.presence(root), 'unreadable'); } finally { chmodSync(dir, 0o700); }
});
