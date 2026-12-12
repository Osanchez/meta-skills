/**
 * web-provider-labels.test.mjs — the UI names what ran from the /api/providers payload, falls back
 * to the legacy labels for stored `claude-code` / `kiro-cli` runs, and the per-job Settings helpers
 * and cost-confirmation plumbing behave. Pure-function and source assertions; no JSX renderer here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT } from '../lib/paths.mjs';
import { publicRegistry, describeRunner } from '../lib/providers/registry.mjs';
import { SETTABLE_SETTINGS } from '../lib/config.mjs';

const APP = join(APP_ROOT, 'web/app');
const src = (rel) => readFileSync(join(APP, 'src', rel), 'utf8');
const load = (rel) => import(join(APP, 'src', rel));

test('labels come from the payload; legacy and unknown ids fall back to describeRunner-equivalent text', async () => {
  const h = await load('harness.js');
  h.setProviders(publicRegistry({}, {}));
  for (const [id, model] of [['anthropic', 'claude-opus-5-5'], ['api', null], ['gemini', 'gemini-4-neon'], ['openrouter', 'openai/gpt-x'],
    ['claude-code', null], ['kiro-cli', 'auto'], ['unknown-harness', null], [null, null], ['weird', null]]) {
    const ui = h.harnessMeta(id, model);
    const server = describeRunner(id, model);
    assert.equal(ui.label, server.label, `label for ${id}`);
    assert.equal(ui.legacy, server.legacy, `legacy flag for ${id}`);
    assert.equal(ui.unknown, server.unknown, `unknown flag for ${id}`);
  }
  assert.equal(h.harnessMeta('openrouter', 'openai/gpt-x').text, 'OpenRouter · openai/gpt-x');
  h.setProviders(null);
});

test('a group key reads as provider · model · loop version; legacy groups say so', async () => {
  const h = await load('harness.js');
  h.setProviders(publicRegistry({}, {}));
  assert.deepEqual(h.parseGroupKey('gemini|gemini-4-neon|v2'), { provider: 'gemini', model: 'gemini-4-neon', loopVersion: 'v2' });
  assert.deepEqual(h.parseGroupKey('claude-code'), { provider: 'claude-code', model: null, loopVersion: null });
  assert.equal(h.harnessMeta('gemini|gemini-4-neon|v2').text, 'Google Gemini · gemini-4-neon · v2');
  assert.equal(h.groupLabel({ label: 'Anthropic', provider: 'anthropic', model: 'claude-sonnet-5-5', loopVersion: 'v1', legacy: false }), 'Anthropic · claude-sonnet-5-5 · v1');
  assert.equal(h.groupLabel({ label: 'Claude Code (legacy)', provider: 'claude-code', legacy: true }), 'Claude Code (legacy)');
  assert.match(h.groupLabel({ label: 'Kiro', provider: 'kiro-cli', legacy: true }), /\(legacy\)$/);
  const r = { harness: 'anthropic', skill: { group: { key: 'anthropic|claude-sonnet-5-5|v1' } } };
  assert.equal(h.resultGroupKey(r), 'anthropic|claude-sonnet-5-5|v1');
  assert.equal(h.resultGroupKey({ harness: 'claude-code' }), 'claude-code');
  assert.equal(h.resultGroupKey({}), 'unknown-harness');
  h.setProviders(null);
});

test('per-job helpers: defaults, agent tool filter, OpenRouter model required, key banner names the key', async () => {
  const j = await load('providerJobs.js');
  const reg = publicRegistry({ providers: { openrouter: { models: [{ id: 'a/tools', label: 'A' }, { id: 'b/notools', label: 'B', tools: false }] } } }, { ANTHROPIC_API_KEY: 'x' });
  assert.deepEqual(j.effectiveJob('author', {}, reg), { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' });
  const specs = { 'models.agent.provider': { value: 'openrouter' }, 'models.agent.model': { value: 'a/tools' }, 'models.judge.provider': { value: 'gemini' } };
  const or = reg.providers.find((p) => p.id === 'openrouter');
  assert.deepEqual(j.modelOptions(or, 'agent').map((m) => m.id), ['a/tools'], 'tools:false is not offered to the agent');
  assert.deepEqual(j.modelOptions(or, 'judge').map((m) => m.id), ['a/tools', 'b/notools']);
  assert.match(j.modelProblem(or, 'agent', 'b/notools'), /cannot run the agent/);
  assert.equal(j.modelProblem(or, 'agent', 'a/tools'), null);
  assert.match(j.modelProblem(or, 'chat', ''), /required/);
  const text = j.missingKeysText(specs, reg);
  assert.match(text, /agent uses OpenRouter, but OPENROUTER_API_KEY is not set/);
  assert.match(text, /judge uses Google Gemini, but GEMINI_API_KEY is not set/);
  assert.match(text, /Settings → Credentials/);
  assert.ok(!/\.env/.test(text), 'the banner points at Settings, not .env');
  assert.equal(j.missingKeysText({}, reg), null, 'every default job uses Anthropic, whose key is set');
  assert.ok(j.SANDBOX_MEANING.basic && j.SANDBOX_MEANING.uid);
});

test('budget keys for the three providers are settable; the UI and route carry the pieces', () => {
  for (const id of ['anthropic', 'gemini', 'openrouter']) {
    const spec = SETTABLE_SETTINGS[`budgets.${id}.monthlyUsd`];
    assert.equal(spec?.type, 'number');
    assert.equal(spec.min, 0);
  }
  const settings = src('views/Settings.jsx');
  assert.match(settings, /api\.updateSettings\(\{ \[b\.key\]: num \}\)/, 'budget inputs write the payload key');
  assert.match(settings, /data-testid="combined-cap"/);
  assert.match(settings, /data-testid="sandbox-line"/);
  assert.match(settings, /s\.warning/, 'the credential warning text is shown');
  const route = readFileSync(join(APP_ROOT, 'web/routes/tier3.mjs'), 'utf8');
  assert.match(route, /--confirm-unpriced/, 'the route passes the unknown-cost confirmation to the runner');
  assert.match(route, /body\?\.confirmUnpriced === true/);
  assert.match(src('api.js'), /confirmUnpriced/);
  assert.match(src('components/Tier3Run.jsx'), /has no known price/, 'the dialog explains the unknown price');
});

test('mods no longer show install state; machine settings drop the CLI harness rows', () => {
  const mods = src('views/Mods.jsx');
  assert.ok(!/InstallBadge|InstallSummary|installed:/.test(mods));
  assert.ok(!/'harness', 'AI harnesses'/.test(src('components/MachineSettings.jsx')));
});
