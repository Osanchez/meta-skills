import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getConfig } from '../lib/config.mjs';

const ENV_KEYS = ['METASKILLS_PORT', 'METASKILLS_BIND_HOST', 'GH_TOKEN'];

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
    assert.equal(config.authoring.provider, 'claude-code');
    assert.equal('token' in config.authoring, false, 'no gateway token');
    assert.equal('endpoint' in config.authoring, false, 'no gateway endpoint');
    assert.deepEqual(Object.keys(config.budgets).filter((k) => !k.startsWith('_')).sort(), ['claude-code', 'kiro-cli']);
  });
});
