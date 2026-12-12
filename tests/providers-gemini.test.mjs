/**
 * providers-gemini.test.mjs — the Gemini provider against a stubbed client. No network, no key.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import {
  chat, turn, appendToolResults, userStep, thinkingLevelFor, computeCostUsd, GeminiApiError,
} from '../lib/providers/gemini.mjs';
import { LLM_USAGE_LOG_PATH } from '../lib/paths.mjs';

const G = (model, effort) => ({ provider: 'gemini', ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
const CONFIG = { models: { author: G(), agent: G(), judge: G('gemini-4-neon', 'max'), summaries: G('gemini-3.5-flash-lite') } };

function stubClient(interaction) {
  const calls = [];
  return {
    calls,
    interactions: { create: async (body) => { calls.push(structuredClone(body)); return typeof interaction === 'function' ? interaction(calls.length) : interaction; } },
  };
}
const usage = { total_input_tokens: 1000, total_cached_tokens: 400, total_output_tokens: 200, total_thought_tokens: 300 };
const done = (over = {}) => ({ id: 'i1', status: 'completed', model: 'gemini-4-neon', output_text: '{"ok":true}', steps: [], usage, ...over });
const rows = () => (existsSync(LLM_USAGE_LOG_PATH) ? readFileSync(LLM_USAGE_LOG_PATH, 'utf8').trim().split('\n').filter(Boolean) : []);
const lastRow = () => JSON.parse(rows().at(-1));
const MSGS = [{ role: 'system', content: 'You write skills.' }, { role: 'user', content: 'Draft one.' }];

test('chat: json schema request shape, stateless, thinking level mapped', async () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
  const client = stubClient(done());
  const res = await chat({ messages: MSGS, responseFormat: { type: 'json_schema', schema } }, { client, config: CONFIG, job: 'judge' });
  const b = client.calls[0];
  assert.equal(b.model, 'gemini-4-neon');
  assert.equal(b.store, false);
  assert.equal(b.system_instruction, 'You write skills.');
  assert.deepEqual(b.input, [userStep('Draft one.')]);
  assert.deepEqual(b.response_format, { type: 'text', mime_type: 'application/json', schema });
  assert.equal(b.generation_config.thinking_level, 'xhigh');
  assert.equal(res.choices[0].message.content, '{"ok":true}');
  assert.equal(res.choices[0].finish_reason, 'stop');
  assert.equal(res._provider, 'gemini');
});

test('chat: incomplete maps to finish_reason length', async () => {
  const res = await chat({ messages: MSGS }, { client: stubClient(done({ status: 'incomplete' })), config: CONFIG });
  assert.equal(res.choices[0].finish_reason, 'length');
});

test('thinking level: clamped per model, omitted for unknown models', () => {
  assert.equal(thinkingLevelFor('gemini-4-carbon', 'low'), 'low');
  assert.equal(thinkingLevelFor('gemini-3.5-flash-lite', 'max'), 'high');
  assert.equal(thinkingLevelFor('gemini-3.5-flash-lite', 'xhigh'), 'high');
  assert.equal(thinkingLevelFor('some-other-model', 'high'), null);
});

test('usage and cost: cached split out of input, thoughts billed as output, row written', async () => {
  const before = rows().length;
  const res = await chat({ messages: MSGS }, { client: stubClient(done()), config: CONFIG, job: 'judge' });
  // neon rates 3 / 15 / 0.15: input 600, cached 400, output 200 + thought 300
  const expected = (600 * 3 + 500 * 15 + 400 * 0.15) / 1e6;
  assert.ok(Math.abs(lastRow().costUsdComputed - expected) < 1e-12);
  assert.equal(rows().length, before + 1);
  const row = lastRow();
  assert.equal(row.provider, 'gemini');
  assert.equal(row.costBasis, 'computed');
  assert.equal(row.usage.completion_tokens, 500);
  assert.equal(row.usage.prompt_tokens, 1000);
  assert.equal(res.usage.completion_tokens, 500);
  assert.equal(computeCostUsd({ input: 1, output: 1, cacheRead: 0, reasoning: 0 }, 'unpriced-model', {}), null);
});

test('turn: tool declaration and function_call parsing', async () => {
  const tools = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];
  const client = stubClient(done({
    status: 'requires_action', output_text: undefined,
    steps: [{ type: 'thought', signature: 'sig-t' }, { type: 'function_call', id: 'c1', name: 'read_file', arguments: { path: 'a.md' }, signature: 'sig-c' }],
  }));
  const t = await turn({ system: 'be brief', history: [userStep('go')], tools, maxTokens: 500 }, { client, config: CONFIG, job: 'agent' });
  const b = client.calls[0];
  assert.deepEqual(b.tools, [{ type: 'function', name: 'read_file', description: 'Read a file', parameters: tools[0].parameters }]);
  assert.equal(b.generation_config.max_output_tokens, 500);
  assert.equal(t.stop, 'tool_use');
  assert.deepEqual(t.toolCalls, [{ id: 'c1', name: 'read_file', input: { path: 'a.md' }, runnable: true }]);
  assert.deepEqual(t.usage, { input: 600, output: 200, cacheRead: 400, cacheWrite: 0, reasoning: 300 });
  assert.equal(t.costBasis, 'computed');
});

test('turn: parallel calls and signature round trip through appendToolResults', async () => {
  const modelSteps = [
    { type: 'thought', signature: 'sig-t' },
    { type: 'function_call', id: 'c1', name: 'a', arguments: {}, signature: 'sig-1' },
    { type: 'function_call', id: 'c2', name: 'b', arguments: { x: 1 }, signature: 'sig-2' },
  ];
  const client = stubClient((n) => (n === 1 ? done({ status: 'requires_action', steps: modelSteps }) : done({ output_text: 'finished' })));
  const tools = [{ name: 'a' }, { name: 'b' }];
  const h0 = [userStep('go')];
  const t1 = await turn({ history: h0, tools }, { client, config: CONFIG });
  assert.equal(t1.toolCalls.length, 2);
  const h1 = appendToolResults(h0, t1, [{ id: 'c2', content: 'boom', isError: true }, { id: 'c1', content: 'fine', isError: false }]);
  assert.deepEqual(h0, [userStep('go')]); // input not mutated
  assert.deepEqual(h1.slice(1, 4), modelSteps); // replayed unchanged, signatures intact
  assert.deepEqual(h1.slice(4), [
    { type: 'function_result', name: 'a', call_id: 'c1', result: [{ type: 'text', text: 'fine' }] },
    { type: 'function_result', name: 'b', call_id: 'c2', result: [{ type: 'text', text: 'boom' }], is_error: true },
  ]);
  const t2 = await turn({ history: h1, tools }, { client, config: CONFIG });
  assert.deepEqual(client.calls[1].input, h1);
  assert.equal(client.calls[1].input[1].signature, 'sig-t');
  assert.equal(t2.stop, 'end');
  assert.equal(t2.text, 'finished');
});

test('turn: max output maps to max_tokens', async () => {
  const t = await turn({ history: [userStep('go')] }, { client: stubClient(done({ status: 'incomplete' })), config: CONFIG });
  assert.equal(t.stop, 'max_tokens');
});

test('no key: typed no-key error naming the Settings field, key never in message', async () => {
  const saved = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    await assert.rejects(chat({ messages: MSGS }, { config: CONFIG }), (e) => {
      assert.ok(e instanceof GeminiApiError);
      assert.equal(e.code, 'no-key');
      assert.match(e.message, /Settings/);
      return true;
    });
  } finally {
    if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
  }
});

test('SDK HTTP errors map to typed codes', async () => {
  for (const [status, code] of [[401, 'auth'], [400, 'bad-request'], [429, 'rate-limit'], [503, 'overloaded']]) {
    const client = { interactions: { create: async () => { throw Object.assign(new Error('x'), { status }); } } };
    await assert.rejects(chat({ messages: MSGS }, { client, config: CONFIG }), (e) => e.code === code);
  }
});

test('recordUsage:false writes no usage row', async () => {
  const before = rows().length;
  await turn({ history: [userStep('go')] }, { client: stubClient(done()), config: CONFIG, recordUsage: false });
  assert.equal(rows().length, before);
});

test('opts.model / opts.effort win over the job config', async () => {
  const client = stubClient(done());
  await chat({ messages: MSGS }, { client, config: CONFIG, job: 'judge', model: 'gemini-3.5-flash-lite', effort: 'low' });
  assert.equal(client.calls[0].model, 'gemini-3.5-flash-lite');
  assert.equal(client.calls[0].generation_config.thinking_level, 'low');
  const c2 = stubClient(done());
  await turn({ history: [userStep('go')] }, { client: c2, config: {}, job: 'agent', model: 'gemini-4-hydrogen', recordUsage: false });
  assert.equal(c2.calls[0].model, 'gemini-4-hydrogen');
});

test('a job routed to another provider with no opts.model is a typed bad-request, before any request', async () => {
  const client = stubClient(done());
  await assert.rejects(chat({ messages: MSGS }, { client, config: { models: { judge: { provider: 'anthropic' } } }, job: 'judge' }), (e) => e instanceof GeminiApiError && e.code === 'bad-request');
  assert.equal(client.calls.length, 0);
});

test('turn: every toolCall is runnable or invalid; bad input and unknown tools are invalid; max_tokens runs nothing', async () => {
  const tools = [{ name: 'a', inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false } }];
  const steps = [
    { type: 'function_call', id: 'ok', name: 'a', arguments: { n: 1 } },
    { type: 'function_call', id: 'bad', name: 'a', arguments: { n: 'x' } },
    { type: 'function_call', id: 'unk', name: 'zzz', arguments: {} },
  ];
  const t = await turn({ history: [userStep('go')], tools }, { client: stubClient(done({ status: 'requires_action', steps })), config: CONFIG, recordUsage: false });
  assert.deepEqual(t.toolCalls.map((c) => c.runnable), [true, false, false]);
  assert.match(t.toolCalls[1].invalid, /integer/);
  assert.match(t.toolCalls[2].invalid, /unknown tool/);
  const cut = await turn({ history: [userStep('go')], tools }, { client: stubClient(done({ status: 'incomplete', steps })), config: CONFIG, recordUsage: false });
  assert.equal(cut.stop, 'max_tokens');
  assert.ok(cut.toolCalls.every((c) => c.runnable === false && c.invalid));
});

test('appendToolResults: never mutates its input; a missing result becomes an is_error "Tool was not run." step', () => {
  const h0 = Object.freeze([userStep('go')]);
  const tr = { raw: [{ type: 'function_call', id: 'c1', name: 'a', arguments: {} }], toolCalls: [{ id: 'c1', name: 'a', input: {}, runnable: true }] };
  const out = appendToolResults(h0, tr, []);
  assert.equal(h0.length, 1);
  assert.deepEqual(out.at(-1), { type: 'function_result', name: 'a', call_id: 'c1', result: [{ type: 'text', text: 'Tool was not run.' }], is_error: true });
});

test('chat writes a row with the canonical provider id and a costBasis matching its cost field', async () => {
  await chat({ messages: MSGS }, { client: stubClient(done()), config: CONFIG, job: 'judge' });
  const row = lastRow();
  assert.equal(row.provider, 'gemini');
  assert.equal(row.costBasis, 'computed');
  assert.equal(typeof row.costUsdComputed, 'number');
  assert.equal('costUsdReported' in row, false);
});

test('egress guard scans function_result and function_call arguments', async () => {
  const key = 'sk-ant-' + 'a'.repeat(40);
  const base = { role: 'user', content: 'go' };
  const call = { type: 'function_call', id: 'c1', name: 'Read', arguments: {} };
  for (const hist of [
    [userStep('go'), call, { type: 'function_result', name: 'Read', call_id: 'c1', result: `leaked ${key}` }],
    [userStep('go'), { ...call, arguments: { path: key } }, { type: 'function_result', name: 'Read', call_id: 'c1', result: 'ok' }],
  ]) {
    const client = stubClient(done());
    await assert.rejects(
      () => turn({ system: 's', history: hist, tools: [], maxTokens: 10 }, { client, model: 'stub-model', recordUsage: false }),
      (e) => e?.name === 'EgressBlockedError',
    );
    assert.equal(client.calls.length, 0, 'nothing sent');
  }
  void base;
});
