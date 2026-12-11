/**
 * providers-anthropic.test.mjs — turn() and appendToolResults() against a stubbed client. No network.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { turn, appendToolResults, AnthropicApiError, mapSdkError } from '../lib/providers/anthropic.mjs';
import * as legacy from '../lib/anthropic-api.mjs';
import * as modern from '../lib/providers/anthropic.mjs';
import { LLM_USAGE_LOG_PATH } from '../lib/paths.mjs';

const CONFIG = {
  authoring: {
    models: { agent: { model: 'claude-sonnet-5-5', effort: 'medium' } },
    rates: { 'claude-sonnet-5-5': { inputPer1M: 2, outputPer1M: 10 } },
  },
};
const TOOLS = [{
  name: 'read_file',
  description: 'Read a file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
}];
const HISTORY = [{ role: 'user', content: 'Look at a.txt' }];

function reply(over = {}) {
  return {
    model: 'claude-sonnet-5-5',
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: 'plan', signature: 'sig-1' },
      { type: 'text', text: 'Reading.' },
      { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.txt' } },
      { type: 'tool_use', id: 'tu_2', name: 'read_file', input: { path: 'b.txt' } },
    ],
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
    ...over,
  };
}

function stubClient(msg = reply(), err = null) {
  const calls = [];
  return {
    calls,
    beta: { messages: { stream(body, reqOpts) {
      calls.push({ body, reqOpts });
      return { finalMessage: async () => { if (err) throw err; return msg; } };
    } } },
  };
}

const rowCount = () => (existsSync(LLM_USAGE_LOG_PATH) ? readFileSync(LLM_USAGE_LOG_PATH, 'utf8').split('\n').filter(Boolean).length : 0);

test('legacy path re-exports everything', () => {
  for (const k of Object.keys(modern)) assert.equal(legacy[k], modern[k], k);
});

test('turn request shape: strict tools, auto choice, adaptive thinking, no forbidden params', async () => {
  const client = stubClient();
  await turn({ system: 'Be brief.', history: HISTORY, tools: TOOLS, maxTokens: 4000 }, { client, config: CONFIG, recordUsage: false });
  const { body } = client.calls[0];
  assert.equal(body.model, 'claude-sonnet-5-5');
  assert.deepEqual(body.thinking, { type: 'adaptive' });
  assert.equal(body.output_config.effort, 'medium');
  assert.deepEqual(body.tool_choice, { type: 'auto' });
  assert.equal(body.max_tokens, 4000);
  assert.equal(body.system, 'Be brief.');
  assert.equal(body.tools[0].strict, true);
  assert.equal(body.tools[0].input_schema.additionalProperties, false);
  assert.deepEqual(body.tools[0].input_schema.required, ['path']);
  for (const k of ['temperature', 'top_p', 'top_k']) assert.ok(!(k in body), k);
  assert.ok(!JSON.stringify(body).includes('budget_tokens'));
  assert.equal(body.messages.at(-1).role, 'user');
});

test('server fallbacks are sent only for FALLBACK_MODELS', async () => {
  const c1 = stubClient();
  await turn({ history: HISTORY, tools: TOOLS }, { client: c1, config: CONFIG, recordUsage: false });
  assert.equal(c1.calls[0].body.fallbacks, 'default');
  const haiku = { authoring: { models: { agent: 'claude-haiku-5-5' } } };
  const c2 = stubClient(reply({ model: 'claude-haiku-5-5' }));
  await turn({ history: HISTORY, tools: TOOLS }, { client: c2, config: haiku, recordUsage: false });
  assert.ok(!('fallbacks' in c2.calls[0].body));
  assert.ok(!('betas' in c2.calls[0].body));
});

test('turn result: neutral fields, cost computed, raw keeps thinking blocks unchanged', async () => {
  const msg = reply();
  const client = stubClient(msg);
  const t = await turn({ history: HISTORY, tools: TOOLS }, { client, config: CONFIG, recordUsage: false });
  assert.equal(t.stop, 'tool_use');
  assert.equal(t.text, 'Reading.');
  assert.deepEqual(t.toolCalls.map((c) => [c.id, c.name, c.runnable]), [['tu_1', 'read_file', true], ['tu_2', 'read_file', true]]);
  assert.deepEqual(t.usage, { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, reasoning: 0 });
  assert.equal(t.costBasis, 'computed');
  assert.ok(t.costUsd > 0);
  assert.equal(t.raw.role, 'assistant');
  assert.equal(t.raw.content, msg.content);
  assert.deepEqual(t.raw.content[0], { type: 'thinking', thinking: 'plan', signature: 'sig-1' });
});

test('appendToolResults: one user message, call order, is_error on failure, raw round trip', async () => {
  const client = stubClient();
  const t = await turn({ history: HISTORY, tools: TOOLS }, { client, config: CONFIG, recordUsage: false });
  const h2 = appendToolResults(HISTORY, t, [
    { id: 'tu_2', content: 'boom', isError: true },
    { id: 'tu_1', content: 'hello', isError: false },
  ]);
  assert.equal(h2.length, 3);
  assert.equal(h2[1], t.raw);
  assert.equal(h2[2].role, 'user');
  assert.deepEqual(h2[2].content, [
    { type: 'tool_result', tool_use_id: 'tu_1', content: 'hello' },
    { type: 'tool_result', tool_use_id: 'tu_2', content: 'boom', is_error: true },
  ]);
  assert.equal(HISTORY.length, 1, 'input history is not mutated');
  // second turn sends the thinking block back untouched
  await turn({ history: h2, tools: TOOLS }, { client, config: CONFIG, recordUsage: false });
  assert.deepEqual(client.calls[1].body.messages[1].content[0], { type: 'thinking', thinking: 'plan', signature: 'sig-1' });
  // raw not appended twice
  assert.equal(appendToolResults([...HISTORY, t.raw], t, [{ id: 'tu_1', content: 'x' }, { id: 'tu_2', content: 'y' }]).length, 3);
});

test('invalid tool input is marked, valid sibling stays runnable', async () => {
  const msg = reply({ content: [
    { type: 'tool_use', id: 'a', name: 'read_file', input: { path: 5 } },
    { type: 'tool_use', id: 'b', name: 'read_file', input: { path: 'ok', extra: 1 } },
    { type: 'tool_use', id: 'c', name: 'nope', input: {} },
    { type: 'tool_use', id: 'd', name: 'read_file', input: { path: 'ok' } },
  ] });
  const t = await turn({ history: HISTORY, tools: TOOLS }, { client: stubClient(msg), config: CONFIG, recordUsage: false });
  assert.deepEqual(t.toolCalls.map((c) => c.runnable), [false, false, false, true]);
  assert.match(t.toolCalls[0].invalid, /string/);
  assert.match(t.toolCalls[1].invalid, /not an allowed property/);
  assert.match(t.toolCalls[2].invalid, /unknown tool/);
});

test('max_tokens and refusal stops: reported, tool calls never runnable', async () => {
  for (const sr of ['max_tokens', 'refusal']) {
    const t = await turn({ history: HISTORY, tools: TOOLS }, { client: stubClient(reply({ stop_reason: sr })), config: CONFIG, recordUsage: false });
    assert.equal(t.stop, sr);
    assert.ok(t.toolCalls.length > 0);
    assert.ok(t.toolCalls.every((c) => c.runnable === false && c.invalid));
  }
  const end = await turn({ history: HISTORY }, { client: stubClient(reply({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] })), config: CONFIG, recordUsage: false });
  assert.equal(end.stop, 'end');
  assert.deepEqual(end.toolCalls, []);
});

test('typed error mapping from SDK errors', async () => {
  const cases = [[400, 'bad-request'], [401, 'auth'], [403, 'auth'], [429, 'rate-limit'], [529, 'overloaded'], [500, 'overloaded']];
  for (const [status, code] of cases) {
    const err = Object.assign(new Error('x'), { status });
    await assert.rejects(
      turn({ history: HISTORY, tools: TOOLS }, { client: stubClient(reply(), err), config: CONFIG, recordUsage: false }),
      (e) => e instanceof AnthropicApiError && e.code === code,
      String(status),
    );
  }
  const conn = Object.assign(new Error('x'), { name: 'APIConnectionError' });
  assert.equal(mapSdkError(conn).code, 'overloaded');
  const other = new Error('plain');
  assert.equal(mapSdkError(other), other);
});

test('no key and no injected client -> code no-key', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await assert.rejects(turn({ history: HISTORY }, { config: CONFIG, recordUsage: false }), (e) => e.code === 'no-key');
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('non-strict tool schema is refused', async () => {
  const bad = [{ name: 't', inputSchema: { type: 'object', additionalProperties: true } }];
  await assert.rejects(turn({ history: HISTORY, tools: bad }, { client: stubClient(), config: CONFIG, recordUsage: false }), (e) => e.code === 'bad-request');
});

test('recordUsage false writes no row; default writes one', async () => {
  const before = rowCount();
  await turn({ history: HISTORY, tools: TOOLS }, { client: stubClient(), config: CONFIG, recordUsage: false });
  assert.equal(rowCount(), before);
  await turn({ history: HISTORY, tools: TOOLS }, { client: stubClient(), config: CONFIG });
  assert.equal(rowCount(), before + 1);
  const rows = readFileSync(LLM_USAGE_LOG_PATH, 'utf8').trim().split('\n');
  assert.equal(JSON.parse(rows.at(-1)).provider, 'anthropic');
});

test('egress guard blocks a credential-shaped string in the new user content', async () => {
  const client = stubClient();
  const h = [{ role: 'user', content: 'key sk-ant-api03-' + 'a'.repeat(40) }];
  await assert.rejects(turn({ history: h }, { client, config: CONFIG, recordUsage: false }));
  assert.equal(client.calls.length, 0);
});

const MSGS = [{ role: 'user', content: 'hi' }];

test('opts.model / opts.effort win over the job config (chat and turn)', async () => {
  const c1 = stubClient(reply({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }));
  await legacy.chatCompletion({ messages: MSGS }, { client: c1, config: CONFIG, job: 'agent', model: 'claude-haiku-5-5', effort: 'high' });
  assert.equal(c1.calls[0].body.model, 'claude-haiku-5-5');
  assert.equal(c1.calls[0].body.output_config.effort, 'high');
  const c2 = stubClient();
  await turn({ history: HISTORY, tools: TOOLS }, { client: c2, config: CONFIG, model: 'claude-opus-5-5', effort: 'max', recordUsage: false });
  assert.equal(c2.calls[0].body.model, 'claude-opus-5-5');
  assert.equal(c2.calls[0].body.output_config.effort, 'max');
});

test('model comes from models.<job> (new shape) over the legacy keys', async () => {
  const c = stubClient();
  const cfg = { ...CONFIG, models: { agent: { provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'low' } } };
  await turn({ history: HISTORY, tools: TOOLS }, { client: c, config: cfg, recordUsage: false });
  assert.equal(c.calls[0].body.model, 'claude-haiku-5-5');
  assert.equal(c.calls[0].body.output_config.effort, 'low');
});

test('a job routed to another provider with no opts.model is a typed bad-request, before any request', async () => {
  const c = stubClient();
  const cfg = { models: { agent: { provider: 'gemini' }, judge: { provider: 'openrouter' } } };
  await assert.rejects(turn({ history: HISTORY }, { client: c, config: cfg }), (e) => e instanceof AnthropicApiError && e.code === 'bad-request');
  await assert.rejects(legacy.chatCompletion({ messages: MSGS }, { client: c, config: cfg, job: 'judge' }), (e) => e.code === 'bad-request');
  assert.equal(c.calls.length, 0);
});

test('chat maps SDK errors to typed errors too', async () => {
  for (const [status, code] of [[401, 'auth'], [429, 'rate-limit'], [400, 'bad-request'], [529, 'overloaded']]) {
    const err = Object.assign(new Error('x'), { status });
    await assert.rejects(legacy.chatCompletion({ messages: MSGS }, { client: stubClient(reply(), err), config: CONFIG }), (e) => e instanceof AnthropicApiError && e.code === code);
  }
});

test('appendToolResults never mutates its input and marks a missing result is_error "Tool was not run."', async () => {
  const t = await turn({ history: HISTORY, tools: TOOLS }, { client: stubClient(), config: CONFIG, recordUsage: false });
  const h = Object.freeze([...HISTORY]);
  const out = appendToolResults(h, t, [{ id: 'tu_1', content: 'ok' }]);
  assert.equal(h.length, 1);
  const blocks = out.at(-1).content;
  assert.deepEqual(blocks[1], { type: 'tool_result', tool_use_id: 'tu_2', content: 'Tool was not run.', is_error: true });
});

test('turn row: canonical provider id and costBasis computed', async () => {
  await turn({ history: HISTORY, tools: TOOLS }, { client: stubClient(), config: CONFIG });
  const rows = readFileSync(LLM_USAGE_LOG_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const row = rows.at(-1);
  assert.equal(row.provider, 'anthropic');
  assert.equal(row.costBasis, 'computed');
});
