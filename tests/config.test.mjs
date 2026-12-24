import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { getConfig } from '../lib/config.mjs';
import { CONFIG_OVERRIDE_PATH } from '../lib/paths.mjs';

const ENV_KEYS = ['METASKILLS_PORT', 'METASKILLS_BIND_HOST', 'GH_TOKEN', 'METASKILLS_CAPTURE_AUTOINSTALL'];

function withEnv(overrides, fn) {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
  try {
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('default config binds to loopback (the host-native / systemd security boundary)', () => {
  withEnv({}, () => {
    for (const key of ENV_KEYS) delete process.env[key];
    const config = getConfig({ fresh: true });
    assert.equal(config.web.bindHost, '127.0.0.1');
  });
});

test('METASKILLS_BIND_HOST override lets the container path bind 0.0.0.0 — loopback-only ' +
  'inside a container is unreachable from the host even through a restricted port mapping', () => {
  withEnv({ METASKILLS_BIND_HOST: '0.0.0.0' }, () => {
    const config = getConfig({ fresh: true });
    assert.equal(config.web.bindHost, '0.0.0.0');
  });
});

test('METASKILLS_PORT override applies', () => {
  withEnv({ METASKILLS_PORT: '9999' }, () => {
    const config = getConfig({ fresh: true });
    assert.equal(config.web.port, 9999);
  });
});

test('GH_TOKEN applies to config.delivery, and authoring ships with only the two CLI harnesses', () => {
  withEnv({ GH_TOKEN: 'ghp_test' }, () => {
    const config = getConfig({ fresh: true });
    assert.equal(config.delivery.ghToken, 'ghp_test');
    assert.equal(config.authoring.provider, 'api');
    assert.equal('token' in config.authoring, false, 'no gateway token');
    assert.equal('endpoint' in config.authoring, false, 'no gateway endpoint');
    assert.deepEqual(Object.keys(config.budgets).filter((k) => !k.startsWith('_')).sort(), ['claude-code', 'kiro-cli', 'totalMonthlyUsd']);
    assert.equal(config.budgets.totalMonthlyUsd, 40);
  });
});

test('shipped api defaults: per-job models, rates and the judge', () => {
  const c = getConfig({ fresh: true });
  assert.deepEqual(c.authoring.byHarness.api, { model: 'claude-opus-5-5', effort: 'medium' });
  assert.deepEqual(c.authoring.models, {
    author: 'claude-opus-5-5', autofix: 'claude-opus-5-5', chat: 'claude-opus-5-5',
    tests: 'claude-sonnet-5-5', probes: 'claude-sonnet-5-5',
    atlas: 'claude-haiku-5-5', summaries: 'claude-haiku-5-5', judge: 'claude-sonnet-5-5',
  });
  assert.deepEqual(c.authoring.rates['claude-opus-5-5'], { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2 });
  assert.deepEqual(c.authoring.rates['claude-sonnet-5-5'], { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1 });
  assert.deepEqual(c.authoring.rates['claude-haiku-5-5'], { inputPer1M: 0.1, outputPer1M: 0.5 });
  assert.deepEqual(c.evaluation.judge, { provider: 'api', model: 'claude-sonnet-5-5' });
});

test('METASKILLS_CAPTURE_AUTOINSTALL=0 or false turns capture auto-install off; anything else leaves it', (t) => {
  t.after(() => { rmSync(CONFIG_OVERRIDE_PATH, { force: true }); getConfig({ fresh: true }); });
  withEnv({ METASKILLS_CAPTURE_AUTOINSTALL: '1' }, () => assert.equal(getConfig({ fresh: true }).capture.autoInstall, false, 'off as shipped'));
  writeFileSync(CONFIG_OVERRIDE_PATH, JSON.stringify({ capture: { autoInstall: true } }));
  for (const v of ['0', 'false', 'FALSE']) {
    withEnv({ METASKILLS_CAPTURE_AUTOINSTALL: v }, () => assert.equal(getConfig({ fresh: true }).capture.autoInstall, false, v));
  }
  withEnv({ METASKILLS_CAPTURE_AUTOINSTALL: '1' }, () => assert.equal(getConfig({ fresh: true }).capture.autoInstall, true));
});

import { SETTABLE_SETTINGS, patchConfigOverride, ConfigWriteError } from '../lib/config.mjs';
import { JOBS } from '../lib/providers/registry.mjs';

test('shipped config carries models.<job> for every job, anthropic, effort medium', () => {
  const c = getConfig({ fresh: true });
  for (const j of JOBS) {
    assert.equal(c.models[j].provider, 'anthropic', j);
    assert.equal(c.models[j].effort, 'medium', j);
  }
  assert.equal(c.models.author.model, 'claude-opus-5-5');
  assert.equal(c.models.judge.model, 'claude-sonnet-5-5');
  assert.equal(c.models.summaries.model, 'claude-haiku-5-5');
  assert.equal(c.evaluation.sandbox, 'basic');
});

test('settable keys exist for every job, and validate against the registry', () => {
  for (const j of JOBS) for (const f of ['provider', 'model', 'effort']) assert.ok(SETTABLE_SETTINGS[`models.${j}.${f}`], `${j}.${f}`);
  const v = (k) => SETTABLE_SETTINGS[k];
  assert.deepEqual(v('models.author.provider').values, ['anthropic', 'gemini', 'openrouter']);
  assert.deepEqual(v('evaluation.sandbox').values, ['basic', 'uid']);
  assert.ok(v('models.author.effort').values.includes('medium'));
});

test('patchConfigOverride validates the new keys and writes nothing on a bad patch', () => {
  const bad = [
    { 'models.author.provider': 'api' },
    { 'models.author.provider': 'claude-code' },
    { 'models.author.effort': 'turbo' },
    { 'models.author.model': '' },
    { 'models.author.model': 'two words' },
    { 'models.nope.model': 'x' },
    { 'evaluation.sandbox': 'docker' },
  ];
  for (const patch of bad) assert.throws(() => patchConfigOverride(patch), ConfigWriteError, JSON.stringify(patch));
});

test('legacy keys fold into models.<job> at read time; an explicit models.<job> wins', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { CONFIG_OVERRIDE_PATH } = await import('../lib/paths.mjs');
  const { existsSync, readFileSync } = await import('node:fs');
  const { resetConfigCache } = await import('../lib/config.mjs');
  const prior = existsSync(CONFIG_OVERRIDE_PATH) ? readFileSync(CONFIG_OVERRIDE_PATH, 'utf8') : null;
  try {
    writeFileSync(CONFIG_OVERRIDE_PATH, JSON.stringify({
      authoring: { models: { tests: 'claude-opus-5-5' } },
      evaluation: { agentModel: 'claude-haiku-5-5' },
      models: { author: { provider: 'gemini', model: 'gemini-4-neon' } },
    }));
    resetConfigCache();
    const c = getConfig({ fresh: true });
    assert.equal(c.models.tests.model, 'claude-opus-5-5');
    assert.equal(c.models.agent.model, 'claude-haiku-5-5');
    assert.deepEqual(c.models.author, { provider: 'gemini', model: 'gemini-4-neon', effort: 'medium' });
    assert.equal(c.models.judge.model, 'claude-sonnet-5-5');
  } finally {
    if (prior === null) rmSync(CONFIG_OVERRIDE_PATH, { force: true }); else writeFileSync(CONFIG_OVERRIDE_PATH, prior);
    resetConfigCache();
  }
});

test('METASKILLS_IN_CONTAINER=1 disables the install-update job by default; unset leaves it on', () => {
  const was = process.env.METASKILLS_IN_CONTAINER;
  try {
    delete process.env.METASKILLS_IN_CONTAINER;
    assert.equal(getConfig({ fresh: true }).scheduler.jobs['install-update'].enabled, true);
    process.env.METASKILLS_IN_CONTAINER = '1';
    const c = getConfig({ fresh: true });
    assert.equal(c.scheduler.jobs['install-update'].enabled, false);
    assert.equal(c.scheduler.jobs['capture-ingest'].enabled, true, 'other jobs untouched');
    process.env.METASKILLS_IN_CONTAINER = '0';
    assert.equal(getConfig({ fresh: true }).scheduler.jobs['install-update'].enabled, true);
  } finally {
    if (was === undefined) delete process.env.METASKILLS_IN_CONTAINER; else process.env.METASKILLS_IN_CONTAINER = was;
    getConfig({ fresh: true });
  }
});

test('Hermes-feature config keys ship with their defaults (user overrides applied)', () => {
  const c = getConfig({ fresh: true });
  assert.deepEqual(
    { ...c.corrections, _note: undefined },
    { _note: undefined, enabled: true, windowTurns: 1, minSessions: 2, minRate: 0.25, createCandidates: true },
  );
  assert.equal(c.lifecycle.staleDays, 30);
  assert.equal(c.lifecycle.snoozeDays, 90);
  assert.equal(c.lifecycle.archiveDir, '.ai-shared/archive/skills');
  assert.equal(c.clustering.preAuthor.deadEnd.enabled, true);
  assert.equal(c.clustering.preAuthor.deadEnd.maxFailedShare, 0.5);
  assert.equal(c.clustering.reviseInPlace.enabled, true);
  assert.equal(c.clustering.reviseInPlace.minOverlap, 0.6);
  assert.equal(c.consolidate.minOverlap, 0.45);
  assert.equal(c.consolidate.maxGroup, 4);
  assert.equal(c.consolidate.minContainment, 0.8);
  assert.deepEqual(c.scheduler.jobs['library-lifecycle'], { enabled: false, cron: '0 9 * * 1' });
});

test('authoring.explore ships with the decided defaults', () => {
  const e = getConfig({ fresh: true }).authoring.explore;
  assert.equal(e.enabled, true);
  assert.equal(e.repos, 'sessions');
  assert.equal(e.gitLog, true);
  assert.equal(e.maxUsd, 1.0);
  assert.equal(e.maxTurns, 16);
  assert.equal(e.onFailure, 'blind');
  assert.equal(e.model, null);
  assert.equal(e.effort, null);
  assert.deepEqual(e.denyGlobs, []);
  assert.equal(typeof e._note, 'string');
});

test('authoring.explore validation clamps numbers and rejects bad enums', async () => {
  const { writeFileSync, rmSync, existsSync, readFileSync } = await import('node:fs');
  const { CONFIG_OVERRIDE_PATH } = await import('../lib/paths.mjs');
  const { resetConfigCache } = await import('../lib/config.mjs');
  const had = existsSync(CONFIG_OVERRIDE_PATH);
  const prior = had ? readFileSync(CONFIG_OVERRIDE_PATH, 'utf8') : null;
  const load = (explore, budgets) => {
    writeFileSync(CONFIG_OVERRIDE_PATH, JSON.stringify({ authoring: { explore }, ...(budgets ? { budgets } : {}) }));
    resetConfigCache();
    return getConfig({ fresh: true }).authoring.explore;
  };
  try {
    assert.equal(load({ maxTurns: 500 }).maxTurns, 40);
    assert.equal(load({ maxTurns: 0 }).maxTurns, 16);
    assert.equal(load({ maxTurns: 'x' }).maxTurns, 16);
    assert.equal(load({ maxUsd: 9999 }).maxUsd, 40, 'clamped to budgets.totalMonthlyUsd');
    assert.equal(load({ maxUsd: 5 }, { totalMonthlyUsd: 3 }).maxUsd, 3);
    assert.equal(load({ maxUsd: 0 }).maxUsd, 1.0);
    assert.equal(load({ maxUsd: -2 }).maxUsd, 1.0);
    assert.equal(load({ repos: 'everything' }).repos, 'sessions');
    assert.equal(load({ repos: 'all' }).repos, 'all');
    assert.deepEqual(load({ repos: ['a', 'b'] }).repos, ['a', 'b']);
    assert.equal(load({ repos: [1] }).repos, 'sessions');
    assert.equal(load({ onFailure: 'explode' }).onFailure, 'blind');
    assert.equal(load({ onFailure: 'fail' }).onFailure, 'fail');
    assert.equal(load({ gitLog: 'yes' }).gitLog, true);
    assert.equal(load({ enabled: false }).enabled, false);
  } finally {
    if (had) writeFileSync(CONFIG_OVERRIDE_PATH, prior); else rmSync(CONFIG_OVERRIDE_PATH, { force: true });
    resetConfigCache();
    getConfig({ fresh: true });
  }
});
