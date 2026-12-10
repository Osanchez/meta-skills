/**
 * isolation.test.mjs — proves the suite is writing to a sandbox, not the developer's state.
 *
 * This is the guard, not the mechanism. If someone runs the tests without the
 * `--import tests/setup-isolated-state.mjs` preload (or drops it from the npm script), these fail
 * loudly instead of the suite quietly resuming its old habit of appending fixture rows to the real
 * llm-usage.jsonl, leaving candidates in the review queue, and growing state/staging without bound.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  STATE_DIR, METASKILLS_ROOT, CANDIDATES_DIR, STAGING_DIR, SESSIONS_DIR,
  LLM_USAGE_LOG_PATH, SCHEDULES_PATH, CONFIG_OVERRIDE_PATH,
} from '../lib/paths.mjs';
import { ENV_PATH } from '../lib/secrets.mjs';

test('the state dir is redirected away from the real one', () => {
  assert.equal(
    process.env.METASKILLS_STATE_DIR ? true : false, true,
    'METASKILLS_STATE_DIR is unset — run via `npm run ms:selftest`, which preloads the sandbox',
  );

  const realState = resolve(METASKILLS_ROOT, 'state');
  assert.notEqual(STATE_DIR, realState, 'STATE_DIR must not be the checked-out state/ directory');
  assert.ok(STATE_DIR.startsWith(resolve(tmpdir())), `STATE_DIR should live under the OS temp dir, got ${STATE_DIR}`);
  assert.equal(existsSync(STATE_DIR), true, 'the sandbox is created by the preload');
});

test('every mutable path derives from the redirected state dir', () => {
  // If any of these escaped the override, that subsystem would still write to the real repo.
  for (const [label, p] of [
    ['candidates', CANDIDATES_DIR],
    ['staging', STAGING_DIR],
    ['sessions', SESSIONS_DIR],
    ['llm-usage log', LLM_USAGE_LOG_PATH],
    ['schedules', SCHEDULES_PATH],
    ['config override', CONFIG_OVERRIDE_PATH],
  ]) {
    assert.ok(p.startsWith(STATE_DIR), `${label} (${p}) must live under the sandbox`);
  }
});

test('.env is redirected too — it sits beside the code, not under state/', () => {
  const realEnv = resolve(METASKILLS_ROOT, '.env');
  assert.notEqual(ENV_PATH, realEnv, 'the secrets tests must not touch real credentials');
  assert.ok(ENV_PATH.startsWith(resolve(tmpdir())), `ENV_PATH should be in the sandbox, got ${ENV_PATH}`);
});

test('each test file gets its own sandbox, so parallel files cannot collide', () => {
  // The preload runs per child process and mkdtemp's a unique directory. A shared directory is what
  // made the scheduler/session pair flaky — one file deleting spools another was mid-sweep over.
  assert.match(STATE_DIR, /metaskills-test-state-[^/]+$/);
});

test('the suite runs with a sandboxed home folder, so installs and hook writes cannot reach the real one', async () => {
  const { homedir } = await import('node:os');
  const { STATE_DIR } = await import('../lib/paths.mjs');
  assert.ok(homedir().startsWith(STATE_DIR), `homedir() is ${homedir()}, outside the test state dir`);
  assert.notEqual(homedir(), process.env.METASKILLS_REAL_HOME);
  assert.equal(process.env.METASKILLS_INSTALL_HOME, homedir());
});
