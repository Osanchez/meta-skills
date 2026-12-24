import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_OVERRIDE_PATH, AUDIT_LOG_PATH } from '../lib/paths.mjs';
import {
  describeSettings, patchConfigOverride, ConfigWriteError, getConfig, resetConfigCache,
} from '../lib/config.mjs';
import { summarizeUsage } from '../lib/usage.mjs';

/** The state dir is sandboxed per test file (tests/setup-isolated-state.mjs), so this is about
 *  giving each test a clean slate rather than protecting the developer's own config. */
function isolateConfig(t) {
  const backup = existsSync(CONFIG_OVERRIDE_PATH) ? readFileSync(CONFIG_OVERRIDE_PATH, 'utf8') : null;
  t.after(() => {
    if (backup === null) rmSync(CONFIG_OVERRIDE_PATH, { force: true });
    else writeFileSync(CONFIG_OVERRIDE_PATH, backup);
    resetConfigCache();
  });
  rmSync(CONFIG_OVERRIDE_PATH, { force: true });
  resetConfigCache();
}

test('patchConfigOverride persists a change and the very next getConfig() sees it', (t) => {
  isolateConfig(t);
  const original = getConfig().authoring.monthlyTokenBudget;

  patchConfigOverride({ 'authoring.monthlyTokenBudget': 123456 });

  assert.notEqual(123456, original);
  assert.equal(getConfig().authoring.monthlyTokenBudget, 123456, 'no restart needed — the cache was reset');
  assert.equal(JSON.parse(readFileSync(CONFIG_OVERRIDE_PATH, 'utf8')).authoring.monthlyTokenBudget, 123456);
});

test('patchConfigOverride merges instead of clobbering other overrides', (t) => {
  isolateConfig(t);
  patchConfigOverride({ 'authoring.monthlyTokenBudget': 999 });
  patchConfigOverride({ 'authoring.provider': 'gemini' });

  const written = JSON.parse(readFileSync(CONFIG_OVERRIDE_PATH, 'utf8'));
  assert.equal(written.authoring.monthlyTokenBudget, 999, 'the earlier key survived the second write');
  assert.equal(written.authoring.provider, 'gemini');
});

test('only whitelisted keys are writable', (t) => {
  isolateConfig(t);
  for (const bad of ['authoring.token', 'web.bindHost', 'storage.backend', 'nonsense']) {
    assert.throws(() => patchConfigOverride({ [bad]: 'x' }), ConfigWriteError, `${bad} must be rejected`);
  }
  assert.equal(existsSync(CONFIG_OVERRIDE_PATH), false, 'a rejected patch writes nothing at all');
});

test('types and enum values are validated', (t) => {
  isolateConfig(t);
  assert.throws(() => patchConfigOverride({ 'authoring.monthlyTokenBudget': 'lots' }), ConfigWriteError);
  assert.throws(() => patchConfigOverride({ 'authoring.provider': 'sideways' }), ConfigWriteError);
  assert.throws(() => patchConfigOverride({ 'authoring.provider': 'http-gateway' }), ConfigWriteError, 'not a registry provider');
  for (const legacy of ['claude-code', 'kiro-cli', 'api']) {
    assert.throws(() => patchConfigOverride({ 'authoring.provider': legacy }), ConfigWriteError, `${legacy} is readable, not settable`);
    assert.throws(() => patchConfigOverride({ 'evaluation.judge.provider': legacy }), ConfigWriteError, `${legacy} is not a settable judge`);
  }
  assert.throws(() => patchConfigOverride({}), ConfigWriteError);
});

test('a multi-key patch is all-or-nothing', (t) => {
  isolateConfig(t);
  assert.throws(
    () => patchConfigOverride({ 'authoring.provider': 'gemini', 'authoring.token': 'leak' }),
    ConfigWriteError,
  );
  assert.equal(existsSync(CONFIG_OVERRIDE_PATH), false, 'the valid key must not be written either');
});


