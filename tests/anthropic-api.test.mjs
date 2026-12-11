/**
 * anthropic-api.test.mjs — the `api` provider, against a stubbed client. No network, no key.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import {
  chatCompletion, buildRequest, FALLBACK_MODELS, resolveModelSettings, AnthropicApiError, FALLBACK_BETA,
} from '../lib/anthropic-api.mjs';
import { EgressBlockedError } from '../lib/egress-guard.mjs';
import { LLM_USAGE_LOG_PATH } from '../lib/paths.mjs';

const CONFIG = {
  authoring: {
    byHarness: { api: { model: 'claude-opus-5-5', effort: 'high' } },
    models: { summaries: { model: 'claude-haiku-5-5', effort: 'low' }, judge: 'claude-sonnet-5-5' },
    rates: { 'claude-opus-5-5': { inputPer1M: 5, outputPer1M: 25 } },
  },
};

function reply(over = {}) {
  return {
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"ok":true}' }],
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 },
    ...over,
  };
}

/** A client whose beta.messages.stream records its body and resolves finalMessage() to `msg`. */
function stubClient(msg = reply()) {
  const calls = [];
  return {
    calls,
    beta: { messages: { stream(body) {
      calls.push(body);
      return { on() {}, finalMessage: async () => msg };
    } } },
  };
}

const MSGS = [{ role: 'system', content: 'You write skills.' }, { role: 'user', content: 'Draft one.' }];
const lastUsageRow = () => {
  const lines = readFileSync(LLM_USAGE_LOG_PATH, 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
};

test('request shape: adaptive thinking, effort always sent, no forbidden params, no prefill', async () => {
  const client = stubClient();
  await chatCompletion({ messages: MSGS }, { client, config: CONFIG });
  const body = client.calls[0];
  assert.deepEqual(body.thinking, { type: 'adaptive' });
  assert.equal(body.output_config.effort, 'high');
  assert.equal(body.model, 'claude-opus-5-5');
  assert.deepEqual(body.betas, [FALLBACK_BETA]);
  assert.equal(body.fallbacks, 'default');
  assert.equal(body.system, 'You write skills.');
  assert.equal(body.messages.at(-1).role, 'user');
  const json = JSON.stringify(body);
  for (const k of ['budget_tokens', 'temperature', 'top_p', 'top_k', 'disabled']) {
    assert.ok(!json.includes(k), `${k} must not be sent`);
  }
});

test('effort is sent even with an empty config (defaults), per-job overrides apply', async () => {
  const c1 = stubClient();
  await chatCompletion({ messages: MSGS }, { client: c1, config: {} });
  assert.equal(c1.calls[0].model, 'claude-opus-5-5');
  assert.equal(c1.calls[0].output_config.effort, 'medium');

  const c2 = stubClient();
  await chatCompletion({ messages: MSGS }, { client: c2, config: CONFIG, job: 'summaries' });
  assert.equal(c2.calls[0].model, 'claude-haiku-5-5');
  assert.equal(c2.calls[0].output_config.effort, 'low');
  assert.deepEqual(resolveModelSettings(CONFIG, 'judge'), { model: 'claude-sonnet-5-5', effort: 'high' });
});

test('json_schema: schema goes in output_config.format and text is returned untouched', async () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
  const client = stubClient();
  const res = await chatCompletion({ messages: MSGS, responseFormat: { type: 'json_schema', schema } }, { client, config: CONFIG });
  assert.deepEqual(client.calls[0].output_config.format, { type: 'json_schema', schema });
  assert.ok(!client.calls[0].system.includes('Respond with a single JSON object'));
  assert.equal(res.choices[0].message.content, '{"ok":true}');
  assert.equal(res._provider, 'anthropic');
});

test('json_object fallback: instruction in the prompt, no format, JSON extracted from prose', async () => {
  const client = stubClient(reply({ content: [{ type: 'text', text: 'Here you go:\n```json\n{"a":1}\n```' }] }));
  const res = await chatCompletion({ messages: MSGS, responseFormat: { type: 'json_object' } }, { client, config: CONFIG });
  assert.equal(client.calls[0].output_config.format, undefined);
  assert.match(client.calls[0].system, /single JSON object/);
  assert.equal(res.choices[0].message.content, '{"a":1}');
});

