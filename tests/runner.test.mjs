import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { APP_ROOT, CONFIG_DEFAULT_PATH, CONFIG_OVERRIDE_PATH } from '../lib/paths.mjs';
import { getConfig, resetConfigCache, patchConfigOverride, describeSettings, ConfigWriteError, SETTABLE_SETTINGS } from '../lib/config.mjs';
import { resolveRunner, chatForJob, RunnerBlockedError } from '../lib/providers/runner.mjs';
import {
  JOBS, LOCAL_JOBS, PROVIDERS, describeRunner, modelsFor, modelFlags, ratesFor, publicRegistry, resolveJob, adapterFor,
} from '../lib/providers/registry.mjs';

const on = (harness = 'claude', extra = {}) => ({ localRunner: { enabled: true, harness, models: { claude: {}, codex: {} } }, ...extra });

/** Run with METASKILLS_LOCAL_RUNNER set (or removed, when undefined) and no config override. */
function withEnv(t, value) {
  const saved = process.env.METASKILLS_LOCAL_RUNNER;
  if (value === undefined) delete process.env.METASKILLS_LOCAL_RUNNER; else process.env.METASKILLS_LOCAL_RUNNER = value;
  rmSync(CONFIG_OVERRIDE_PATH, { force: true });
  resetConfigCache();
  t.after(() => {
    process.env.METASKILLS_LOCAL_RUNNER = saved;
    rmSync(CONFIG_OVERRIDE_PATH, { force: true });
    resetConfigCache();
  });
}

test('off or missing: every job stays on its API provider', () => {
  for (const localRunner of [undefined, null, {}, { enabled: false }]) {
    for (const job of JOBS) assert.deepEqual(resolveRunner(job, { localRunner }), { kind: 'api', ...resolveJob(job, {}) });
  }
  assert.equal(resolveRunner('author').kind, 'api');
  assert.equal(resolveRunner('author', null).kind, 'api');
});

test('a setting that is neither true nor false blocks every job instead of using the API', async (t) => {
  for (const localRunner of [{ enabled: 'true' }, { enabled: 1 }, { enabled: 0 }, { enabled: null }, { enabled: '' }, true, false, 'on', []]) {
    for (const job of JOBS) assert.deepEqual([resolveRunner(job, { localRunner }).kind, resolveRunner(job, { localRunner }).reason], ['blocked', 'invalid_setting'], JSON.stringify(localRunner));
  }
  await assert.rejects(chatForJob('author', { localRunner: { enabled: 'yes' } }), (e) => e instanceof RunnerBlockedError && /METASKILLS_LOCAL_RUNNER.*must be 0, 1, true or false/.test(e.message));

  withEnv(t, undefined);
  const kindFor = (v) => { process.env.METASKILLS_LOCAL_RUNNER = v; return resolveRunner('author', getConfig({ fresh: true })).kind; };
  assert.deepEqual(['1', 'true', '0', 'false'].map(kindFor), ['local', 'local', 'api', 'api']);
  for (const v of ['yes', 'on', 'off', 'TRUE', ' ', '2', 'constructor']) assert.equal(kindFor(v), 'blocked', v);
  delete process.env.METASKILLS_LOCAL_RUNNER;
  writeFileSync(CONFIG_OVERRIDE_PATH, JSON.stringify({ localRunner: { enabled: 'true' } }));
  assert.equal(resolveRunner('author', getConfig({ fresh: true })).reason, 'invalid_setting', 'from the config file');
});

test('on: every single-reply job runs in the program; agent, an unknown job and an unknown harness are blocked', () => {
  assert.deepEqual([...LOCAL_JOBS].sort(), ['atlas', 'author', 'autofix', 'chat', 'judge', 'probes', 'summaries', 'tests']);
  for (const [harness, provider] of [['claude', 'claude-cli'], ['codex', 'codex-cli']]) {
    for (const job of LOCAL_JOBS) {
      const r = resolveRunner(job, on(harness));
      assert.equal(r.kind, 'local', job);
      assert.equal(r.provider, provider);
      assert.equal(r.harness, harness);
    }
    const a = resolveRunner('agent', on(harness));
    assert.equal(a.kind, 'blocked');
    assert.equal(a.reason, 'local_executable');
  }
  assert.equal(resolveRunner('nope', on()).reason, 'unknown_job');
  for (const h of ['kiro', 'constructor', 7]) assert.equal(resolveRunner('author', on(h)).reason, 'unknown_harness', String(h));
  assert.equal(resolveRunner('author', { localRunner: { enabled: true } }).harness, 'claude');
});

