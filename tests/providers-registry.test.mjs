import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRouter } from '../web/router.mjs';
import { registerProviderRoutes } from '../web/routes/providers.mjs';
import { PROVIDERS, canonicalProviderId, describeRunner, modelsFor, defaultsForJob, ratesFor, modelFamily } from '../lib/providers/registry.mjs';
import { modelFamily as judgeFamily } from '../lib/judge.mjs';

test('legacy table', () => {
  assert.deepEqual(describeRunner('claude-code'), { label: 'Claude Code (legacy)', short: 'Claude Code', family: 'anthropic', billing: 'usd', legacy: true, unknown: false });
  const k = describeRunner('kiro-cli', 'gpt-5.6-luna');
  assert.equal(k.label, 'Kiro (legacy)'); assert.equal(k.billing, 'credits'); assert.equal(k.family, 'openai'); assert.equal(k.legacy, true);
  assert.equal(describeRunner('kiro-cli', 'auto').family, null);
  for (const v of ['unknown-harness', null, undefined]) {
    const d = describeRunner(v);
    assert.equal(d.label, 'Engine unknown'); assert.equal(d.family, null); assert.equal(d.billing, null); assert.equal(d.unknown, true);
  }
  const o = describeRunner('mystery');
  assert.equal(o.label, 'mystery'); assert.equal(o.unknown, true); assert.equal(o.legacy, false);
});

test('api is an alias of anthropic', () => {
  assert.equal(canonicalProviderId('api'), 'anthropic');
  for (const id of ['anthropic', 'gemini', 'openrouter', 'claude-code', 'zzz']) assert.equal(canonicalProviderId(id), id);
  assert.deepEqual(describeRunner('api'), describeRunner('anthropic'));
  assert.equal(describeRunner('api').family, 'anthropic');
  assert.equal(describeRunner('openrouter', 'google/gemini-4-neon').family, 'google');
});

test('never throws on garbage', () => {
  const junk = [{}, [], 42, Symbol('x'), () => 1, '__proto__', 'constructor', NaN, true];
  for (const j of junk) {
    assert.doesNotThrow(() => describeRunner(j, j));
    assert.doesNotThrow(() => canonicalProviderId(j));
    assert.doesNotThrow(() => modelsFor(j, j));
    assert.doesNotThrow(() => ratesFor(j, j, j));
  }
  assert.equal(describeRunner('constructor').unknown, true);
});

test('modelFamily is shared with judge', () => {
  assert.equal(judgeFamily, modelFamily);
  assert.equal(modelFamily('google/gemini-4-neon'), 'google');
});

test('rates lookup, config override', () => {
  assert.deepEqual(ratesFor('anthropic', 'claude-opus-5-5'), { input: 4, output: 20, cacheRead: 0.2 });
  assert.equal(ratesFor('api', 'claude-haiku-5-5').output, 0.5);
  assert.equal(ratesFor('gemini', 'gemini-3.5-flash-lite').cacheRead, 0.03);
  assert.equal(ratesFor('anthropic', 'nope'), null);
  assert.equal(ratesFor('openrouter', 'x/y'), null);
  assert.equal(ratesFor('anthropic', 'claude-opus-5-5', { providers: { anthropic: { rates: { 'claude-opus-5-5': { input: 1, output: 2 } } } } }).input, 1);
  const cfg = { providers: { openrouter: { models: [{ id: 'openai/gpt-x', tools: false, rates: { input: 1, output: 2 } }] } } };
  assert.equal(modelsFor('openrouter', cfg)[0].family, 'openai');
  assert.equal(modelsFor('openrouter', cfg)[0].tools, false);
  assert.deepEqual(ratesFor('openrouter', 'openai/gpt-x', cfg), { input: 1, output: 2 });
  assert.equal(modelsFor('openrouter').length, 0);
});

test('job defaults', () => {
  assert.deepEqual(defaultsForJob('author'), { provider: 'anthropic', model: 'claude-opus-5-5' });
  assert.equal(defaultsForJob('judge').model, 'claude-sonnet-5-5');
  assert.equal(defaultsForJob('atlas').model, 'claude-haiku-5-5');
  assert.equal(defaultsForJob('agent').model, 'claude-sonnet-5-5');
  assert.equal(PROVIDERS.gemini.jobDefaults.agent, 'gemini-4-hydrogen');
  assert.equal(PROVIDERS.gemini.jobDefaults.summaries, 'gemini-3.5-flash-lite');
  assert.deepEqual(PROVIDERS.openrouter.jobDefaults, {});
});

