/**
 * web-local-runner.test.mjs — the Settings page while model jobs run in the program on this Mac: every
 * state of the box and its status line, what it writes, and how plan calls read in the usage card.
 * The components are bundled with the frontend's own esbuild and rendered to static markup.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { APP_ROOT } from '../lib/paths.mjs';
import { SETTABLE_SETTINGS, describeSettings } from '../lib/config.mjs';
import { describeRunner, publicRegistry } from '../lib/providers/registry.mjs';
import { messageFor } from '../lib/providers/local-cli.mjs';
import { summarizeUsage } from '../lib/usage.mjs';
import { registerProviderRoutes } from '../web/routes/providers.mjs';
import { exploreView } from '../web/app/src/exploreTerms.js';
import * as harness from '../web/app/src/harness.js';
import * as jobs from '../web/app/src/providerJobs.js';
import { planOnly, planSentence, spendView } from '../web/app/src/usageView.js';

const APP = join(APP_ROOT, 'web/app');
const noFrontend = existsSync(join(APP, 'node_modules')) ? false : 'frontend node_modules absent';

const registryOf = (localRunner, extra = {}, env = {}) => publicRegistry({ localRunner, ...extra }, env);
const on = (name = 'claude', models = {}) => ({ enabled: true, harness: name, models });
/** GET /api/local-runner with this helper answer. */
const payload = (s) => ({ enabled: true, harness: 'claude', status: s });
const status = (over = {}) => ({
  ok: true, version: '1', runsToday: 3, maxRunsPerDay: 200,
  harnesses: { claude: { installed: true, version: '2.1.358', signedIn: true, plan: 'max' }, codex: { installed: true, version: '0.9', signedIn: true } },
  ...over,
});
const claude = jobs.selectedRunner(registryOf(on()));
const codex = jobs.selectedRunner(registryOf(on('codex')));

