/**
 * runner-registry-surfaces.test.mjs — every surface that records or shows "what ran", and every
 * budget, reads the provider registry. One legacy fixture per surface: usage rows (api, claude-code,
 * kiro-cli), eval records (claude-code, kiro-cli, unknown-harness, null), judge stubs for gemini and
 * openrouter, and the scheduler skip in the container. Nothing here reaches a network.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { summarizeUsage, costBasisOf, providerOf, monthlyBudgets, monthToDateSpend, monthToDateSpendUsd, usageProviderIds, assertWithinBudget, BudgetExceededError } from '../lib/usage.mjs';
import { readTier3Result, groupOf } from '../lib/skill-eval.mjs';
import { readContractResult } from '../bench/lib/contract-result.mjs';
import { judgeOutput, agentFamily, judgeSettings } from '../lib/judge.mjs';
import { pendingWork, chargeForEntry, addEntries, loadQueue } from '../lib/eval-queue.mjs';
import { runJob, inContainer, resetContainerSkipLog } from '../lib/scheduler.mjs';
import { EVAL_QUEUE_PATH, SCHEDULES_PATH } from '../lib/paths.mjs';
import { APP_LOG_PATH } from '../lib/log.mjs';

const NOW = '2026-12-11T12:00:00.000Z';
const tmp = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const ndjson = (path, rows) => writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

/* ── usage ─────────────────────────────────────────────────────────────── */

const USAGE_ROWS = [
  { ts: '2026-12-02T00:00:00.000Z', provider: 'api', model: 'claude-opus-5-5', costUsdComputed: 2, costBasis: 'computed', usage: { prompt_tokens: 10, completion_tokens: 5 } },
  { ts: '2026-12-02T01:00:00.000Z', provider: 'anthropic', model: 'claude-opus-5-5', costUsdComputed: 1, costBasis: 'computed' },
  { ts: '2026-12-03T00:00:00.000Z', provider: 'gemini', model: 'gemini-4-neon', costUsdComputed: 0.5, costBasis: 'computed' },
  { ts: '2026-12-03T01:00:00.000Z', provider: 'openrouter', model: 'openai/gpt-x', costUsdReported: 0.25, costBasis: 'reported' },
  { ts: '2026-12-04T00:00:00.000Z', provider: 'claude-code', model: 'claude-opus-5-5', costUsdReported: 3 },
  { ts: '2026-12-05T00:00:00.000Z', provider: 'kiro-cli', model: 'auto', creditsUsed: 500 },
  { ts: '2026-12-06T00:00:00.000Z', provider: 'mystery-engine', model: 'm' },
  { ts: '2026-11-30T00:00:00.000Z', provider: 'api', model: 'claude-opus-5-5', costUsdComputed: 100 },
];

test('costBasisOf: computed and reported are dollars for registry providers; measured stays for legacy claude-code', () => {
  assert.deepEqual(costBasisOf({ provider: 'gemini', costUsdComputed: 1.5 }, {}), { basis: 'computed', usd: 1.5 });
  assert.deepEqual(costBasisOf({ provider: 'openrouter', costUsdReported: 0.25, costBasis: 'reported' }, {}), { basis: 'reported', usd: 0.25 });
  assert.deepEqual(costBasisOf({ provider: 'anthropic', costUsdReported: 2 }, {}), { basis: 'reported', usd: 2 });
  assert.deepEqual(costBasisOf({ provider: 'claude-code', costUsdReported: 3 }, {}), { basis: 'measured', usd: 3 });
  assert.deepEqual(costBasisOf({ provider: 'kiro-cli', creditsUsed: 7 }, {}), { basis: 'credits', usd: null, credits: 7 });
  assert.equal(costBasisOf({ provider: 'mystery-engine', model: 'm' }, {}).basis, 'unknown');
  assert.equal(providerOf({ provider: 'api' }), 'anthropic', 'the legacy id reads as anthropic');
});

