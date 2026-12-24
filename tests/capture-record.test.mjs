/** The capture core: reading rows, building a record, and the one admission gate. Every session and
 *  every secret here is invented and assembled at run time. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRecord, DEFAULT_LIMITS, RECORDER_VERSION } from '../lib/capture/record.mjs';
import { admitRecord } from '../lib/capture/admit.mjs';
import { readRows } from '../lib/capture/jsonl.mjs';
import { enrichSteps, withStoredTranscriptParts, NOT_A_PROMPT, COMPACTION, clean } from '../lib/transcript-turns.mjs';
import { verifyNoCredentials } from '../lib/redact.mjs';
import { DROPPED_LOG_PATH } from '../lib/paths.mjs';
import { fakeAwsAccessKeyId, fakePrivateKeyBlock, randomHex } from './corpus.mjs';

const T0 = Date.parse('2026-09-01T10:00:00Z');
const HEADER = { sessionId: 'demo-1', cwd: '/work/demo', startedAt: T0, version: '1.2.3', parentId: null };
const FOLDER = { key: 'demo', path: '/work/demo' };

const step = (i, over = {}) => ({
  k: 'step', id: `call_${i}`, ts: T0 + i * 1000, seq: i, turnId: null, cwd: null,
  name: 'Bash', input: { command: `echo ${i}` }, stdout: 'ok', stderr: '', exitCode: 0, ...over,
});
const turn = (id, at, text, over = {}) => ({ k: 'turn', id, ts: T0 + at * 1000, text, ...over });
const said = (at, turnId, text) => ({ k: 'said', ts: T0 + at * 1000, turnId, text });

const build = (events, over = {}) => buildRecord({
  header: HEADER, events, folder: FOLDER, allowedRoots: ['/work/demo'], harness: 'codex', sourceFp: '10:20', ...over,
});
const droppedLog = () => (existsSync(DROPPED_LOG_PATH) ? readFileSync(DROPPED_LOG_PATH, 'utf8') : '');
/** No run of 8 characters of the secret is anywhere in the value. */
function assertAbsent(value, secret, msg = '') {
  const json = JSON.stringify(value);
  for (let i = 0; i + 8 <= secret.length; i++) assert.ok(!json.includes(secret.slice(i, i + 8)), `part of the secret survived ${msg}`);
}
function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'capture-record-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a secret lying across a cut never appears, whole or in part, wherever the cut falls', async () => {
  const key = fakeAwsAccessKeyId();
  const max = DEFAULT_LIMITS.maxOutputChars;
  const filler = (len) => 'lorem ipsum '.repeat(Math.ceil(len / 12)).slice(0, len);
  // Around the output limit itself, and around the end of the kept head (just under half of it).
  for (const at of [max - 10, ...Array.from({ length: 24 }, (_, i) => max / 2 - 36 + i * 2)]) {
    const stdout = `${filler(at - 1)} ${key} ${filler(3000)}`;
    const { record } = await build([step(1, { stdout }), step(2)]);
    assertAbsent(record, key, `at ${at}`);
    assert.equal(record.steps.length, 2, 'the step itself is kept');
    const out = record.steps[0].tool_response.stdout;
    assert.ok(out.length <= max);
    assert.ok(!/\[RED(?!ACTED:[a-z-]+\])/.test(out), 'a redaction marker is never cut in half');
  }
});

test('a secret is removed from the start of the kept tail too', async () => {
  const key = fakeAwsAccessKeyId();
  const words = 'lorem ipsum '.repeat(400);
  for (let back = 960; back < 1010; back += 5) {
    const { record } = await build([step(1, { stdout: `${words} ${key} ${words.slice(0, back)}` })]);
    assertAbsent(record, key, `back ${back}`);
  }
});

