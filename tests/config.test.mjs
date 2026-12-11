import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getConfig } from '../lib/config.mjs';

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

test('METASKILLS_CAPTURE_AUTOINSTALL=0 or false turns capture auto-install off; anything else leaves it', () => {
  for (const v of ['0', 'false', 'FALSE']) {
    withEnv({ METASKILLS_CAPTURE_AUTOINSTALL: v }, () => assert.equal(getConfig({ fresh: true }).capture.autoInstall, false, v));
  }
  withEnv({ METASKILLS_CAPTURE_AUTOINSTALL: '1' }, () => assert.equal(getConfig({ fresh: true }).capture.autoInstall, true));
});