test('GET /api/providers returns no secret values', async (t) => {
  const saved = { a: process.env.ANTHROPIC_API_KEY, g: process.env.GEMINI_API_KEY, o: process.env.OPENROUTER_API_KEY };
  process.env.ANTHROPIC_API_KEY = 'sk-ant-SECRETVALUE123';
  process.env.GEMINI_API_KEY = 'AIzaSECRETVALUE456';
  delete process.env.OPENROUTER_API_KEY;
  t.after(() => {
    for (const [k, v] of [['ANTHROPIC_API_KEY', saved.a], ['GEMINI_API_KEY', saved.g], ['OPENROUTER_API_KEY', saved.o]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const router = createRouter();
  registerProviderRoutes(router);
  const server = createServer(async (req, res) => { if (!(await router.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/providers`);
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.ok(!text.includes('SECRETVALUE'));
  const body = JSON.parse(text);
  const by = Object.fromEntries(body.providers.map((p) => [p.id, p]));
  assert.equal(by.anthropic.keySet, true);
  assert.equal(by.gemini.keySet, true);
  assert.equal(by.openrouter.keySet, false);
  assert.equal(by.anthropic.models.length, 3);
  assert.equal(by.anthropic.jobDefaults.author, 'claude-opus-5-5');
  assert.equal(body.defaultProvider, 'anthropic');
});

import { resolveJob, modelFlags, adapterFor, EFFORT_LEVELS } from '../lib/providers/registry.mjs';

test('resolveJob: registry defaults with no config', () => {
  assert.deepEqual(resolveJob('author', {}), { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' });
  assert.equal(resolveJob('summaries', {}).model, 'claude-haiku-5-5');
  assert.equal(resolveJob('agent', {}).model, 'claude-sonnet-5-5');
  assert.deepEqual(resolveJob('author'), resolveJob('author', null));
});

test('resolveJob: explicit models.<job> beats legacy keys, per field', () => {
  const cfg = {
    models: { author: { provider: 'gemini', model: 'gemini-4-neon', effort: 'high' } },
    authoring: { provider: 'api', byHarness: { api: { model: 'claude-sonnet-5-5', effort: 'low' } }, models: { author: 'claude-haiku-5-5' } },
  };
  assert.deepEqual(resolveJob('author', cfg), { provider: 'gemini', model: 'gemini-4-neon', effort: 'high' });
  // provider only: legacy anthropic model is NOT carried to gemini; gemini's job default is used
  const r = resolveJob('author', { models: { author: { provider: 'gemini' } }, authoring: { models: { author: 'claude-haiku-5-5' } } });
  assert.deepEqual(r, { provider: 'gemini', model: 'gemini-4-carbon', effort: 'medium' });
  // openrouter has no default model
  assert.equal(resolveJob('author', { models: { author: { provider: 'openrouter' } } }).model, null);
  assert.equal(resolveJob('author', { models: { author: { provider: 'openrouter', model: 'openai/gpt-x' } } }).model, 'openai/gpt-x');
});

test('resolveJob: legacy keys, including the api alias', () => {
  assert.deepEqual(resolveJob('chat', { authoring: { provider: 'api', byHarness: { api: { model: 'claude-sonnet-5-5', effort: 'high' } } } }),
    { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'high' });
  assert.equal(resolveJob('tests', { authoring: { models: { tests: { model: 'claude-opus-5-5', effort: 'max' } }, byHarness: { api: { model: 'x' } } } }).effort, 'max');
  assert.equal(resolveJob('tests', { authoring: { models: { tests: 'claude-opus-5-5' }, byHarness: { api: { model: 'x' } } } }).model, 'claude-opus-5-5');
  assert.equal(resolveJob('author', { authoring: { provider: 'gemini' } }).provider, 'gemini');
  assert.equal(resolveJob('author', { authoring: { provider: 'gemini' } }).model, 'gemini-4-carbon');
  // a retired CLI harness is ignored, not an error
  assert.equal(resolveJob('author', { authoring: { provider: 'claude-code', byHarness: { 'claude-code': { model: 'opus' } } } }).provider, 'anthropic');
  // agent: evaluation.agentModel, and byHarness.api.model (the author model) is not used for it
  assert.equal(resolveJob('agent', { evaluation: { agentModel: 'claude-haiku-5-5' }, authoring: { byHarness: { api: { model: 'claude-opus-5-5' } } } }).model, 'claude-haiku-5-5');
  assert.equal(resolveJob('agent', { evaluation: { agentModel: '' }, authoring: { byHarness: { api: { model: 'claude-opus-5-5' } } } }).model, 'claude-sonnet-5-5');
  // judge
  assert.deepEqual(resolveJob('judge', { evaluation: { judge: { provider: 'api', model: 'claude-opus-5-5' } } }), { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' });
  assert.deepEqual(resolveJob('judge', { evaluation: { judge: { provider: 'gemini', model: 'gemini-4-neon' } } }), { provider: 'gemini', model: 'gemini-4-neon', effort: 'medium' });
  assert.equal(resolveJob('judge', { evaluation: { judge: { provider: 'kiro-cli', model: 'gpt-5.6-luna' } } }).model, 'claude-sonnet-5-5');
  // an unknown effort never leaks out
  assert.equal(resolveJob('author', { models: { author: { effort: 'turbo' } } }).effort, 'medium');
  assert.ok(EFFORT_LEVELS.includes(resolveJob('author', {}).effort));
});

test('defaultsForJob reads models.<job>; legacy jobDefaults stays a read-only fallback', () => {
  assert.deepEqual(defaultsForJob('author', { models: { author: { provider: 'gemini', model: 'gemini-4-neon' } } }), { provider: 'gemini', model: 'gemini-4-neon' });
  assert.equal(defaultsForJob('author', { providers: { anthropic: { jobDefaults: { author: 'claude-sonnet-5-5' } } } }).model, 'claude-sonnet-5-5');
  assert.equal(defaultsForJob('author', { models: { author: { model: 'claude-haiku-5-5' } }, providers: { anthropic: { jobDefaults: { author: 'z' } } } }).model, 'claude-haiku-5-5');
});

test('ratesFor falls back to the legacy authoring.rates', () => {
  const cfg = { authoring: { rates: { 'claude-opus-5-5': { inputPer1M: 9, outputPer1M: 19, cacheReadPer1M: 0.9 }, 'my-model': { inputPer1M: 1, outputPer1M: 2 } } } };
  assert.deepEqual(ratesFor('anthropic', 'claude-opus-5-5', cfg), { input: 9, output: 19, cacheRead: 0.9 });
  assert.deepEqual(ratesFor('api', 'my-model', cfg), { input: 1, output: 2 });
  // providers.<id>.rates still wins
  assert.equal(ratesFor('anthropic', 'claude-opus-5-5', { ...cfg, providers: { anthropic: { rates: { 'claude-opus-5-5': { input: 1, output: 2 } } } } }).input, 1);
  assert.equal(ratesFor('anthropic', 'nope', cfg), null);
  assert.equal(ratesFor('anthropic', '__proto__', cfg), null);
});

test('per-model flags: tools defaults true; structuredOutputs defaults by provider', () => {
  assert.deepEqual(modelFlags('anthropic', 'claude-opus-5-5'), { tools: true, structuredOutputs: true });
  assert.deepEqual(modelFlags('gemini', 'gemini-4-neon'), { tools: true, structuredOutputs: true });
  assert.deepEqual(modelFlags('openrouter', 'a/b'), { tools: true, structuredOutputs: false });
  const cfg = { providers: { openrouter: { models: [{ id: 'a/b', tools: false, structuredOutputs: true }, { id: 'c/d' }] } } };
  assert.deepEqual(modelFlags('openrouter', 'a/b', cfg), { tools: false, structuredOutputs: true });
  assert.deepEqual(modelFlags('openrouter', 'c/d', cfg), { tools: true, structuredOutputs: false });
  assert.equal(modelsFor('openrouter', cfg)[0].tools, false);
});

test('adapterFor lazily imports the adapter, aliases api, rejects unknown ids', async () => {
  for (const id of ['anthropic', 'api', 'gemini', 'openrouter']) {
    const mod = await adapterFor(id);
    assert.equal(typeof mod, 'object', id);
  }
  await assert.rejects(() => adapterFor('claude-code'), /No adapter/);
  await assert.rejects(() => adapterFor('../config'), /No adapter/);
});
