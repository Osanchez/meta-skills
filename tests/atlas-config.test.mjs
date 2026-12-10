/**
 * atlas-config.test.mjs — the committed structure file: tolerant load, strict save, and the
 * HTTP surface the gear panel talks to. The path is isolated per test file (see
 * setup-isolated-state.mjs), so nothing here can dirty the repo's real atlas.config.json.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import {
  ATLAS_CONFIG_PATH, defaultAtlasConfig, normalizeAtlasConfig, loadAtlasConfig, saveAtlasConfig,
} from '../lib/atlas-config.mjs';
import { createApp } from '../web/server.mjs';

test('a missing file reads as defaults and says so — never a throw, never a silent guess', () => {
  rmSync(ATLAS_CONFIG_PATH, { force: true });
  const cfg = loadAtlasConfig();
  assert.deepEqual(cfg.clusters, defaultAtlasConfig().clusters);
  assert.match(cfg.source, /no file yet/);
});

test('an unreadable file reads as defaults WITH the reason attached', () => {
  writeFileSync(ATLAS_CONFIG_PATH, '{not json');
  const cfg = loadAtlasConfig();
  assert.deepEqual(cfg.clusters.domains, []);
  assert.match(cfg.source, /unreadable/);
  rmSync(ATLAS_CONFIG_PATH, { force: true });
});

test('save → load roundtrips, normalised and pretty-printed for review diffs', () => {
  saveAtlasConfig({
    // A bare string and a { name, description } object are both accepted; both normalise to the
    // object form, because the description is half of the embedding seed.
    clusters: {
      domains: ['  meta-skills pipeline ', '', { name: 'billing', description: '  invoice job work ' }],
      floor: 0.3,
    },
    repos: { groups: { product: ['web-app', ' go-services '], '': ['dropped'] } },
  });
  const cfg = loadAtlasConfig();
  assert.deepEqual(cfg.clusters.domains, [
    { name: 'meta-skills pipeline', description: '' },
    { name: 'billing', description: 'invoice job work' },
  ]);
  assert.equal(cfg.clusters.floor, 0.3);
  assert.deepEqual(cfg.repos.groups, { product: ['web-app', 'go-services'] });
  assert.deepEqual(cfg.languages.groups, {}, 'unspecified views come back as empty, not undefined');
  assert.match(readFileSync(ATLAS_CONFIG_PATH, 'utf8'), /\n {2}"clusters"/, 'pretty-printed');
  rmSync(ATLAS_CONFIG_PATH, { force: true });
});

test('the floor defaults to 0 — every session is assigned to its nearest domain', () => {
  assert.equal(defaultAtlasConfig().clusters.floor, 0);
  assert.equal(normalizeAtlasConfig({ clusters: { domains: ['a'] } }).clusters.floor, 0);
});

test('junk shapes are refused with a field-naming error, and nothing is written', () => {
  for (const bad of [
    null,
    { clusters: { domains: 'not-an-array' } },
    { clusters: { floor: 7 } },
    { repos: { groups: [] } },
    { languages: { groups: { web: 'js' } } },
  ]) {
    assert.throws(() => normalizeAtlasConfig(bad), /must be/);
  }
});

test('GET serves the config with its path; PUT validates, writes, and 400s junk', async () => {
  rmSync(ATLAS_CONFIG_PATH, { force: true });
  const { server } = createApp({
    authoring: {}, scheduler: { jobs: {} }, delivery: {}, web: { port: 0, bindHost: '127.0.0.1' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const got = await (await fetch(`${base}/api/atlas/config`)).json();
    assert.deepEqual(got.config.clusters.domains, []);
    assert.ok(got.path);

    const put = await fetch(`${base}/api/atlas/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clusters: { domains: ['billing'], floor: 0.2 } }),
    });
    assert.equal(put.status, 200);
    assert.deepEqual(loadAtlasConfig().clusters.domains, [{ name: 'billing', description: '' }]);

    const bad = await fetch(`${base}/api/atlas/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clusters: { floor: 9 } }),
    });
    assert.equal(bad.status, 400);
    assert.deepEqual(loadAtlasConfig().clusters.domains, [{ name: 'billing', description: '' }],
      'a refused PUT wrote nothing');
  } finally {
    server.close();
    rmSync(ATLAS_CONFIG_PATH, { force: true });
  }
});