test('refusal maps to a typed provider error, and the usage is still logged', async () => {
  const client = stubClient(reply({ stop_reason: 'refusal', stop_details: { category: 'cyber', explanation: 'x' }, content: [] }));
  await assert.rejects(
    chatCompletion({ messages: MSGS }, { client, config: CONFIG }),
    (e) => e instanceof AnthropicApiError && e.code === 'refusal' && e.details.category === 'cyber',
  );
  assert.equal(lastUsageRow().finishReason, 'error');
});

test('max_tokens stop maps to finish_reason length', async () => {
  const client = stubClient(reply({ stop_reason: 'max_tokens' }));
  const res = await chatCompletion({ messages: MSGS }, { client, config: CONFIG });
  assert.equal(res.choices[0].finish_reason, 'length');
});

test('usage row: provider anthropic, cache tokens, computed cost', async () => {
  await chatCompletion({ messages: MSGS }, { client: stubClient(), config: CONFIG, candidateId: 'c-1' });
  const row = lastUsageRow();
  assert.equal(row.provider, 'anthropic');
  assert.equal(row.costBasis, 'computed');
  assert.equal(row.model, 'claude-opus-5-5');
  assert.equal(row.usage.cache_read_input_tokens, 4000);
  assert.equal(row.usage.cache_creation_input_tokens, 500);
  assert.equal(row.usage.completion_tokens, 200);
  assert.equal(row.candidateId, 'c-1');
  // 1000*5 + 200*25 + 4000*0.5 + 500*6.25 = 5000+5000+2000+3125 = 15125 per 1M
  assert.ok(Math.abs(row.costUsdComputed - 0.015125) < 1e-9);
  assert.equal('costUsdReported' in row, false);
});

test('unpriced model logs null cost, never 0', async () => {
  await chatCompletion({ messages: MSGS }, { client: stubClient(reply({ model: 'claude-unpriced-9' })), config: CONFIG });
  assert.equal(lastUsageRow().costUsdComputed, null);
});

test('egress guard blocks a credential-shaped prompt before any call', async () => {
  const client = stubClient();
  const bad = [{ role: 'user', content: 'api_key = "AKIAIOSFODNN7EXAMPLE0123456789abcdefXYZ"' }];
  await assert.rejects(chatCompletion({ messages: bad }, { client, config: CONFIG }), EgressBlockedError);
  assert.equal(client.calls.length, 0);
});

test('a trailing assistant message (prefill) is refused', () => {
  assert.throws(() => buildRequest({ messages: [...MSGS, { role: 'assistant', content: '{' }] }, { model: 'm', effort: 'low', maxTokens: 10 }), /prefill/);
});

test('no key and no client: typed error, no network', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await assert.rejects(chatCompletion({ messages: MSGS }, { config: CONFIG }), (e) => e.code === 'no-key');
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('the API key never appears in the usage log, the request, the result or errors', async () => {
  const SENTINEL = 'sk-ant-test-SENTINEL-0000000000000000';
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = SENTINEL;
  try {
    const client = stubClient();
    const res = await chatCompletion({ messages: MSGS }, { client, config: CONFIG });
    assert.ok(!JSON.stringify(client.calls).includes(SENTINEL));
    assert.ok(!JSON.stringify(res).includes(SENTINEL));
    const refusing = stubClient(reply({ stop_reason: 'refusal', content: [] }));
    const err = await chatCompletion({ messages: MSGS }, { client: refusing, config: CONFIG }).catch((e) => e);
    assert.ok(!String(err.stack).includes(SENTINEL));
    assert.ok(existsSync(LLM_USAGE_LOG_PATH));
    assert.ok(!readFileSync(LLM_USAGE_LOG_PATH, 'utf8').includes(SENTINEL));
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('server-side fallbacks are sent only for models in FALLBACK_MODELS', async () => {
  assert.equal(FALLBACK_MODELS.length, 5);
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
    const client = stubClient();
    await chatCompletion({ messages: MSGS }, { client, config: { authoring: { byHarness: { api: { model, effort: 'low' } } } } });
    assert.deepEqual(client.calls[0].betas, [FALLBACK_BETA]);
    assert.equal(client.calls[0].fallbacks, 'default');
  }
  const client = stubClient();
  await chatCompletion({ messages: MSGS }, { client, config: { authoring: { byHarness: { api: { model: 'claude-haiku-5-5', effort: 'low' } } } } });
  assert.ok(!('betas' in client.calls[0]));
  assert.ok(!('fallbacks' in client.calls[0]));
});