test('describeSettings reports every settable field with its help text', (t) => {
  isolateConfig(t);
  const described = describeSettings();
  // Hardcoded ON PURPOSE, not derived from SETTABLE_SETTINGS. Adding a key here makes it writable
  // over HTTP, which is a deliberate decision — a test that derived the list would rubber-stamp it.
  assert.deepEqual(
    Object.keys(described).sort(),
    [
      // Writable over HTTP deliberately: which provider, model and effort runs each job. A spend and
      // quality choice on a loopback UI; a provider with no key fails the job with a named message, a
      // model id is a plain token (no spaces), and nothing here can start a run by itself.
      ...['agent', 'atlas', 'author', 'autofix', 'chat', 'judge', 'probes', 'summaries', 'tests']
        .flatMap((j) => ['effort', 'model', 'provider'].map((f) => `models.${j}.${f}`)),
      // Writable over HTTP deliberately: whether jobs run in the program on this Mac, which one, and its
      // model and effort per job. It starts nothing by itself, a model id must match the program's own
      // pattern (never a flag or a path), and the helper checks every value again and caps runs per day.
      'localRunner.enabled', 'localRunner.harness',
      ...['claude', 'codex'].flatMap((h) => ['atlas', 'author', 'autofix', 'chat', 'judge', 'probes', 'summaries', 'tests']
        .flatMap((j) => ['effort', 'model'].map((f) => `localRunner.models.${h}.${j}.${f}`))),
      // Writable over HTTP deliberately: the Tier-3 sandbox mode (basic | uid), recorded on every run.
      'evaluation.sandbox',
      'authoring.byHarness.api.effort', 'authoring.byHarness.api.model',
      'authoring.byHarness.claude-code.effort', 'authoring.byHarness.claude-code.model',
      'authoring.byHarness.kiro-cli.effort', 'authoring.byHarness.kiro-cli.model',
      // Writable over HTTP deliberately: whether and how far the read-only explorer looks at repos before
      // drafting. Bounded server-side (maxTurns <= 40, maxUsd <= the monthly cap); it can only spend within
      // the existing caps, and the egress consent is the repo list, not these switches.
      'authoring.explore.enabled', 'authoring.explore.gitLog', 'authoring.explore.maxTurns', 'authoring.explore.maxUsd', 'authoring.explore.repos',
      'authoring.monthlyTokenBudget', 'authoring.provider',
      // Writable over HTTP deliberately: per-harness monthly budgets. They only set the bars the
      // usage card draws; nothing reads them to start or stop spending, so the worst case of abuse
      // is a misleading bar.
      'budgets.claude-code.monthlyUsd', 'budgets.kiro-cli.monthlyCredits',
      // The combined dollar cap across every provider (0 = no cap). Same reasoning: it only bounds spend.
      'budgets.totalMonthlyUsd',
      // Same reasoning, per registry provider: dollars per month for anthropic, gemini and openrouter.
      'budgets.anthropic.monthlyUsd', 'budgets.gemini.monthlyUsd', 'budgets.openrouter.monthlyUsd',
      // Writable over HTTP deliberately: the blob-guard strategy is meant to be switched from the
      // Settings page to compare strategies on the same corpus. Worst case of abuse is a wrong
      // cohesion verdict on a draft a human still reviews — no spend, nothing live.
      'clustering.preAuthor.blobStrategy',
      'clustering.preAuthor.requireDistinctDays',
      // Same reasoning, and the same worst case: the coverage floor changes how thin-evidence
      // pairs SCORE, so a bad value makes clustering noisier or emptier. It cannot spend money and
      // cannot promote anything — every draft still goes through a human. It is writable precisely
      // because 0.64 is a compromise between the value that scores best (0.80) and the value that
      // preserves review pairs, and that trade-off is meant to be re-run against real labels.
      'clustering.similarity.coverageFloor',
      // Writable over HTTP deliberately: whether Approve also opens the PR. A PR only ever proposes
      // a change for review on GitHub; approving still needs a person, so the worst case of abuse is
      // a PR opened for a skill someone already approved.
      'delivery.openPrOnApprove',
      // A commit/PR title prefix: text only, validated as a ticket-key shape.
      'delivery.ticketPrefix',
      // Writable over HTTP deliberately: the model the Tier-3 agent runs on. It is a spend and quality
      // choice for runs a person already confirms, and an explicit BENCH_MODEL in the environment wins.
      'evaluation.agentModel',
      // Writable over HTTP deliberately: which model judges open-ended output. Worst case of abuse is a
      // weaker or costlier judge on a run a person already confirmed; a same-family judge is refused
      // in code, and a new model starts UNCALIBRATED, so its verdicts are not evidence until checked.
      'evaluation.judge.model', 'evaluation.judge.provider',
      // Writable over HTTP deliberately: the scheduled-run cap. It is a spending decision, made by the
      // one person on this loopback UI; 0 keeps scheduled runs off, and every run it allows is still
      // logged, capped per month and shown in the queue as scheduled.
      'evaluation.schedule.monthlyInvocations',
      // Writable over HTTP deliberately: the time zone the hub DISPLAYS times in. Display only; stored
      // times stay UTC. The value must be a zone Intl knows, so it cannot carry anything else.
      'web.displayTimeZone',
    ].sort(),
  );
  for (const spec of Object.values(described)) {
    assert.ok(spec.label && spec.help, 'each setting is self-describing for the UI');
    assert.ok('envPinned' in spec);
  }
});