test('a secret lying across the cut of a prompt, a paste, a reply or prose is removed whole', async () => {
  const key = fakeAwsAccessKeyId();
  const across = (max) => `${'lorem ipsum '.repeat(1000).slice(0, max - 11)} ${key} and more`;
  const { record } = await build([
    turn('a', 0, across(8000)), said(1, 'a', across(4000)), step(2, { turnId: 'a' }), said(3, 'a', across(4000)),
    turn('b', 4, `why does it fail?\n$ ${across(3998)}`),
  ]);
  assertAbsent(record, key);
  assert.ok(record.turns[0].ask.length <= 8000 && record.turns[0].ask.length > 7900);
  for (const s of [record.steps[0].said.before[0], record.turns[0].reply, record.turns[1].pastedTail]) assert.ok(s.length <= 4000 && s.length > 3900);
  assert.equal(record.agentText.dropped, 0);
});

test('text that turns credential-shaped only through the cut drops the step', async () => {
  // Too long a run to be a key, so redaction leaves it; the cut ends it at exactly a key's length.
  const key = fakeAwsAccessKeyId();
  const run = `${key}${'Q'.repeat(400)}`;
  const at = Math.floor((300 - ' [cut: 000 characters in all] '.length) / 2) - key.length;
  const { record } = await build(
    [step(1, { input: { command: `${'.'.repeat(at)}${run}` } }), step(2)],
    { limits: { maxInputChars: 300 } },
  );
  assert.deepEqual(record.steps.map((s) => s.tool_use_id), ['call_2']);
  assert.equal(record.capture.droppedSteps, 1);
  assertAbsent(record, key);
});