test('model and effort: own choice, then models.<job> (Claude on Anthropic only), then the program default', () => {
  const models = { author: { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'high' }, chat: { provider: 'gemini', model: 'gemini-4-neon', effort: 'low' } };
  const pick = (r) => [r.model, r.effort];
  assert.deepEqual(pick(resolveRunner('author', on('claude', { models }))), ['claude-sonnet-5-5', 'high']);
  assert.deepEqual(pick(resolveRunner('chat', on('claude', { models }))), [PROVIDERS.anthropic.jobDefaults.chat, 'low']);
  for (const j of ['author', 'autofix', 'chat', 'tests', 'probes', 'judge']) assert.equal(resolveRunner(j, on('codex', { models })).model, 'gpt-6.2-sol', j);
  for (const j of ['atlas', 'summaries']) assert.equal(resolveRunner(j, on('codex')).model, 'gpt-5.6-luna', j);
  assert.equal(resolveRunner('author', on('codex', { models })).effort, 'high');
  const own = { localRunner: { enabled: true, harness: 'codex', models: { claude: { author: { model: 'claude-x' } }, codex: { author: { model: 'gpt-7', effort: 'max' }, chat: { model: '', effort: 'turbo' } } } }, models };
  assert.deepEqual(pick(resolveRunner('author', own)), ['gpt-7', 'max']);
  assert.deepEqual(pick(resolveRunner('chat', own)), ['gpt-6.2-sol', 'low'], 'a blank model and an unknown effort mean "not chosen"');
});

test('ships off, and turning it on, choosing models and turning it off never changes models.*', (t) => {
  withEnv(t, undefined);
  assert.equal(JSON.parse(readFileSync(CONFIG_DEFAULT_PATH, 'utf8')).localRunner.enabled, false);
  const before = structuredClone(getConfig().models);
  const api = JOBS.map((j) => resolveRunner(j, getConfig()));
  patchConfigOverride({ 'localRunner.enabled': true, 'localRunner.harness': 'codex', 'localRunner.models.codex.author.model': 'gpt-7', 'localRunner.models.codex.author.effort': 'max' });
  assert.equal(resolveRunner('author', getConfig()).model, 'gpt-7');
  assert.deepEqual(getConfig().models, before);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(CONFIG_OVERRIDE_PATH, 'utf8'))), ['localRunner'], 'nothing else is written');
  patchConfigOverride({ 'localRunner.enabled': false });
  assert.deepEqual(getConfig().models, before);
  assert.deepEqual(JOBS.map((j) => resolveRunner(j, getConfig())), api, 'the API setup is back exactly');
});

test('METASKILLS_LOCAL_RUNNER overrides the file both ways and pins the box', (t) => {
  withEnv(t, undefined);
  assert.equal(describeSettings()['localRunner.enabled'].envPinned, false);
  patchConfigOverride({ 'localRunner.enabled': true });
  process.env.METASKILLS_LOCAL_RUNNER = '0';
  assert.equal(getConfig({ fresh: true }).localRunner.enabled, false);
  assert.equal(describeSettings()['localRunner.enabled'].envPinned, true);
  assert.throws(() => patchConfigOverride({ 'localRunner.enabled': true }), /METASKILLS_LOCAL_RUNNER/);
  rmSync(CONFIG_OVERRIDE_PATH, { force: true });
  process.env.METASKILLS_LOCAL_RUNNER = '1';
  assert.equal(getConfig({ fresh: true }).localRunner.enabled, true);
  process.env.METASKILLS_LOCAL_RUNNER = '';
  assert.equal(getConfig({ fresh: true }).localRunner.enabled, false, 'blank is not set');
});

