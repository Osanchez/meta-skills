/**
 * providers-openrouter.test.mjs — the OpenRouter provider against a stubbed client. No network, no key.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import {
  chat, turn, appendToolResults, resolveModelSettings, clientOptions, OpenRouterError, BASE_URL,
} from '../lib/providers/openrouter.mjs';
import { LLM_USAGE_LOG_PATH } from '../lib/paths.mjs';

const CONFIG = {
  models: {
    judge: { provider: 'openrouter', model: 'vendor/model-a' },
    summaries: { provider: 'openrouter', model: 'vendor/model-b', effort: 'high' },
    tests: { provider: 'openrouter', model: 'vendor/no-tools' },
    author: { provider: 'openrouter' },
  },
  providers: { openrouter: { models: [
    { id: 'vendor/model-a', structuredOutputs: true, rates: { input: 1, output: 2, cacheRead: 0.5 } },
    { id: 'vendor/model-b' },
    { id: 'vendor/no-tools', tools: false },
  ] } },
};

function resp(over = {}) {
  return {
    model: 'vendor/model-a',
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"ok":true}' } }],
    usage: { prompt_tokens: 1000, completion_tokens: 200, cost: 0.0123,
      prompt_tokens_details: { cached_tokens: 400 }, completion_tokens_details: { reasoning_tokens: 50 } },
    ...over,
  };
}
function stub(r = resp()) {
  const calls = [];
  return { calls, chat: { completions: { create: async (body, o) => { calls.push({ body, o }); if (r instanceof Error) throw r; return r; } } } };
}
const MSGS = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }];
const rows = () => (existsSync(LLM_USAGE_LOG_PATH) ? readFileSync(LLM_USAGE_LOG_PATH, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('client options: OpenRouter base URL, key passed only to the SDK, title header', () => {
  const o = clientOptions('k');
  assert.equal(o.baseURL, 'https://openrouter.ai/api/v1');
  assert.equal(BASE_URL, o.baseURL);
  assert.equal(o.defaultHeaders['X-Title'], 'meta-skills');
  assert.ok(!('HTTP-Referer' in o.defaultHeaders));
});

test('no key and no injected client: typed no-key error that names the Settings field, without a key value', async () => {
  const saved = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  try {
    await assert.rejects(chat({ messages: MSGS }, { config: CONFIG, job: 'judge' }), (e) => e.code === 'no-key' && /Settings/.test(e.message));
  } finally { if (saved !== undefined) process.env.OPENROUTER_API_KEY = saved; }
});

test('a job with no configured model throws bad-request pointing at Settings', async () => {
  const c = stub();
  await assert.rejects(chat({ messages: MSGS }, { client: c, config: CONFIG, job: 'author' }), (e) => e instanceof OpenRouterError && e.code === 'bad-request' && /Settings/.test(e.message));
  assert.equal(c.calls.length, 0);
  assert.throws(() => resolveModelSettings({}, 'judge'), { code: 'bad-request' });
});

test('chat: request shape, no data-collection param, effort omitted unless configured', async () => {
  const c = stub();
  const r = await chat({ messages: MSGS }, { client: c, config: CONFIG, job: 'judge' });
  const body = c.calls[0].body;
  assert.equal(body.model, 'vendor/model-a');
  assert.ok(!('reasoning' in body));
  assert.ok(!JSON.stringify(body).includes('data_collection'));
  assert.equal(r.choices[0].finish_reason, 'stop');
  assert.equal(r._provider, 'openrouter');
  const c2 = stub(resp({ model: 'vendor/model-b' }));
  await chat({ messages: MSGS }, { client: c2, config: CONFIG, job: 'summaries' });
  assert.deepEqual(c2.calls[0].body.reasoning, { effort: 'high' });
});

test('structured output: json_schema only for flagged models, else prompt plus extraction', async () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
  const a = stub();
  await chat({ messages: MSGS, responseFormat: { type: 'json_schema', schema } }, { client: a, config: CONFIG, job: 'judge' });
  assert.equal(a.calls[0].body.response_format.type, 'json_schema');
  assert.deepEqual(a.calls[0].body.response_format.json_schema.schema, schema);
  const b = stub(resp({ model: 'vendor/model-b', choices: [{ finish_reason: 'stop', message: { content: 'Sure:\n```json\n{"ok":true}\n```' } }] }));
  const r = await chat({ messages: MSGS, responseFormat: { type: 'json_schema', schema } }, { client: b, config: CONFIG, job: 'summaries' });
  assert.ok(!('response_format' in b.calls[0].body));
  assert.match(b.calls[0].body.messages[0].content, /single JSON object/);
  assert.equal(r.choices[0].message.content, '{"ok":true}');
});

test('finish_reason length passes through as length', async () => {
  const c = stub(resp({ choices: [{ finish_reason: 'length', message: { content: 'cut' } }] }));
  const r = await chat({ messages: MSGS }, { client: c, config: CONFIG, job: 'judge' });
  assert.equal(r.choices[0].finish_reason, 'length');
});

test('usage row: reported cost, provider openrouter, cached and reasoning tokens', async () => {
  const before = rows().length;
  await chat({ messages: MSGS }, { client: stub(), config: CONFIG, job: 'judge' });
  const all = rows();
  assert.equal(all.length, before + 1);
  const row = all.at(-1);
  assert.equal(row.provider, 'openrouter');
  assert.equal(row.costUsdReported, 0.0123);
  assert.equal(row.usage.cache_read_input_tokens, 400);
  assert.equal(row.usage.reasoning_tokens, 50);
  assert.equal(row.effort, null);
});

test('turn: tool_calls parsing, usage and reported cost', async () => {
  const msg = { role: 'assistant', content: null, tool_calls: [
    { id: 'c1', type: 'function', function: { name: 'bash', arguments: '{"cmd":"ls"}' } },
    { id: 'c2', type: 'function', function: { name: 'read', arguments: '{"p":"a"}' } },
  ] };
  const c = stub(resp({ choices: [{ finish_reason: 'tool_calls', message: msg }] }));
  const t = await turn({ system: 'S', history: [{ role: 'user', content: 'x' }], tools: [{ name: 'bash', description: 'd', input_schema: { type: 'object' } }, { name: 'read', input_schema: { type: 'object' } }] }, { client: c, config: CONFIG, job: 'judge', recordUsage: false });
  assert.equal(t.stop, 'tool_use');
  assert.deepEqual(t.toolCalls, [{ id: 'c1', name: 'bash', input: { cmd: 'ls' }, runnable: true }, { id: 'c2', name: 'read', input: { p: 'a' }, runnable: true }]);
  assert.deepEqual(t.usage, { input: 600, output: 200, cacheRead: 400, cacheWrite: 0, reasoning: 50 });
  assert.equal(t.costUsd, 0.0123);
  assert.equal(t.costBasis, 'reported');
  assert.equal(t.raw, msg);
  const body = c.calls[0].body;
  assert.equal(body.messages[0].role, 'system');
  assert.deepEqual(body.tools[0], { type: 'function', function: { name: 'bash', description: 'd', parameters: { type: 'object' } } });
});

test('turn stop mapping: length, content_filter, plain end', async () => {
  const mk = (fr) => stub(resp({ choices: [{ finish_reason: fr, message: { role: 'assistant', content: 't' } }] }));
  const run = (fr) => turn({ history: [{ role: 'user', content: 'x' }] }, { client: mk(fr), config: CONFIG, job: 'judge', recordUsage: false });
  assert.equal((await run('length')).stop, 'max_tokens');
  assert.equal((await run('content_filter')).stop, 'refusal');
  assert.equal((await run('stop')).stop, 'end');
});

test('appendToolResults: assistant as returned, then one tool message per call in call order', () => {
  const raw = { role: 'assistant', content: null, tool_calls: [] };
  const tr = { raw, toolCalls: [{ id: 'a', name: 'x', input: {} }, { id: 'b', name: 'y', input: {} }] };
  const h = [{ role: 'user', content: 'q' }];
  const out = appendToolResults(h, tr, [{ id: 'b', content: 'B' }, { id: 'a', content: 'A', isError: true }]);
  assert.notEqual(out, h);
  assert.equal(h.length, 1); // input not mutated
  assert.equal(out[1], raw);
  assert.deepEqual(out.slice(2), [
    { role: 'tool', tool_call_id: 'a', content: 'Error: A' },
    { role: 'tool', tool_call_id: 'b', content: 'B' },
  ]);
});

test('cost: computed from rates when not reported, null (never 0) when nothing prices it', async () => {
  const noCost = (model) => resp({ model, usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } } });
  const t1 = await turn({ history: [{ role: 'user', content: 'x' }] }, { client: stub(noCost('vendor/model-a')), config: CONFIG, job: 'judge', recordUsage: false });
  assert.equal(t1.costBasis, 'computed');
  assert.ok(Math.abs(t1.costUsd - (600 * 1 + 200 * 2 + 400 * 0.5) / 1e6) < 1e-12);
  const t2 = await turn({ history: [{ role: 'user', content: 'x' }] }, { client: stub(noCost('vendor/model-b')), config: CONFIG, job: 'summaries', recordUsage: false });
  assert.equal(t2.costUsd, null);
});

test('tools:false model: turn with tools throws bad-request before any request', async () => {
  const c = stub();
  await assert.rejects(turn({ history: [{ role: 'user', content: 'x' }], tools: [{ name: 't' }] }, { client: c, config: CONFIG, job: 'tests' }), (e) => e.code === 'bad-request');
  assert.equal(c.calls.length, 0);
});

test('typed error mapping from SDK error classes', async () => {
  const mk = (name, status) => Object.assign(new Error('boom'), { name, status });
  const cases = [['AuthenticationError', 401, 'auth'], ['RateLimitError', 429, 'rate-limit'], ['BadRequestError', 400, 'bad-request'], ['InternalServerError', 503, 'overloaded'], ['APIConnectionError', undefined, 'overloaded']];
  for (const [name, status, code] of cases) {
    await assert.rejects(chat({ messages: MSGS }, { client: stub(mk(name, status)), config: CONFIG, job: 'judge', recordUsage: false }), (e) => e.code === code);
  }
});

test('recordUsage:false writes no row; default writes one', async () => {
  const n = rows().length;
  await turn({ history: [{ role: 'user', content: 'x' }] }, { client: stub(), config: CONFIG, job: 'judge', recordUsage: false });
  assert.equal(rows().length, n);
  await turn({ history: [{ role: 'user', content: 'x' }] }, { client: stub(), config: CONFIG, job: 'judge' });
  assert.equal(rows().length, n + 1);
});

test('opts.model / opts.effort win over the job config', async () => {
  const c = stub(resp({ model: 'vendor/other' }));
  await chat({ messages: MSGS }, { client: c, config: CONFIG, job: 'judge', model: 'vendor/other', effort: 'low' });
  assert.equal(c.calls[0].body.model, 'vendor/other');
  assert.deepEqual(c.calls[0].body.reasoning, { effort: 'low' });
  const c2 = stub();
  await turn({ history: [{ role: 'user', content: 'x' }] }, { client: c2, config: {}, model: 'vendor/x', recordUsage: false });
  assert.equal(c2.calls[0].body.model, 'vendor/x');
});

test('a job routed to another provider with no opts.model is a typed bad-request, before any request', async () => {
  const c = stub();
  await assert.rejects(chat({ messages: MSGS }, { client: c, config: { models: { judge: { provider: 'gemini' } } }, job: 'judge' }), (e) => e instanceof OpenRouterError && e.code === 'bad-request');
  assert.equal(c.calls.length, 0);
});

test('turn: malformed JSON arguments are invalid (not input {}); unknown tools and schema violations too; length runs nothing', async () => {
  const tools = [{ name: 'a', inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] } }];
  const tc = (id, name, args) => ({ id, type: 'function', function: { name, arguments: args } });
  const mk = (fr) => stub(resp({ choices: [{ finish_reason: fr, message: { role: 'assistant', content: null, tool_calls: [
    tc('ok', 'a', '{"n":1}'), tc('mal', 'a', '{"n":'), tc('bad', 'a', '{"n":"x"}'), tc('unk', 'zzz', '{}'),
  ] } }] }));
  const t = await turn({ history: [{ role: 'user', content: 'x' }], tools }, { client: mk('tool_calls'), config: CONFIG, job: 'judge', recordUsage: false });
  assert.deepEqual(t.toolCalls.map((c) => c.runnable), [true, false, false, false]);
  assert.match(t.toolCalls[1].invalid, /not valid JSON/);
  assert.deepEqual(t.toolCalls[1].input, {});
  const cut = await turn({ history: [{ role: 'user', content: 'x' }], tools }, { client: mk('length'), config: CONFIG, job: 'judge', recordUsage: false });
  assert.equal(cut.stop, 'max_tokens');
  assert.ok(cut.toolCalls.every((c) => c.runnable === false));
});

test('appendToolResults: a missing result becomes an error "Tool was not run." message', () => {
  const tr = { raw: { role: 'assistant', content: null }, toolCalls: [{ id: 'a', name: 'x', input: {}, runnable: true }] };
  const out = appendToolResults(Object.freeze([{ role: 'user', content: 'q' }]), tr, []);
  assert.deepEqual(out.at(-1), { role: 'tool', tool_call_id: 'a', content: 'Error: Tool was not run.' });
});

test('rows: provider openrouter, costBasis reported with costUsdReported; computed fallback labelled computed; unpriced is null', async () => {
  const n = rows().length;
  await chat({ messages: MSGS }, { client: stub(), config: CONFIG, job: 'judge' });
  const r1 = rows().at(-1);
  assert.equal(r1.provider, 'openrouter');
  assert.equal(r1.costBasis, 'reported');
  assert.equal(r1.costUsdReported, 0.0123);
  assert.equal('costUsdComputed' in r1, false);
  const noCost = (model) => resp({ model, usage: { prompt_tokens: 1000, completion_tokens: 200 } });
  await chat({ messages: MSGS }, { client: stub(noCost('vendor/model-a')), config: CONFIG, job: 'judge' });
  const r2 = rows().at(-1);
  assert.equal(r2.costBasis, 'computed');
  assert.equal(typeof r2.costUsdComputed, 'number');
  await chat({ messages: MSGS }, { client: stub(noCost('vendor/model-b')), config: CONFIG, job: 'summaries' });
  const r3 = rows().at(-1);
  assert.equal(r3.costBasis, 'computed');
  assert.equal(r3.costUsdComputed, null);
  assert.equal(rows().length, n + 3);
});