test('no input takes more than linear time', async () => {
  const pem = ['-----BEGIN', ' PRIVATE KEY-----'].join('');
  const units = [
    'a-', 'a.', '<token>', '<token>a\n', 'token-', 'token:', 'token ', 'token="', 'pwd="a ', 'token:\\"', 'token=${{', '<token', '<token>a', pem, `${pem}aaaaaaaaaaaaaaaaaaaaa\n`,
    `${pem}Comment: `, 'aaaaaaaaaaaaaaaaaaaa\n', 'aaaaaaaaaaaaaaaa1\t', '1\t', 'eyJaaaaa-', '_eyJ', "' ", '\\n', 'xoxb-', 'sk-a',
    '${token:-a', 'curl -u a:', 'mysql ', 'docker login ', 'config set token', 'Cookie: a=', 'auth=("a",', 'A_KEY', 'a:1234:b:c:', '&sig=',
    'token&quot;:&quot;', 'token%3D', 'token: |\n  a\n', 'set("token",', 'token=a|| ',
    'name:token', 'TOKEN_', 'a://b:c@', 'a.b@c.', '--token-', '\u001b[1;', '\\', ' ',
  ];
  for (const unit of units) {
    const text = unit.repeat(Math.ceil(262144 / unit.length)).slice(0, 262144);
    const from = performance.now();
    await build([step(1, { stdout: text }), step(2)]);
    const ms = performance.now() - from;
    assert.ok(ms < 1000, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`);
  }
});

test('a list or an object keeps 2,000 entries and says how many were left out', async () => {
  const input = { list: Array.from({ length: 2500 }, (_, i) => `v${i}`), map: Object.fromEntries(Array.from({ length: 2003 }, (_, i) => [`k${i}`, 1])), short: [1, 2] };
  const { record } = await build([step(1, { name: 'mcp__demo__call', input })]);
  const stored = record.steps[0].tool_input;
  assert.equal(stored.list.length, 2001);
  assert.deepEqual(stored.list.slice(-2), ['v1999', '[omitted: 500 more entries]']);
  assert.equal(Object.keys(stored.map).length, 2001);
  assert.equal(stored.map['[omitted]'], '3 more entries');
  assert.deepEqual(stored.short, [1, 2]);
});

test('an id that is not one is refused, and not logged', async () => {
  for (const sessionId of ['/home/somebody/x', 'two words', 'x'.repeat(201)]) {
    const r = await build([step(1)], { header: { ...HEADER, sessionId } });
    assert.equal(r.reason, 'verify-failed');
    assert.ok(!droppedLog().includes(sessionId));
  }
  assert.equal((await build([step(1)], { header: { ...HEADER, parentId: '/home/somebody/x' } })).record, null);
  const { children } = await build([step(1), { k: 'child', childId: fakeAwsAccessKeyId(), ts: T0 + 5000, seq: 5 }]);
  assert.deepEqual(children, []);
});

test('secrets in a prompt, in prose, in a command and in an MCP argument are removed', async () => {
  const keys = Array.from({ length: 5 }, fakeAwsAccessKeyId);
  const { record } = await build([
    turn('t1', 0, `deploy it with ${keys[0]}`),
    said(1, 't1', `I will use ${keys[1]} now`),
    step(2, { turnId: 't1', input: { command: `deploy --key ${keys[2]}` } }),
    step(3, { turnId: 't1', name: 'mcp__demo__call', input: { nested: [{ note: `x\n${keys[3]}` }], token: 'hunter2hunter2' } }),
    said(4, 't1', `done with\n${keys[4]}`),
  ]);
  for (const k of keys) assertAbsent(record, k);
  assert.ok(!JSON.stringify(record).includes('hunter2'));
  assert.match(record.prompt, /^deploy it with \[REDACTED:/);
  assert.match(record.steps[0].said.before[0], /REDACTED/);
  assert.match(record.turns[0].reply, /REDACTED/);
  assert.equal(record.steps.length, 2);
});

test('a prompt is redacted before it is split into ask and pasted output', async () => {
  const block = fakePrivateKeyBlock();
  const { record } = await build([turn('t1', 0, `use this key: ${block}\nthanks`), step(1, { turnId: 't1' })]);
  // The split falls on the block's own END line, which would leave the body with no rule to match it.
  assert.match(record.prompt, /^use this key: \[REDACTED:private-key-block\]/);
  for (const line of block.split('\n').slice(1, -1)) assertAbsent(record, line);
});

test('a secret nested below the depth redaction reaches is not stored', async () => {
  const key = fakeAwsAccessKeyId();
  let input = { note: `x\n${key}`, mail: 'someone@example.test' };
  for (let i = 0; i < 20; i++) input = { in: input };
  const { record } = await build([step(1, { name: 'mcp__demo__call', input })]);
  assert.equal(record.steps.length, 1);
  assert.match(JSON.stringify(record.steps[0].tool_input), /nested too deep/);
  assertAbsent(record, key);
  assert.ok(!JSON.stringify(record).includes('someone@'));
});

test('a dropped step is counted and logged as codes only, never its content', async () => {
  const key = fakeAwsAccessKeyId();
  // An object key is never rewritten, so only the check can stop this one.
  const { record } = await build([step(1, { name: 'mcp__demo__call', input: { [key]: 'v' } }), step(2)], { header: { ...HEADER, sessionId: 'demo-log' } });
  assert.equal(record.steps.length, 1);
  assert.equal(record.capture.droppedSteps, 1);
  const line = droppedLog().trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.sessionId === 'demo-log');
  assert.deepEqual({ kind: line.kind, reason: line.reason, ruleIds: line.ruleIds }, { kind: 'step', reason: 'verify-failed', ruleIds: ['aws-access-key-id'] });
  assert.ok(!droppedLog().includes(key));
});

test('a string over 262,144 characters is replaced, not scanned or stored', async () => {
  const big = 'a'.repeat(262145);
  const { record } = await build([step(1, { stdout: big, input: { command: big } }), step(2, { stdout: 'b'.repeat(262144) })]);
  assert.equal(record.steps[0].tool_response.stdout, '[omitted: 262145 characters]');
  assert.equal(record.steps[0].tool_input.command, '[omitted: 262145 characters]');
  assert.match(record.steps[1].tool_response.stdout, /^b+ \[cut: 262144 characters in all\] b+$/);
});

test('2,500 steps keep the last 2,000, and stepRuns point at the kept ones', async () => {
  const events = [turn('a', 0, 'first job'), turn('b', 1000.5, 'second job'), turn('c', 2000.5, 'third job')];
  for (let i = 1; i <= 2500; i++) events.push(step(i, { turnId: i <= 1000 ? 'a' : i <= 2000 ? 'b' : 'c' }));
  const { record } = await build(events.reverse()); // arrival order must not matter
  assert.equal(record.steps.length, 2000);
  assert.equal(record.stepCount, 2000);
  assert.equal(record.capture.trimmedSteps, 500);
  assert.equal(record.steps[0].tool_use_id, 'call_501');
  assert.equal(record.steps.at(-1).tool_use_id, 'call_2500');
  assert.deepEqual(record.turns.map((t) => t.stepRuns), [[[0, 499]], [[500, 1499]], [[1500, 1999]]]);
  const e = enrichSteps(record);
  assert.equal(e.steps[499].promptText, 'first job');
  assert.equal(e.steps[500].promptText, 'second job');
  assert.equal(e.coverage, 1);
});

test('stepRuns skip steps of other turns and close over dropped ones', async () => {
  const { record } = await build([
    turn('a', 0, 'job a'), turn('b', 0.5, 'job b'),
    step(1, { turnId: 'a' }), step(2, { turnId: 'a', input: { file_path: '/work/demo/.env' }, name: 'Write' }),
    step(3, { turnId: 'a' }), step(4, { turnId: 'b' }), step(5, { turnId: 'nobody' }), step(6, { turnId: 'a' }),
  ]);
  assert.deepEqual(record.steps.map((s) => s.tool_use_id), ['call_1', 'call_3', 'call_4', 'call_5', 'call_6'], 'the denied path is dropped');
  assert.deepEqual(record.turns.map((t) => t.stepRuns), [[[0, 1], [4, 4]], [[2, 2]]]);
  assert.deepEqual([record.turns[0].stepStart, record.turns[0].stepEnd], [0, 4]);
});

test('turns keep the newest, and limits that are not positive numbers fall back to the defaults', async () => {
  const turns = Array.from({ length: 7 }, (_, i) => turn(`t${i}`, i, `job ${i}`));
  const { record } = await build([...turns, step(9, { turnId: 't6' })], { limits: { maxTurnsPerSession: 3, maxStepsPerSession: 0 } });
  assert.deepEqual(record.turns.map((t) => [t.turn, t.ask]), [[1, 'job 4'], [2, 'job 5'], [3, 'job 6']]);
  assert.equal(record.turnCount, 3);
  assert.equal(record.prompt, 'job 4');
  assert.equal(record.steps.length, 1);
});

test('what the agent said joins the call it came before, or the last one as the reply', async () => {
  const { record } = await build([
    turn('a', 0, 'job'),
    said(1, 'a', 'reading first'), step(2, { turnId: 'a', name: 'Read' }),
    said(3, 'a', 'now running'), step(4, { turnId: 'a' }),
    said(5, 'a', 'all done'),
    turn('b', 6, 'and why?'), said(7, 'b', 'because'),
  ]);
  assert.deepEqual(record.steps.map((s) => s.said), [{ before: ['now running'], after: ['all done'] }], 'text about an unrecorded call is not moved to a neighbour');
  assert.deepEqual(record.turns.map((t) => t.reply), ['all done', 'because']);
  assert.deepEqual({ ...record.agentText, capturedAt: null }, { source: 'codex', capturedAt: null, texts: 4, dropped: 0, stepsWithText: 1, turns: 2 });
});

test('steps outside every folder are dropped and counted; a step with no cwd is kept', async (t) => {
  const dir = tmp(t);
  mkdirSync(join(dir, 'real', 'x'), { recursive: true });
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  const { record } = await build([
    step(1), step(2, { cwd: '/work/demo/sub' }), step(3, { cwd: '/work/demo2' }), step(4, { cwd: '/work/demo/../other' }),
    step(5, { cwd: '/work/lib' }), step(6, { cwd: join(dir, 'real', 'x') }), step(7, { cwd: '.' }), step(8, { cwd: '/start/x' }),
    step(9, { cwd: join(dir, 'real') }),
  ], { header: { ...HEADER, cwd: '/start' }, allowedRoots: ['/work/demo', '/work/lib', join(dir, 'link')] });
  assert.deepEqual(record.steps.map((s) => s.tool_use_id), ['call_1', 'call_2', 'call_5', 'call_6', 'call_7', 'call_8', 'call_9']);
  assert.equal(record.capture.outsideSteps, 2);
  assert.ok(!JSON.stringify(record).includes('/work/demo2'));
});

test('the matcher takes whole tool names, as the hooks do', async () => {
  const names = ['Bash', 'BashOutput', 'Read', 'mcp__demo__x', 'Edit'];
  const { record } = await build(names.map((name, i) => step(i, { name })));
  assert.deepEqual(record.steps.map((s) => s.tool_name), ['Bash', 'mcp__demo__x', 'Edit']);
  assert.equal((await build(names.map((name, i) => step(i, { name })), { matcher: '*' })).record.steps.length, 5);
});

test('the record carries the documented fields', async () => {
  const { record } = await build([
    step(3, { exitCode: 2, stderr: 'exit code 2' }), step(1, { exitCode: null, turnId: 'a' }), turn('a', 0, 'do it well please'),
    { k: 'bad' }, { k: 'unmapped', type: 'Reasoning' }, { k: 'unmapped', type: 'Reasoning' }, { k: 'unmapped', type: 'some free text' },
  ]);
  const at = (s) => new Date(T0 + s * 1000).toISOString();
  assert.equal(record.source, 'codex');
  assert.equal(record.trigger, 'scan');
  assert.equal(record.repoName, 'demo');
  assert.deepEqual([record.startedAt, record.endedAt, record.finalizedAt], [at(1), at(3), at(3)]);
  assert.deepEqual([record.turnBoundaries, record.promptBoundaries], [[], [at(0)]]);
  assert.deepEqual(record.steps.map((s) => s.tool_response), [{ stdout: 'ok', stderr: '' }, { stdout: 'ok', stderr: 'exit code 2', exit_code: 2 }]);
  const { recordedAt, ...capture } = record.capture;
  assert.ok(Date.parse(recordedAt) > T0);
  assert.deepEqual(capture, {
    by: 'scan', rv: RECORDER_VERSION, harness: 'codex', version: '1.2.3', folder: 'demo', sourceFp: '10:20',
    badLines: 1, outsideSteps: 0, trimmedSteps: 0, droppedSteps: 0, unmapped: { Reasoning: 2, other: 1 },
  });
  assert.ok(!JSON.stringify(record).includes('/work/demo'), 'the working directory is not stored');
});

test('a child launch is anchored to the last kept step before it', async () => {
  const child = (childId, at) => ({ k: 'child', childId, ts: T0 + at * 1000, seq: at });
  const { children } = await build([child('c0', 0.5), step(1), step(2, { name: 'Read' }), child('c1', 3), step(4)]);
  assert.deepEqual(children, [{ childId: 'c0', anchorToolUseId: null }, { childId: 'c1', anchorToolUseId: 'call_1' }]);
});

test('a subagent record links its parent, and its first message is a prompt but not a turn', async () => {
  const { record } = await build([turn('a', 0, 'look into it'), step(1), said(2, null, 'found it')], { header: { ...HEADER, parentId: 'parent-1' } });
  assert.equal(record.parentSessionId, 'parent-1');
  assert.equal(record.prompt, 'look into it');
  assert.deepEqual(record.turns, []);
  assert.deepEqual(record.steps[0].said.after, ['found it']);
});

test('a session with no usable step gives no record, and a read failure gives a code only', async () => {
  assert.deepEqual(await build([step(1, { name: 'Read' })]), { record: null, reason: 'no-steps', children: [] });
  async function* broken() { yield step(1); throw new Error('Unexpected token in private text'); }
  const r = await build(broken());
  assert.deepEqual(r, { record: null, reason: 'unreadable', children: [] });
});

test('the whole-record check rejects what no single item showed, and logs no content', async () => {
  const key = fakeAwsAccessKeyId();
  const bad = await build([step(1)], { sourceFp: key });
  assert.deepEqual(bad, { record: null, reason: 'verify-failed', children: [] });
  assert.deepEqual(admitRecord({ sessionId: 'ok-1', steps: [] }), { admitted: true });
  assert.deepEqual(admitRecord({ sessionId: 'x-1', note: `use ${key}` }), { admitted: false, reason: 'session-verify-failed', ruleIds: ['aws-access-key-id'] });
  assert.equal(admitRecord({ sessionId: key }).admitted, false);
  assert.equal(admitRecord({ sessionId: 'x-2', note: `DB_PASSWORD=${'q1w2;'.repeat(4)}` }).admitted, false);
  assert.equal(admitRecord({ sessionId: 'x-3', note: `A=1\nDB_PASSWORD=[REDACTED:credential-value];q1w2e3r4` }).admitted, false, 'a rule bound to line ends sees nothing in JSON');
  assert.ok(!droppedLog().includes(key), 'not even as a session id');
  const loop = { sessionId: 'loop' };
  loop.self = loop;
  assert.equal(admitRecord(loop).admitted, false, 'a record that cannot be scanned is refused');
  assert.equal(admitRecord(null).admitted, false);
});

test('a scan record is read from what it stores; no transcript is looked for', async () => {
  const { record } = await build([turn('a', 0, 'stored ask'), said(1, 'a', 'stored prose'), step(2, { turnId: 'a' })]);
  const untouchable = new Proxy({}, { get() { throw new Error('a transcript lookup was attempted'); } });
  const e = enrichSteps(record, untouchable);
  assert.deepEqual([e.found, e.turnsSource, e.said.source], [false, 'stored', 'stored']);
  assert.equal(e.steps[0].promptText, 'stored ask');
  assert.deepEqual(e.steps[0].saidBefore, ['stored prose']);
  assert.equal(withStoredTranscriptParts(record, untouchable), null);
  assert.throws(() => enrichSteps({ ...record, capture: undefined }, untouchable), /lookup was attempted/);
});

test('the prompt filters are exported for the adapters', () => {
  assert.ok(NOT_A_PROMPT.test('<task-notification>x'));
  for (const text of ['[Request interrupted by user]', '<bash-stdout>x', '<bash-stderr>x', '<artifact-content-authored-by-others/>\nx']) {
    assert.ok(NOT_A_PROMPT.test(text), text);
  }
  assert.ok(!NOT_A_PROMPT.test('why does it say [Request interrupted by user]?'));
  assert.ok(COMPACTION.test('This session is being continued from a previous conversation'));
  assert.equal(clean(' a \t b\n\n\n\nc '), 'a b\n\nc');
});

test('readRows streams rows, counts bad and oversized lines, and stops at `end`', async (t) => {
  const path = join(tmp(t), 's.jsonl');
  const collect = async (opts) => { const out = []; for await (const r of readRows(path, opts)) out.push(r); return out; };
  const text = `{"a":"é"}\n\nnot json\n42\n{"long":"${'x'.repeat(200000)}"}\r\n{"b":2}`;
  writeFileSync(path, text);
  assert.deepEqual(await collect({ maxLineBytes: 1000 }), [{ row: { a: 'é' } }, { bad: 'not-json' }, { bad: 'not-json' }, { bad: 'too-long' }, { row: { b: 2 } }]);
  assert.equal((await collect())[3].row.long.length, 200000, 'a line spanning several chunks is whole');
  assert.deepEqual(await collect({ end: Buffer.byteLength(text) - 1, accept: (l) => l.includes('"b"') }), [{ bad: 'not-json' }], 'a line cut by `end` is counted, not fatal');
  assert.deepEqual(await collect({ end: 0 }), []);
  assert.deepEqual(await collect({ accept: (l) => l.includes('"b"') }), [{ row: { b: 2 } }]);
  for await (const r of readRows(path)) { assert.ok(r.row); break; }
  await assert.rejects(async () => { for await (const _ of readRows(`${path}.gone`)); }, (err) => err.code === 'ENOENT' && !err.message.includes('.gone'));
});

test('the fake secrets used here are ones the rules know', () => {
  assert.equal(verifyNoCredentials(`x ${fakeAwsAccessKeyId()}`).clean, false);
});