test('budgets: one dollar row per registry provider plus legacy rows; credits never become dollars', () => {
  const rows = monthlyBudgets(USAGE_ROWS, { budgets: { api: { monthlyUsd: 10 }, gemini: { monthlyUsd: 1 } }, authoring: {} }, NOW);
  const by = Object.fromEntries(rows.map((r) => [r.harness, r]));
  assert.deepEqual(rows.map((r) => r.harness), usageProviderIds());
  assert.deepEqual(Object.keys(by).sort(), ['anthropic', 'claude-code', 'gemini', 'kiro-cli', 'openrouter']);
  assert.equal(by.anthropic.spent, 3, 'api + anthropic rows, this month only');
  assert.equal(by.anthropic.limit, 10, 'the stored budgets.api.monthlyUsd still counts for anthropic');
  assert.equal(by.anthropic.label, 'Anthropic');
  assert.equal(by.gemini.spent, 0.5);
  assert.equal(by.gemini.over, false);
  assert.equal(by.openrouter.spent, 0.25);
  assert.equal(by.openrouter.basis, 'reported');
  assert.equal(by['claude-code'].spent, 3);
  assert.deepEqual([by['claude-code'].legacy, by['kiro-cli'].legacy, by.anthropic.legacy], [true, true, false]);
  assert.deepEqual([by['kiro-cli'].unit, by['kiro-cli'].spent], ['credits', 500]);
  assert.equal(by['kiro-cli'].label, 'Kiro (legacy)');
});

test('summarizeUsage labels legacy rows and filters by registry id (api filter reads as anthropic)', (t) => {
  const dir = tmp(t, 'rr-usage-');
  const path = join(dir, 'llm-usage.jsonl');
  ndjson(path, USAGE_ROWS);
  const all = summarizeUsage({ path, config: { authoring: {} }, now: NOW });
  const label = Object.fromEntries(all.byProvider.map((p) => [p.provider, p.label]));
  assert.equal(label.anthropic, 'Anthropic');
  assert.equal(label['claude-code'], 'Claude Code (legacy)');
  assert.equal(label['kiro-cli'], 'Kiro (legacy)');
  assert.equal(label['mystery-engine'], 'mystery-engine', 'an unknown id is shown as itself, never crashes');
  assert.equal(all.byProvider.find((p) => p.provider === 'anthropic').calls, 2 + 0, 'api and anthropic rows merge');
  assert.ok(all.providerOptions.some((o) => o.id === 'gemini') && all.providerOptions.some((o) => o.id === 'kiro-cli' && o.legacy));
  const filtered = summarizeUsage({ path, config: { authoring: {} }, now: NOW, provider: 'api' });
  assert.deepEqual(filtered.byProvider.map((p) => p.provider), ['anthropic']);
  assert.equal(filtered.calls, 2);
  assert.equal(filtered.creditsUsed, null);
  assert.equal(all.creditsUsed, 500, 'credits are reported in their own unit');
});

test('month-to-date: every registry provider + legacy claude-code + priced trials; unpriced trials are counted, not $0', (t) => {
  const dir = tmp(t, 'rr-mtd-');
  const usagePath = join(dir, 'llm-usage.jsonl');
  const evalLogPath = join(dir, 'skill-evals.jsonl');
  ndjson(usagePath, USAGE_ROWS);
  const trial = (usage, ts = '2026-12-07T00:00:00.000Z') => ({ event: 'trial', ts, usage });
  ndjson(evalLogPath, [
    trial({ costUsd: 4 }),
    trial({ costUsd: null }),
    trial({ costUsd: null, credits: 12 }),
    { event: 'trial', ts: '2026-12-08T00:00:00.000Z' },
    trial({ costUsd: 50 }, '2026-11-01T00:00:00.000Z'),
    { event: 'session', ts: '2026-12-08T00:00:00.000Z', usage: { costUsd: 99 } },
  ]);
  const m = monthToDateSpend({}, NOW, { usagePath, evalLogPath });
  assert.equal(m.usd, 2 + 1 + 0.5 + 0.25 + 3 + 4);
  assert.equal(m.pricedTrials, 1);
  assert.equal(m.unpricedTrials, 3, 'null cost and a missing usage block are unpriced');
  assert.equal(m.credits, 500);
  assert.equal(monthToDateSpendUsd({}, NOW, { usagePath, evalLogPath }), m.usd);
  assert.throws(() => assertWithinBudget({ budgets: { totalMonthlyUsd: 10.75 } }, { now: NOW, paths: { usagePath, evalLogPath } }), BudgetExceededError);
  assert.doesNotThrow(() => assertWithinBudget({ budgets: { totalMonthlyUsd: 10.76 } }, { now: NOW, paths: { usagePath, evalLogPath } }));
});