test('the settable keys refuse a model for the wrong program, a flag, and the agent job', (t) => {
  withEnv(t, undefined);
  for (const [k, v] of [
    ['localRunner.models.claude.author.model', 'gpt-7'], ['localRunner.models.codex.author.model', 'claude-opus-5-5'],
    ['localRunner.models.claude.author.model', '--x'], ['localRunner.models.claude.author.model', 'claude-a b'],
    ['localRunner.models.claude.author.model', `claude-${'a'.repeat(58)}`], ['localRunner.models.claude.author.effort', 'turbo'],
    ['localRunner.models.claude.agent.model', 'claude-opus-5-5'], ['localRunner.harness', 'kiro'], ['localRunner.enabled', 'yes'],
    ['localRunner.url', 'http://example.test'],
  ]) assert.throws(() => patchConfigOverride({ [k]: v }), ConfigWriteError, `${k}=${v}`);
  assert.equal(existsSync(CONFIG_OVERRIDE_PATH), false);
  patchConfigOverride({ 'localRunner.models.claude.author.model': 'claude-opus-5-5' });
  patchConfigOverride({ 'localRunner.models.claude.author.model': '' });
  for (const h of ['claude', 'codex']) for (const j of LOCAL_JOBS) for (const f of ['model', 'effort']) assert.ok(SETTABLE_SETTINGS[`localRunner.models.${h}.${j}.${f}`]);
});

test('labels: plan billing, never legacy, never a provider, never priced', async () => {
  for (const [id, family] of [['claude-cli', 'anthropic'], ['codex-cli', 'openai']]) {
    const d = describeRunner(id);
    assert.equal(d.billing, 'plan'); assert.equal(d.family, family); assert.equal(d.legacy, false); assert.equal(d.unknown, false);
    assert.equal(Object.hasOwn(PROVIDERS, id), false);
    assert.ok(modelsFor(id).length);
    for (const m of modelsFor(id)) { assert.equal(m.tools, false); assert.equal(m.family, family); assert.equal(m.rates, undefined); }
    assert.equal(modelFlags(id, 'something-new').tools, false);
    await assert.rejects(adapterFor(id), /No adapter/);
  }
  assert.notEqual(describeRunner('claude-cli').short, describeRunner('claude-code').short);
  const rates = { authoring: { rates: { 'claude-opus-5-5': { inputPer1M: 4, outputPer1M: 20 } } } };
  assert.equal(ratesFor('claude-cli', 'claude-opus-5-5', rates), null);
});

test('publicRegistry().local describes both programs and what each job would use', () => {
  const off = publicRegistry({}, {});
  assert.equal(off.local.enabled, false);
  assert.equal(off.local.harness, 'claude');
  assert.deepEqual(off.providers.map((p) => p.id), ['anthropic', 'gemini', 'openrouter']);
  const { local } = publicRegistry(on('codex'), { METASKILLS_HELPER_TOKEN: 'helper-token-value' });
  assert.equal(local.enabled, true);
  assert.equal(local.harness, 'codex');
  assert.deepEqual(local.jobs, LOCAL_JOBS);
  assert.deepEqual(local.runners.map((r) => [r.id, r.harness, r.program, r.billing]), [['claude-cli', 'claude', 'Claude Code', 'plan'], ['codex-cli', 'codex', 'Codex', 'plan']]);
  assert.deepEqual(local.runners[1].jobs.atlas, { model: 'gpt-5.6-luna', effort: 'medium' });
  assert.equal(JSON.stringify(local).includes('helper-token-value'), false);
});

test('chatForJob: a blocked job throws its reason', async () => {
  await assert.rejects(chatForJob('agent', on()), (e) => e instanceof RunnerBlockedError && e.code === 'local_executable' && /need an API key/.test(e.message));
});

test('with the box checked no API adapter is even imported', () => {
  const load = (config) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    const seen = [];
    registerHooks({ load(url, ctx, next) { seen.push(url); return next(url, ctx); } });
    const { chatForJob } = await import('./lib/providers/runner.mjs');
    const chat = await chatForJob('author', ${JSON.stringify(config)});
    if (${JSON.stringify(config)}.localRunner) await chat({ messages: [{ role: 'user', content: 'hi' }] }, { config: ${JSON.stringify(config)} }).catch(() => {});
    console.log(JSON.stringify(seen.filter((u) => /providers\\/(anthropic|gemini|openrouter|local-cli)\\.mjs|@anthropic-ai/.test(u)).map((u) => u.split('/').pop())));
  `], { cwd: APP_ROOT, encoding: 'utf8' }));
  assert.deepEqual(load(on()), ['local-cli.mjs']);
  assert.deepEqual(load({}), ['anthropic.mjs'], 'and unchecked, the program is not');
});
