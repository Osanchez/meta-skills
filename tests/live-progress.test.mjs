/**
 * live-progress.test.mjs — an agent run the review page can actually watch.
 *
 * Found on a real auto-fix: the providers ran the CLI synchronously, which froze the hub's event
 * loop for the whole call; the page's stream connected only after the run had failed, the `failed`
 * event had gone out to nobody, and the button said "Working its magic…" forever. Pinned here:
 * the runner does not block, both providers stream progress, and the hub replays a run to a page
 * that connects late — marking the replay so the page does not act on it twice.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { runCli } from '../lib/cli-run.mjs';
import {
  buildClaudeArgs, chatCompletion as claudeChat,
} from '../lib/claude-code.mjs';
import { parseStreamResult, claudeEventToProgress } from '../lib/providers/progress.mjs';
import { chatCompletion as kiroChat } from '../lib/kiro-cli.mjs';
import { SseHub } from '../web/sse.mjs';

function script(t, name, body) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-live-'));
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { bin, dir };
}

// ─── runner ──────────────────────────────────────────────────────────────────

test('runCli streams lines as they arrive and does not block the event loop', async (t) => {
  const { bin } = script(t, 'slow', "echo one; sleep 0.3; printf 'two\\r'; echo three >&2; sleep 0.3; echo four");
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 50);
  const lines = [];
  const errs = [];
  const { stdout, stderr } = await runCli(bin, [], { onStdoutLine: (l) => lines.push(l), onStderrLine: (l) => errs.push(l) });
  clearInterval(timer);
  assert.ok(ticks >= 5, `timers kept firing during the run (got ${ticks})`);
  assert.deepEqual(lines, ['one', 'two', 'four'], 'a \\r ends a line too');
  assert.deepEqual(errs, ['three']);
  assert.match(stdout, /one\ntwo\rfour\n/);
  assert.equal(stderr, 'three\n');
});

test('runCli rejects on timeout, non-zero exit, and a missing binary — never a truncated success', async (t) => {
  const { bin: hang } = script(t, 'hang', 'echo partial; sleep 5');
  await assert.rejects(runCli(hang, [], { timeoutMs: 200, killGraceMs: 100 }), (e) => e.timedOut === true && e.code === 'ETIMEDOUT');
  const { bin: fail } = script(t, 'fail', 'echo boom >&2; exit 3');
  await assert.rejects(runCli(fail, []), (e) => e.status === 3 && /boom/.test(e.stderr));
  await assert.rejects(runCli(join(tmpdir(), 'no-such-cli-xyz'), []), (e) => e.code === 'ENOENT');
});

// ─── Claude stream-json ──────────────────────────────────────────────────────

const RESULT = { type: 'result', subtype: 'success', result: '{"files":[]}', is_error: false, total_cost_usd: 0.37, duration_ms: 19475, usage: { input_tokens: 10, output_tokens: 5 } };

test('parseStreamResult takes the final result event, and still accepts a single json object', () => {
  const stream = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-5' }),
    'a warning line that is not json',
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }),
    JSON.stringify(RESULT),
  ].join('\n');
  assert.equal(parseStreamResult(stream).total_cost_usd, 0.37);
  assert.equal(parseStreamResult(JSON.stringify({ result: 'x', is_error: false })).result, 'x');
  assert.equal(parseStreamResult('not json'), null);
});

test('claudeEventToProgress: deltas, tool calls and lifecycle — full messages are not repeated as text', () => {
  assert.deepEqual(claudeEventToProgress({ type: 'stream_event', event: { delta: { type: 'text_delta', text: '{"fi' } } }), [{ kind: 'text', text: '{"fi' }]);
  assert.deepEqual(claudeEventToProgress({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'hmm' } } }), [{ kind: 'thinking', text: 'hmm' }]);
  assert.deepEqual(claudeEventToProgress({
    type: 'assistant', message: { content: [{ type: 'text', text: 'already streamed' }, { type: 'tool_use', name: 'Read', input: { file_path: '/r/SKILL.md' } }] },
  }), [{ kind: 'tool', name: 'Read', detail: '/r/SKILL.md' }]);
  assert.match(claudeEventToProgress(RESULT)[0].text, /Model reply received in 19s · \$0\.37/);
  assert.deepEqual(claudeEventToProgress({ type: 'user' }), []);
});

test('buildClaudeArgs asks for stream-json with --verbose and partial messages', () => {
  const args = buildClaudeArgs({ composed: 'x' });
  const i = args.indexOf('--output-format');
  assert.equal(args[i + 1], 'stream-json');
  assert.ok(args.includes('--verbose'), 'the CLI refuses stream-json under -p without --verbose');
  assert.ok(args.includes('--include-partial-messages'));
});

test('the Claude provider reports progress while it runs and returns the final result', async (t) => {
  const lines = [
    { type: 'system', subtype: 'init', model: 'claude-sonnet-5' },
    { type: 'stream_event', event: { delta: { type: 'text_delta', text: '{"files"' } } },
    { type: 'stream_event', event: { delta: { type: 'text_delta', text: ':[]}' } } },
    RESULT,
  ].map((o) => JSON.stringify(o)).join('\n');
  const { bin } = script(t, 'claude', `cat <<'EOF'\n${lines}\nEOF`);
  const seen = [];
  const res = await claudeChat({ messages: [{ role: 'user', content: 'hi' }], responseFormat: { type: 'json_object' } },
    { config: {}, binary: bin, onProgress: (p) => seen.push(p) });
  assert.equal(res.choices[0].message.content, '{"files":[]}');
  assert.deepEqual(seen.map((p) => p.kind), ['status', 'text', 'text', 'status']);
});

test('the Kiro provider reports its stdout lines, colour codes removed', async (t) => {
  const E = String.fromCharCode(27);
  const { bin } = script(t, 'kiro-cli', `printf '${E}[32mReading the skill${E}[0m\\n\\n{"files":[]}\\n'; printf ' > Credits: 0.04\\n' >&2`);
  const seen = [];
  await kiroChat({ messages: [{ role: 'user', content: 'hi' }], responseFormat: { type: 'json_object' } },
    { config: {}, binary: bin, onProgress: (p) => seen.push(p) });
  assert.deepEqual(seen, [{ kind: 'line', text: 'Reading the skill' }, { kind: 'line', text: '{"files":[]}' }]);
});

// ─── replay ──────────────────────────────────────────────────────────────────

function fakeConn() {
  const req = new EventEmitter();
  const chunks = [];
  const res = { writableEnded: false, writeHead() {}, write(c) { chunks.push(c); }, end() { this.writableEnded = true; } };
  const events = () => chunks.join('').split('\n\n').filter((b) => b.startsWith('event:'))
    .map((b) => { const [e, d] = b.split('\n'); return { event: e.slice(7), data: JSON.parse(d.slice(6)) }; });
  return { req, res, events, close: () => req.emit('close') };
}

test('a page that connects late gets the whole run, marked as replayed, with text coalesced', () => {
  const hub = new SseHub();
  hub.begin('t');
  hub.publish('t', 'started', { startedAt: 'x', timeoutMs: 120000 });
  hub.publish('t', 'progress', { kind: 'text', text: 'ab' });
  hub.publish('t', 'progress', { kind: 'text', text: 'cd' });
  hub.publish('t', 'progress', { kind: 'tool', name: 'Read', detail: 'f' });
  hub.publish('t', 'failed', { error: 'parse error' });
  hub.end('t');
  assert.equal(hub.isRunning('t'), false);

  const c = fakeConn();
  hub.subscribe('t', c.req, c.res, { replay: true });
  const ev = c.events();
  assert.deepEqual(ev.map((e) => e.event), ['started', 'progress', 'progress', 'failed']);
  assert.equal(ev[1].data.text, 'abcd', 'streamed text is one entry in the buffer');
  assert.ok(ev.every((e) => e.data.replayed === true), 'replayed events are marked');
  c.close();
});

test('replay is opt-in, is reset by the next run, and expires after the linger window', () => {
  const hub = new SseHub({ lingerMs: 0 });
  hub.begin('t');
  hub.publish('t', 'started', {});
  const plain = fakeConn();
  hub.subscribe('t', plain.req, plain.res);
  assert.equal(plain.events().length, 0, 'no replay unless asked');
  hub.publish('t', 'progress', { kind: 'status', text: 'live' });
  assert.equal(plain.events()[0].data.replayed, undefined, 'a live event is not marked');
  hub.begin('t');
  const fresh = fakeConn();
  hub.subscribe('t', fresh.req, fresh.res, { replay: true });
  assert.equal(fresh.events().length, 0, 'begin() drops the previous run');
  hub.publish('t', 'done', {});
  hub.end('t');
  const later = fakeConn();
  hub.subscribe('t', later.req, later.res, { replay: true });
  assert.equal(later.events().length, 0, 'a finished run past its linger window is not replayed');
  for (const c of [plain, fresh, later]) c.close();
});

test('topics that never begin() are not recorded — the global feed does not grow', () => {
  const hub = new SseHub();
  for (let i = 0; i < 50; i += 1) hub.publish('events', 'candidate-updated', { i });
  assert.equal(hub.runs.size, 0);
});

// ─── the reply that failed a real auto-fix ───────────────────────────────────

test('a JSON reply whose file contents hold fences and raw newlines parses (real auto-fix failure)', async () => {
  // Same shape as the reply that failed on verify-web-app-branch: a bare JSON object, mostly
  // escaped, but with LITERAL newlines inside the test file's string — so a real "```\n" appears
  // in the text, and the unanchored fence search returned "## Positive…" as the JSON.
  const { extractJsonObject } = await import('../lib/llm-json.mjs');
  const { parseAuthorResponse, escapeControlCharsInStrings } = await import('../lib/author.mjs');
  const testFile = "---\nname: t\n---\n## Expect\n```yaml\nforbidden: []\n```\n\n## Positive\n\n### report.md\n```markdown\nok\n```\n";
  const reply = `{"files":[{"path":"SKILL.md","content":"---\\nname: t\\n---\\nbody"},{"path":"tests/t.example.md","content":"${testFile}"}]}`;

  const extracted = extractJsonObject(reply);
  assert.ok(extracted.startsWith('{"files"'), 'a reply that is a JSON object is never searched for a fence');
  const parsed = parseAuthorResponse(extracted);
  assert.deepEqual(parsed.files.map((f) => f.path), ['SKILL.md', 'tests/t.example.md']);
  assert.equal(parsed.files[1].content, testFile, 'the raw newlines become the newlines they meant');

  // A fenced reply is still unwrapped, and whitespace BETWEEN tokens is not touched by the repair.
  assert.equal(JSON.parse(extractJsonObject('```json\n{"a": 1}\n```')).a, 1);
  assert.equal(escapeControlCharsInStrings('{\n  "a": "x\ny"\n}'), '{\n  "a": "x\\ny"\n}');
});

// ─── inline regex flags and the readable live reply ─────────────────────────

test('compilePattern reads a leading (?i)/(?s) as flags; the validator accepts it; mid-pattern stays an error', async () => {
  const { compilePattern, normalizePattern } = await import('../bench/lib/pattern.mjs');
  // The six patterns a real auto-fixed draft shipped all started with (?i).
  assert.ok(compilePattern('(?i)migration').test('MIGRATION status'));
  assert.ok(compilePattern('(?i)ready for review(?!.{0,400}git status)').test('Ready for review'));
  assert.equal(normalizePattern('(?is)a.b').flags, 'is');
  assert.ok(compilePattern('(?s)a.b').test('a\nb'), '(?s) turns on dotAll');
  assert.ok(compilePattern('plain').flags.includes('i'), 'every pattern is still case-insensitive');
  assert.throws(() => compilePattern('a(?i)b'), /Invalid group/, 'JavaScript cannot scope a flag mid-pattern');
});

test('the authoring and auto-fix prompts both state the pattern rule', async () => {
  const { PATTERN_RULE } = await import('../lib/prompt.mjs');
  const { buildAutofixMessages } = await import('../lib/autofix.mjs');
  assert.match(PATTERN_RULE, /JavaScript regular expression/);
  assert.match(PATTERN_RULE, /\(\?i\)/);
  const user = buildAutofixMessages({ skillName: 's', content: 'x', failedRows: [{ id: 'tests', label: 'Tests' }] })[1].content;
  assert.ok(user.includes(PATTERN_RULE));
});

test('prettyReply turns a streaming JSON files reply into headed, readable text', async () => {
  const { prettyReply } = await import('../web/app/src/replyText.js');
  const partial = '{"files":[{"path":"SKILL.md","content":"---\\nname: x\\n---\\nsay \\"hi\\""},{"path":"tests/t.example.md","content":"## Task\\nrun it';
  assert.equal(prettyReply(partial), '── SKILL.md ──\n---\nname: x\n---\nsay "hi"\n\n── tests/t.example.md ──\n## Task\nrun it');
  const done = '{"files":[{"path":"a.md","content":"x\\\\ny"}]}';
  assert.equal(prettyReply(done), '── a.md ──\nx\\ny', 'an escaped backslash stays a backslash');
  assert.equal(prettyReply('Reading the skill…'), 'Reading the skill…', 'non-JSON text is shown as it came');
});