// ---- HTTP surface, against the real app ----

import { createApp } from '../web/server.mjs';
import { createSchedulerSupervisor } from '../lib/scheduler.mjs';

async function startApp(supervisor) {
  const { server } = createApp(getConfig(), { supervisor });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('GET /api/settings reports capture install state and the registry providers', async (t) => {
  isolateConfig(t);
  const { server, base } = await startApp(null);
  t.after(() => server.close());

  const data = await (await fetch(`${base}/api/settings`)).json();
  // Capture is a status, not a switch — installing the hooks is the opt-in.
  assert.equal(typeof data.capture.installed, 'boolean');
  assert.equal('authoring.enabled' in data.settings, false, 'the authoring switch is gone');
  assert.equal('scheduler.enabled' in data.settings, false, 'the scheduler switch is gone');
  assert.equal('delivery.prMode' in data.settings, false, 'delivery mode is gone');
  assert.deepEqual(data.provider.options, ['anthropic', 'gemini', 'openrouter'], 'only registry ids are settable');
  assert.equal(data.provider.current, 'anthropic');
  assert.deepEqual(data.harnesses.map((h) => h.id), ['anthropic', 'gemini', 'openrouter']);
  const api = data.harnesses.find((h) => h.id === 'anthropic');
  assert.equal(typeof api.available, 'boolean', 'availability is whether the key is set');
  assert.deepEqual(api.models.map((m) => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.equal('authoringToken' in data, false, 'no gateway token');
});

test('the scheduler tick loop always runs — there is no global switch to toggle', async (t) => {
  isolateConfig(t);
  const supervisor = createSchedulerSupervisor();
  t.after(() => supervisor.stop());

  assert.equal(supervisor.running, false, 'not started until sync()');
  assert.equal(supervisor.sync(), true);
  assert.equal(supervisor.running, true, 'the loop runs unconditionally; per-job schedules decide');

  // sync() is idempotent — calling it again must not stack a second interval.
  assert.equal(supervisor.sync(), true);
  assert.equal(supervisor.running, true);
});


test('PATCH rejects a non-whitelisted key with 400, not a 500', async (t) => {
  isolateConfig(t);
  const { server, base } = await startApp(null);
  t.after(() => server.close());

  for (const body of [{ 'authoring.token': 'leak' }, {}, { 'capture.enabled': 'yes' }]) {
    const res = await fetch(`${base}/api/settings`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `${JSON.stringify(body)} must be a 400`);
  }
});

test('provider.current is the canonical registry id even when a legacy value is stored', async (t) => {
  isolateConfig(t);
  const { server, base } = await startApp(null);
  t.after(() => server.close());
  for (const stored of ['api', 'claude-code', 'kiro-cli']) {
    writeFileSync(CONFIG_OVERRIDE_PATH, JSON.stringify({ authoring: { provider: stored } }));
    resetConfigCache();
    const data = await (await fetch(`${base}/api/settings`)).json();
    assert.ok(data.harnesses.some((h) => h.id === data.provider.current), `${stored} resolves to a listed harness, got ${data.provider.current}`);
    assert.ok(data.provider.options.includes(data.provider.current));
  }
});

test('GET /api/providers carries the legacy labels, and /api/usage the combined month-to-date', async (t) => {
  isolateConfig(t);
  const { server, base } = await startApp(null);
  t.after(() => server.close());
  const reg = await (await fetch(`${base}/api/providers`)).json();
  const by = Object.fromEntries(reg.legacy.map((l) => [l.id, l]));
  assert.equal(by['claude-code'].label, 'Claude Code (legacy)');
  assert.equal(by['kiro-cli'].label, 'Kiro (legacy)');
  assert.equal(by['kiro-cli'].billing, 'credits');
  assert.equal(by['unknown-harness'].unknown, true);
  assert.equal(reg.providers.some((p) => p.id === 'claude-code'), false, 'legacy ids are never selectable providers');
  const usage = await (await fetch(`${base}/api/usage`)).json();
  assert.equal(typeof usage.budgetTotalMonthlyUsd, 'number');
  for (const k of ['usd', 'credits', 'pricedTrials', 'unpricedTrials']) assert.equal(typeof usage.monthToDate[k], 'number', k);
});

test('a new Tier-3 run refuses legacy and unknown harness ids', async (t) => {
  isolateConfig(t);
  const { server, base } = await startApp(null);
  t.after(() => server.close());
  for (const harness of ['claude-code', 'kiro-cli', 'api', 'nope']) {
    const r = await fetch(`${base}/api/routing/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ harness }) });
    assert.equal(r.status, 400, harness);
  }
});

test('the health route reflects a settings change without a restart', async (t) => {
  isolateConfig(t);
  const { server, base } = await startApp(null);
  t.after(() => server.close());

  const before = await (await fetch(`${base}/api/health`)).json();
  assert.equal(before.authoring.provider, 'anthropic');
  assert.equal(before.sandbox, 'basic');

  patchConfigOverride({ 'evaluation.sandbox': 'uid' });

  const after = await (await fetch(`${base}/api/health`)).json();
  assert.equal(after.sandbox, 'uid', 'the route reads config per request, so a change shows up immediately');
});

test('the shipped rate table holds only Claude Code fallback rates, all well-formed', () => {
  const rates = getConfig().authoring.rates;
  assert.ok(Object.keys(rates).length > 0);
  for (const [model, r] of Object.entries(rates)) {
    assert.match(model, /^claude-/, `${model}: only Claude Code reports dollar costs`);
    assert.equal(typeof r.inputPer1M, 'number', `${model} input rate is numeric`);
    assert.equal(typeof r.outputPer1M, 'number', `${model} output rate is numeric`);
    assert.ok(r.inputPer1M >= 0 && r.outputPer1M >= 0, `${model} rates are non-negative`);
  }
  // Bare `claude-*` ids are what the Claude Code CLI reports (via modelUsage), priced at Anthropic
  // published rates. They are a FALLBACK — claude-code reports real measured cost per call.
  assert.deepEqual(rates['claude-opus-5'], { inputPer1M: 5, outputPer1M: 25 });
  assert.deepEqual(rates['claude-sonnet-5'], { inputPer1M: 2, outputPer1M: 10 });
  assert.deepEqual(rates['claude-fable-5'], { inputPer1M: 10, outputPer1M: 50 });
  assert.deepEqual(rates['claude-haiku-4-5'], { inputPer1M: 1, outputPer1M: 5 });
});

test('cost is computed from the shipped rates for a known token count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-rate-'));
  const path = join(dir, 'u.jsonl');
  // 1M in + 1M out on Sonnet 4.6 = $3 + $15, for a call that reported no cost of its own.
  writeFileSync(path, JSON.stringify({
    ts: '2026-08-19T10:00:00.000Z', provider: 'claude-code', model: 'claude-sonnet-4-6',
    usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
  }) + '\n');

  const u = summarizeUsage({ now: '2026-08-19T12:00:00.000Z', path, config: getConfig() });
  assert.equal(u.estimatedCostUsd, 18);
  rmSync(dir, { recursive: true, force: true });
});

test('PATCH /api/secrets sets the API key live; neither response nor audit record carries the value', async (t) => {
  isolateConfig(t);
  const prior = process.env.ANTHROPIC_API_KEY;
  t.after(() => { if (prior === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prior; });
  const { server, base } = await startApp(null);
  t.after(() => server.close());
  const fake = 'sk-ant-api03-TESTONLY0000';
  const patch = (body) => fetch(`${base}/api/secrets`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const res = await patch({ ANTHROPIC_API_KEY: fake });
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.equal(text.includes(fake), false, 'response carries no value');
  assert.equal(JSON.parse(text).secrets.ANTHROPIC_API_KEY.last4, '0000');
  assert.equal((await (await fetch(`${base}/api/health`)).json()).authoring.keySet.anthropic, true);
  assert.equal(existsSync(AUDIT_LOG_PATH) && readFileSync(AUDIT_LOG_PATH, 'utf8').includes(fake), false, 'audit record carries no value');
  assert.match(readFileSync(AUDIT_LOG_PATH, 'utf8'), /secrets-changed/);

  const bad = await patch({ ANTHROPIC_API_KEY: 'sk-ant-oat01-TESTONLY1111' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.text()).includes('TESTONLY1111'), false);

  await patch({ ANTHROPIC_API_KEY: null });
  assert.equal((await (await fetch(`${base}/api/health`)).json()).authoring.keySet.anthropic, false, 'health is not stale after a clear');
});

test('budgets.totalMonthlyUsd is settable: a number >= 0, 0 means no cap, and the next getConfig() sees it', (t) => {
  isolateConfig(t);
  patchConfigOverride({ 'budgets.totalMonthlyUsd': 25.5 });
  assert.equal(getConfig().budgets.totalMonthlyUsd, 25.5);
  patchConfigOverride({ 'budgets.totalMonthlyUsd': 0 });
  assert.equal(getConfig().budgets.totalMonthlyUsd, 0);
  assert.throws(() => patchConfigOverride({ 'budgets.totalMonthlyUsd': -1 }), ConfigWriteError);
  assert.throws(() => patchConfigOverride({ 'budgets.totalMonthlyUsd': 'lots' }), ConfigWriteError);
});

test('authoring.repoAccess is no longer a setting', (t) => {
  isolateConfig(t);
  assert.throws(() => patchConfigOverride({ 'authoring.repoAccess': false }), ConfigWriteError);
  assert.equal(Object.hasOwn(describeSettings(), 'authoring.repoAccess'), false);
});

test('authoring.explore switches are settable and take effect on the next getConfig()', (t) => {
  isolateConfig(t);
  patchConfigOverride({
    'authoring.explore.enabled': false, 'authoring.explore.repos': 'all',
    'authoring.explore.maxUsd': 0.75, 'authoring.explore.maxTurns': 20, 'authoring.explore.gitLog': false,
  });
  const e = getConfig().authoring.explore;
  assert.deepEqual([e.enabled, e.repos, e.maxUsd, e.maxTurns, e.gitLog], [false, 'all', 0.75, 20, false]);
  assert.equal(e.maxTokens, 350000, 'the keys the UI cannot write keep their defaults');
  assert.equal(describeSettings(getConfig())['authoring.explore.maxTurns'].value, 20);
});

test('authoring.explore validation refuses bad values and writes nothing', (t) => {
  isolateConfig(t);
  const bad = [
    ['authoring.explore.enabled', 'yes'], ['authoring.explore.gitLog', 1],
    ['authoring.explore.repos', 'everything'], ['authoring.explore.repos', ['a']],
    ['authoring.explore.maxTurns', 0], ['authoring.explore.maxTurns', 41], ['authoring.explore.maxTurns', 2.5], ['authoring.explore.maxTurns', '5'],
    ['authoring.explore.maxUsd', 0], ['authoring.explore.maxUsd', -1], ['authoring.explore.maxUsd', Infinity], ['authoring.explore.maxUsd', '1'],
  ];
  for (const [k, v] of bad) {
    assert.throws(() => patchConfigOverride({ 'authoring.explore.maxTurns': 5, [k]: v }), ConfigWriteError, `${k}=${String(v)}`);
  }
  assert.equal(existsSync(CONFIG_OVERRIDE_PATH), false, 'a rejected patch must not write any key of it');
  assert.throws(() => patchConfigOverride({ 'authoring.explore.maxTokens': 5000 }), ConfigWriteError, 'file-only keys stay off the allowlist');
  assert.throws(() => patchConfigOverride({ 'authoring.explore.denyGlobs': [] }), ConfigWriteError);
});

test('authoring.explore.maxUsd cannot exceed the combined monthly cap', (t) => {
  isolateConfig(t);
  patchConfigOverride({ 'budgets.totalMonthlyUsd': 5 });
  assert.throws(() => patchConfigOverride({ 'authoring.explore.maxUsd': 5.01 }), ConfigWriteError);
  patchConfigOverride({ 'authoring.explore.maxUsd': 5 });
  assert.equal(getConfig().authoring.explore.maxUsd, 5);
  patchConfigOverride({ 'budgets.totalMonthlyUsd': 0 });
  patchConfigOverride({ 'authoring.explore.maxUsd': 100 });
  assert.equal(getConfig().authoring.explore.maxUsd, 100, 'no cap, no ceiling');
});

test('the settings payload describes the explore keys for the page', () => {
  const d = describeSettings(getConfig({ fresh: true }));
  for (const k of ['enabled', 'repos', 'maxUsd', 'maxTurns', 'gitLog']) {
    assert.ok(d[`authoring.explore.${k}`]?.label && d[`authoring.explore.${k}`]?.help, k);
  }
  assert.deepEqual(d['authoring.explore.repos'].values, ['sessions', 'all']);
});