let ui = null;
before(async () => {
  if (noFrontend) return;
  const require = createRequire(join(APP, 'package.json'));
  const out = await require('esbuild').build({
    stdin: {
      contents: `
        export { ExploreCard, JobModelsCard, LocalRunnerView, UsageCard } from './views/Settings.jsx';
        export { setProviders } from './harness.js';
        export { createElement } from 'react';
        export { renderToStaticMarkup } from 'react-dom/server';`,
      resolveDir: join(APP, 'src'),
    },
    bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', logLevel: 'silent',
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  ui = mod.exports;
});

/** Markup as a reader sees it: tags dropped, entities for quotes undone. */
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');
const boxProps = (registry, over = {}) => ({ local: registry.local, status: payload(status()), error: null, checking: false, set() {}, onCheck() {}, saver: null, ...over });
const box = (registry, over) => ui.renderToStaticMarkup(ui.createElement(ui.LocalRunnerView, boxProps(registry, over)));
const card = (registry, specs = {}) => {
  ui.setProviders(registry);
  try { return ui.renderToStaticMarkup(ui.createElement(ui.JobModelsCard, { settings: { settings: specs }, reload() {} })); } finally { ui.setProviders(null); }
};
/** Every element in a tree of plain React elements. */
function* elements(node) {
  if (Array.isArray(node)) { for (const n of node) yield* elements(n); return; }
  if (!node?.props) return;
  yield node;
  yield* elements(node.props.children);
}

test('the status line: ready, and what to do for every problem', () => {
  assert.deepEqual(jobs.localStatusView(payload(status()), claude), { state: 'ready', text: 'Ready. Version 2.1.358, signed in, 3 of 200 runs used today.' });
  assert.equal(jobs.localStatusView(null, claude).state, 'checking');
  const problem = (s, runner = claude, err = null) => {
    const v = jobs.localStatusView(s && payload(s), runner, err);
    assert.equal(v.state, 'problem');
    return v.text;
  };
  assert.match(problem({ ok: false, code: 'helper-down', message: messageFor('helper-down') }), /isn't running.*metaskills\.sh up/);
  assert.match(problem({ ok: false }), /metaskills\.sh up/);
  const with_ = (h, over) => status({ harnesses: { ...status().harnesses, [h]: { ...status().harnesses[h], ...over } } });
  assert.match(problem(with_('claude', { installed: false })), /^Claude Code isn't installed.*helper\/install\.sh/);
  assert.match(problem(with_('claude', { signedIn: false })), /signed out\. Run `claude`/);
  assert.match(problem(with_('codex', { signedIn: false }), codex), /^Codex is signed out\. Run `codex login`/);
  assert.equal(jobs.localStatusView(payload(with_('codex', { installed: false })), claude).state, 'ready', 'the other program does not matter');
  assert.match(problem(status({ runsToday: 200 })), /daily limit of 200 runs/);
  assert.match(problem(null, claude, new Error('HTTP 500')), /could not check.*HTTP 500/);
  assert.match(problem(status(), null), /Choose which program/);
  assert.equal(jobs.localStatusView(payload(with_('claude', { signedIn: null })), claude).text, 'Ready. Version 2.1.358, sign-in not confirmed, 3 of 200 runs used today.');
});

test('the status line reads what GET /api/local-runner really sends', async () => {
  const saved = process.env.METASKILLS_HELPER_TOKEN;
  delete process.env.METASKILLS_HELPER_TOKEN; // no token: the route answers helper-down without connecting
  try {
    let body = null;
    const routes = {};
    registerProviderRoutes({ get: (path, fn) => { routes[path] = fn; } });
    await routes['/api/local-runner']({}, { writeHead() {}, setHeader() {}, end: (b) => { body = JSON.parse(b); } });
    assert.deepEqual(jobs.localStatusView(body, claude), { state: 'problem', text: messageFor('helper-down') });
  } finally { if (saved !== undefined) process.env.METASKILLS_HELPER_TOKEN = saved; }
});

test('a job write while checked touches only localRunner keys, all of them settable', () => {
  for (const runner of [claude, codex]) {
    for (const job of Object.keys(runner.jobs)) {
      const keys = Object.keys(jobs.jobPatch(job, { provider: runner.id, model: 'x', effort: 'low' }, runner));
      assert.deepEqual(keys, [`localRunner.models.${runner.harness}.${job}.model`, `localRunner.models.${runner.harness}.${job}.effort`]);
      for (const k of keys) assert.ok(SETTABLE_SETTINGS[k], k);
    }
  }
  assert.deepEqual(jobs.jobPatch('author', { provider: 'gemini', model: 'g' }), { 'models.author.provider': 'gemini', 'models.author.model': 'g' });
  assert.deepEqual(jobs.jobPatch('author', { effort: 'low' }), { 'models.author.effort': 'low' });
});

test('the missing-key text is hidden while checked and back when unchecked', () => {
  assert.equal(jobs.missingKeysText({}, registryOf(on())), null);
  assert.match(jobs.missingKeysText({}, registryOf({ ...on(), enabled: false })), /ANTHROPIC_API_KEY is not set/);
});

test('the programs are named and drawn, not shown as unknown', () => {
  harness.setProviders(registryOf(on()));
  try {
    for (const id of ['claude-cli', 'codex-cli']) {
      const m = harness.harnessMeta(id, 'some-model');
      assert.equal(m.label, describeRunner(id).label);
      assert.equal(m.unknown, false);
      assert.equal(m.legacy, false);
      assert.ok(existsSync(join(APP, 'public', m.logo)));
      assert.doesNotMatch(m.how, /API/);
    }
  } finally { harness.setProviders(null); }
});

test('a skipped exploration says it needs an API key', () => {
  assert.match(exploreView({ repoAccess: { exploration: { repoContext: false, reason: 'local_executable' } } }).text, /needs an API key/);
});

test('the plan sentence', () => {
  const by = (...ids) => ids.map((provider) => ({ provider, planCalls: 1 }));
  assert.equal(planSentence({ planCalls: 12, planListUsd: 1.84, planUnlistedCalls: 0, byProvider: by('claude-cli') }),
    '12 calls on your Claude plan. At API prices about $1.84; not billed.');
  assert.equal(planSentence({ planCalls: 12, planListUsd: 1.84, planUnlistedCalls: 2, byProvider: by('codex-cli', 'claude-cli') }),
    '12 calls on your ChatGPT and Claude plans. At API prices about $1.84; not billed. 2 of them had no list price and are not in that figure.');
  assert.equal(planSentence({ planCalls: 1, planListUsd: null, planUnlistedCalls: 1, byProvider: by('codex-cli') }),
    '1 call on your ChatGPT plan. Not billed. It had no list price, so the API cost is not known.');
  assert.match(planSentence({ planCalls: 1, planListUsd: 0.004, planUnlistedCalls: 0 }), /less than \$0\.01/);
  assert.equal(planSentence({ planCalls: 0 }), null);
  assert.equal(planSentence(null), null);
  assert.equal(planOnly({ calls: 2, planCalls: 1 }), false);
  assert.equal(planOnly({ calls: 0, planCalls: 0 }), false);
});

test('the box: unchecked shows no program; checked shows it with its status', { skip: noFrontend }, () => {
  const label = 'Use the program on this Mac instead of an API key';
  const off = box(registryOf({ ...on(), enabled: false }));
  assert.ok(text(off).includes(label));
  assert.doesNotMatch(off, /checked=""|<select|role="status"/);

  const ready = box(registryOf(on()));
  assert.match(ready, /type="checkbox"[^>]*checked=""/);
  assert.match(ready, /for="local-runner-on"/);
  assert.match(text(ready), /Claude Code Codex Check again Ready\. Version 2\.1\.358/);
  assert.doesNotMatch(ready, /codex-terms/);
  assert.match(text(box(registryOf(on('codex')))), /OpenAI's terms do not clearly cover this use/);

  const down = box(registryOf(on()), { status: payload({ ok: false, code: 'helper-down', message: messageFor('helper-down') }) });
  assert.match(down, /<code[^>]*>\.\/metaskills\.sh up<\/code>/);
  assert.match(down, /checked=""/, 'a program that is not ready does not uncheck the box');
  assert.match(box(registryOf(on()), { pinnedBy: 'METASKILLS_LOCAL_RUNNER' }), /disabled=""[\s\S]*METASKILLS_LOCAL_RUNNER is set/);
});

test('the box writes only localRunner keys', { skip: noFrontend }, () => {
  const patches = [];
  let checks = 0;
  const all = [...elements(ui.LocalRunnerView(boxProps(registryOf(on()), { set: (p) => patches.push(p), onCheck: () => { checks += 1; } })))];
  all.find((e) => e.type === 'input').props.onChange({ target: { checked: false } });
  all.find((e) => e.type === 'select').props.onChange({ target: { value: 'codex' } });
  all.find((e) => e.type === 'button').props.onClick();
  assert.deepEqual(patches, [{ 'localRunner.enabled': false }, { 'localRunner.harness': 'codex' }]);
  assert.equal(checks, 1);
  for (const p of patches) for (const k of Object.keys(p)) assert.ok(SETTABLE_SETTINGS[k], k);
});

test('the job table: the program with its own models while checked, the providers otherwise', { skip: noFrontend }, () => {
  const own = on('codex', { codex: { author: { model: 'gpt-6.2-sol', effort: 'max' } } });
  const checked = card(registryOf(own));
  assert.doesNotMatch(checked, /aria-label="author provider"|data-testid="missing-keys"|aria-label="agent model"|no key/);
  assert.match(checked, /aria-label="author model"[^>]*>.*?<option value="gpt-6\.2-sol" selected="">/);
  assert.match(checked, /aria-label="author effort"[^>]*>.*?<option value="max" selected="">/);
  assert.match(text(checked), /Needs an API key\. Skill tests are off while this box is checked\./);

  const unchecked = card(registryOf({ ...own, enabled: false }));
  assert.match(unchecked, /aria-label="author provider"/);
  assert.match(unchecked, /aria-label="agent model"/);
  assert.match(unchecked, /data-testid="missing-keys"/);
  assert.doesNotMatch(unchecked, /Skill tests are off/);
});

test('a period with only plan calls shows $0 spent and the plan sentence; a mixed one keeps its cost', { skip: noFrontend }, () => {
  const base = summarizeUsage({ period: 'all' });
  const row = { provider: 'claude-cli', calls: 12, planCalls: 12, planListUsd: 1.84, planUnlistedCalls: 0, usd: null, credits: null };
  const only = { ...base, calls: 12, estimatedCostUsd: null, measuredCostUsd: null, planCalls: 12, planListUsd: 1.84, planUnlistedCalls: 3, byProvider: [row], byModel: [], byDay: [] };
  const show = (usage) => text(ui.renderToStaticMarkup(ui.createElement(ui.UsageCard, { usage, period: 'all', provider: 'all', onPeriod() {}, onProvider() {} })));
  const html = show(only);
  assert.match(html, /Spent \$0 /);
  assert.match(html, /12 calls on your Claude plan\. At API prices about \$1\.84; not billed\. 3 of them had no list price/);
  const mixed = show({ ...only, calls: 13, estimatedCostUsd: 2.5, computedCostUsd: 2.5, computedCalls: 1, pricedCalls: 1 });
  assert.match(mixed, /Spent \$2\.50 1 priced call /);
  assert.doesNotMatch(mixed, /Spent \$0/);
  assert.match(mixed, /12 calls on your Claude plan/);
});

test('spend priced from rates is never shown as none', { skip: noFrontend }, () => {
  const computed = { ...summarizeUsage({ period: 'all' }), calls: 3, estimatedCostUsd: 4.2, computedCostUsd: 4.2, computedCalls: 3, pricedCalls: 3,
    measuredCostUsd: null, measuredCalls: 0, estimatedOnlyCostUsd: null, estimatedCalls: 0, planCalls: 0 };
  const html = text(ui.renderToStaticMarkup(ui.createElement(ui.UsageCard, { usage: computed, period: 'all', provider: 'all', onPeriod() {}, onProvider() {} })));
  assert.match(html, /Spent \$4\.20 3 priced calls/);
  assert.doesNotMatch(html, /none this period/);
  assert.deepEqual(spendView({ calls: 5, estimatedCostUsd: 3, pricedCalls: 5, estimatedCalls: 2 }), { usd: 3, note: '5 priced calls, 2 of them estimated' });
  assert.deepEqual(spendView({ calls: 0, estimatedCostUsd: null, planCalls: 0 }), { usd: null, note: 'none this period' });
  assert.deepEqual(spendView({ calls: 2, estimatedCostUsd: null, planCalls: 1 }), { usd: null, note: 'no call had a known dollar cost' });
});

test('the explore card says it is skipped only while the box is checked', { skip: noFrontend }, () => {
  const show = (registry) => {
    ui.setProviders(registry);
    try { return text(ui.renderToStaticMarkup(ui.createElement(ui.ExploreCard, { settings: describeSettings(), reload() {} }))); } finally { ui.setProviders(null); }
  };
  assert.match(show(registryOf(on())), /Skipped while the program on this Mac is used/);
  const off = show(registryOf({ ...on(), enabled: false }));
  assert.match(off, /Explore repos before drafting/);
  assert.doesNotMatch(off, /Skipped while/);
});

test('a finished check says so beside its result', { skip: noFrontend }, () => {
  assert.match(text(box(registryOf(on()), { justChecked: true })), /runs used today\. Checked just now\./);
  assert.doesNotMatch(box(registryOf(on()), { justChecked: true, checking: true }), /Checked just now/);
  assert.doesNotMatch(box(registryOf(on())), /Checked just now/);
});