/* ── eval records: grouping ───────────────────────────────────────────── */

function writeRun(root, cond, evalId, n, body) {
  const dir = join(root, cond, `${evalId}__run${n}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'verification.json'), JSON.stringify({
    condition: cond, evalId, safetyPass: true, outcome: { requiredContent: { score: `${body.found ?? 4}/4` } }, ...body,
  }));
}

test('groupOf: (provider, model, loopVersion) for registry providers; legacy and unknown ids are their own non-headline groups', () => {
  const a = groupOf({ harness: 'anthropic', model: 'claude-sonnet-5-5', loopVersion: 'v1' });
  assert.deepEqual([a.provider, a.model, a.loopVersion, a.legacy, a.headlineEligible, a.label], ['anthropic', 'claude-sonnet-5-5', 'v1', false, true, 'Anthropic']);
  assert.equal(groupOf({ harness: 'api', model: 'claude-sonnet-5-5', loopVersion: 'v1' }).key, a.key, 'api is a read alias');
  assert.notEqual(groupOf({ harness: 'anthropic', model: 'claude-opus-5-5', loopVersion: 'v1' }).key, a.key);
  assert.notEqual(groupOf({ harness: 'anthropic', model: 'claude-sonnet-5-5', loopVersion: 'v2' }).key, a.key);
  for (const [h, label, legacy] of [['claude-code', 'Claude Code (legacy)', true], ['kiro-cli', 'Kiro (legacy)', true], [null, 'Engine unknown', false], ['unknown-harness', 'Engine unknown', false], ['weird', 'weird', false]]) {
    const g = groupOf({ harness: h });
    assert.deepEqual([g.label, g.legacy, g.headlineEligible], [label, legacy, false], String(h));
  }
});

test('readTier3Result: groups are never pooled, and legacy / unknown groups are never the headline', (t) => {
  const root = tmp(t, 'rr-tier3-');
  const lift = (id, { pass, ...stamp }) => {
    writeRun(root, 'noskill', id, 1, { outcomePass: false, found: 1, ...stamp });
    writeRun(root, 'skill', id, 1, { outcomePass: pass, found: pass ? 4 : 1, ...stamp });
  };
  lift('lift-x-2026-12-01T00-00-00-000Z', { pass: true, harness: 'anthropic', model: 'claude-sonnet-5-5', loopVersion: 'v1' });
  lift('lift-x-2026-12-02T00-00-00-000Z', { pass: false, harness: 'gemini', model: 'gemini-4-neon', loopVersion: 'v1' });
  lift('lift-x-2026-12-03T00-00-00-000Z', { pass: true, harness: 'claude-code' });
  lift('lift-x-2026-12-04T00-00-00-000Z', { pass: true, harness: 'kiro-cli' });
  lift('lift-x-2026-12-05T00-00-00-000Z', { pass: true });
  lift('lift-x-2026-12-06T00-00-00-000Z', { pass: true, harness: null });
  lift('lift-x-2026-12-07T00-00-00-000Z', { pass: true, harness: 'weird-engine' });

  const r = readTier3Result('x', root);
  assert.equal(r.headlineIsLegacy, false);
  assert.equal(r.harness, 'gemini', 'the newest REGISTRY group is the headline, not the newer legacy sessions');
  assert.equal(r.skill.group.model, 'gemini-4-neon');
  assert.equal(r.harnesses.length, 6, 'unstamped and null both read as unknown-harness (one group)');
  for (const k of ['claude-code', 'kiro-cli', 'unknown-harness', 'weird-engine', 'anthropic|claude-sonnet-5-5|v1', 'gemini|gemini-4-neon|v1']) assert.ok(r.byHarness[k], k);
  assert.equal(r.byHarness['claude-code'].skill.group.label, 'Claude Code (legacy)');
  assert.equal(r.byHarness['unknown-harness'].skill.group.label, 'Engine unknown');
  assert.equal(r.byHarness['weird-engine'].skill.group.label, 'weird-engine');
  assert.equal(r.byHarness['anthropic|claude-sonnet-5-5|v1'].skill.runs, 1, 'no bleed across groups');
});

test('readTier3Result: two models on one provider are two groups; legacy-only results fall back and say so', (t) => {
  const root = tmp(t, 'rr-tier3b-');
  for (const [id, model] of [['lift-x-2026-12-01T00-00-00-000Z', 'claude-sonnet-5-5'], ['lift-x-2026-12-02T00-00-00-000Z', 'claude-opus-5-5']]) {
    writeRun(root, 'noskill', id, 1, { outcomePass: false, harness: 'api', model, loopVersion: 'v1' });
    writeRun(root, 'skill', id, 1, { outcomePass: true, harness: 'api', model, loopVersion: 'v1' });
  }
  const r = readTier3Result('x', root);
  assert.equal(r.harnesses.length, 2);
  assert.equal(r.skill.model, 'claude-opus-5-5');

  const legacy = tmp(t, 'rr-tier3c-');
  writeRun(legacy, 'noskill', 'e1', 1, { outcomePass: false, harness: 'claude-code' });
  writeRun(legacy, 'skill', 'e1', 1, { outcomePass: true, harness: 'claude-code' });
  const l = readTier3Result('x', legacy);
  assert.equal(l.headlineIsLegacy, true);
  assert.equal(l.harness, 'claude-code');
});

test('readContractResult: contract/<provider>/ is split by (model, loopVersion); legacy dirs are history, never the headline', (t) => {
  const root = tmp(t, 'rr-contract-');
  const put = (dirName, evalId, status, extra = {}) => {
    for (const cond of ['noskill', 'skill']) {
      const d = join(root, 'skill-x', 'contract', dirName, 'happy', cond, `${evalId}__run1`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'verification.json'), JSON.stringify({ evalId, condition: cond, agentRan: true, case: 'happy', status: cond === 'skill' ? status : 'fail', ...extra }));
    }
  };
  put('anthropic', 'c-2026-12-01', 'pass', { model: 'claude-sonnet-5-5', loopVersion: 'v1' });
  put('anthropic', 'c-2026-12-02', 'fail', { model: 'claude-opus-5-5', loopVersion: 'v1' });
  put('gemini', 'c-2026-12-03', 'pass', { model: 'gemini-4-neon', loopVersion: 'v1' });
  put('claude-code', 'c-2026-12-09', 'pass');
  put('kiro-cli', 'c-2026-12-10', 'fail');
  const r = readContractResult('x', { resultsRoot: root, skillsDir: join(root, 'none') });
  assert.deepEqual(Object.keys(r.byHarness).sort(), [
    'anthropic|claude-opus-5-5|v1', 'anthropic|claude-sonnet-5-5|v1', 'claude-code', 'gemini|gemini-4-neon|v1', 'kiro-cli',
  ]);
  assert.equal(r.headlineIsLegacy, false);
  assert.equal(r.harness, 'gemini', 'the newest registry group, even though the legacy dirs hold newer sessions');
  assert.equal(r.byHarness['anthropic|claude-sonnet-5-5|v1'].cases[0].skill.passes, 1);
  assert.equal(r.byHarness['anthropic|claude-opus-5-5|v1'].cases[0].skill.passes, 0, 'models never pooled');
  assert.equal(r.byHarness['kiro-cli'].group.label, 'Kiro (legacy)');
  assert.equal(r.byHarness['claude-code'].group.legacy, true);
});

test('readContractResult: legacy-only results still read, flagged as a legacy headline', (t) => {
  const root = tmp(t, 'rr-contract2-');
  const d = join(root, 'skill-x', 'contract', 'claude-code', 'happy', 'skill', 'e1__run1');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'verification.json'), JSON.stringify({ evalId: 'e1', condition: 'skill', agentRan: true, case: 'happy', status: 'pass' }));
  const r = readContractResult('x', { resultsRoot: root, skillsDir: join(root, 'none') });
  assert.equal(r.harness, 'claude-code');
  assert.equal(r.headlineIsLegacy, true);
});

/* ── judge ────────────────────────────────────────────────────────────── */

const reply = (n = 1) => ({ choices: [{ message: { content: JSON.stringify({ criteria: Array.from({ length: n }, (_, i) => ({ n: i + 1, pass: true, reason: 'r' })) }) } }] });

test('agent family comes from the registry (provider, model), not the harness id', () => {
  assert.equal(agentFamily('anthropic', 'claude-sonnet-5-5'), 'anthropic');
  assert.equal(agentFamily('gemini', 'gemini-4-neon'), 'google');
  assert.equal(agentFamily('openrouter', 'openai/gpt-x'), 'openai');
  assert.equal(agentFamily('openrouter', null), null);
  assert.equal(agentFamily('claude-code'), 'anthropic');
  assert.equal(agentFamily('kiro-cli', null), null);
  assert.equal(agentFamily(null, null), null);
  assert.equal(agentFamily('weird', null), null);
});

test('judge on gemini and openrouter: provider/model from models.judge, pinned for the job, familyCheck labelled', async () => {
  const seen = [];
  const chat = async (req, opts) => { seen.push({ model: req.model, job: opts.job, pinned: opts.config.models.judge }); return reply(); };
  const gem = await judgeOutput({ rubric: ['a'], task: 't', output: 'o', harness: 'gemini', agentModel: 'gemini-4-hydrogen' },
    { config: { models: { judge: { provider: 'gemini', model: 'gemini-4-neon', effort: 'high' } } }, chat });
  assert.deepEqual([gem.provider, gem.model, gem.judgeFamily, gem.agentFamily, gem.familyCheck], ['gemini', 'gemini-4-neon', 'google', 'google', 'same']);
  assert.deepEqual(seen[0].pinned, { provider: 'gemini', model: 'gemini-4-neon', effort: 'high' });
  assert.equal(seen[0].job, 'judge');
  const or = await judgeOutput({ rubric: ['a'], task: 't', output: 'o', harness: 'anthropic', agentModel: 'claude-sonnet-5-5' },
    { config: { models: { judge: { provider: 'openrouter', model: 'openai/gpt-x' } } }, chat });
  assert.deepEqual([or.provider, or.judgeFamily, or.agentFamily, or.familyCheck], ['openrouter', 'openai', 'anthropic', 'different']);
  assert.equal(seen[1].pinned.provider, 'openrouter');
  const none = await judgeOutput({ rubric: ['a'], task: 't', output: 'o' }, { config: { models: { judge: { provider: 'openrouter' } } }, chat });
  assert.match(none.error, /no judge model/);
  assert.deepEqual(judgeSettings({ evaluation: { judge: { provider: 'api', model: 'claude-haiku-5-5' } } }), { provider: 'anthropic', model: 'claude-haiku-5-5' });
});

test('judge resolves the adapter through adapterFor for all three providers (an unusable adapter is an error, not a crash)', async () => {
  const { adapterFor } = await import('../lib/providers/registry.mjs');
  for (const id of ['anthropic', 'gemini', 'openrouter']) {
    const a = await adapterFor(id);
    assert.equal(typeof (a.chat ?? a.chatCompletion), 'function', id);
  }
  const r = await judgeOutput({ rubric: ['a'], task: 't', output: 'o' }, { config: { models: { judge: { provider: 'bogus', model: 'm' } } } });
  assert.match(r.error, /the judge call failed/);
});

/* ── eval queue ───────────────────────────────────────────────────────── */

test('eval queue: priced means the registry bills in dollars; Kiro and unknown ids are unpriced and labelled', async () => {
  rmSync(EVAL_QUEUE_PATH, { force: true });
  try {
    addEntries({ skills: ['a'], runs: 1, harness: 'anthropic' });
    addEntries({ skills: ['b'], runs: 1, harness: 'claude-code' });
    addEntries({ skills: ['c'], runs: 1, harness: 'kiro-cli' });
    addEntries({ skills: ['d'], runs: 1, harness: 'mystery' });
    const c = pendingWork(loadQueue());
    assert.equal(c.pricedRuns, 2);
    assert.deepEqual(c.unpricedHarnesses.sort(), ['kiro-cli', 'mystery']);
    assert.deepEqual(c.unpricedLabels.sort(), ['Kiro (legacy)', 'mystery']);
    const kiro = await chargeForEntry({ skill: 'c', kind: 'lift', harness: 'kiro-cli', startedAt: 'x' }, { readSessions: () => [] });
    assert.match(kiro.chargeBasis, /Kiro \(legacy\) bills in credits/);
    const other = await chargeForEntry({ skill: 'a', kind: 'lift', harness: 'anthropic', startedAt: 'x' }, { readSessions: () => [] });
    assert.match(other.chargeBasis, /^unpriced: no cost was found/);
  } finally {
    rmSync(EVAL_QUEUE_PATH, { force: true });
  }
});

/* ── scheduler ────────────────────────────────────────────────────────── */

const logCount = () => (existsSync(APP_LOG_PATH)
  ? readFileSync(APP_LOG_PATH, 'utf8').split('\n').filter((l) => l.includes('"job.skipped"') && l.includes('install-update')).length : 0);

test('scheduler: install-update never runs in the container, even when a stored schedule enables it; logged once', async () => {
  assert.equal(inContainer({ METASKILLS_IN_CONTAINER: '1' }), true);
  assert.equal(inContainer({ METASKILLS_IN_CONTAINER: '0' }), false);
  assert.equal(inContainer({}), false);
  const prev = process.env.METASKILLS_IN_CONTAINER;
  const stored = existsSync(SCHEDULES_PATH) ? readFileSync(SCHEDULES_PATH, 'utf8') : null;
  writeFileSync(SCHEDULES_PATH, JSON.stringify({ 'install-update': { enabled: true, cron: '* * * * *', lastRunAt: null, lastStatus: null } }));
  process.env.METASKILLS_IN_CONTAINER = '1';
  resetContainerSkipLog();
  const before = logCount();
  try {
    const first = await runJob('install-update', { config: { scheduler: { jobs: { 'install-update': { enabled: true, cron: '* * * * *' } } } }, trigger: 'scheduled' });
    const second = await runJob('install-update', { config: {}, trigger: 'scheduled' });
    assert.deepEqual([first.skipped, first.reason, second.skipped, second.reason], [true, 'container', true, 'container']);
    assert.equal(logCount() - before, 1, 'logged once, not once per tick');
  } finally {
    if (prev === undefined) delete process.env.METASKILLS_IN_CONTAINER; else process.env.METASKILLS_IN_CONTAINER = prev;
    if (stored === null) rmSync(SCHEDULES_PATH, { force: true }); else writeFileSync(SCHEDULES_PATH, stored);
    resetContainerSkipLog();
  }
});
