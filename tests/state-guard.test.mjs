/**
 * state-guard.test.mjs — a test that skips the isolated-state preload must fail, not pollute.
 *
 * The leak this pins: a bare `node --test tests/<file>` run (without ms:selftest's --import)
 * created fixture candidates — `ms-test-audit-*`, `detected`, `hand-picked` — that appeared in the
 * developer's REAL review queue as if the pipeline had produced them, plus orphaned staging dirs.
 * paths.mjs now refuses to resolve the real state dir when NODE_TEST_CONTEXT is set without
 * METASKILLS_STATE_DIR.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, APP_ROOT } from '../lib/paths.mjs';

test('a bare `node --test` child that imports paths.mjs refuses to run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-state-guard-'));
  const file = join(dir, 'bare.test.mjs');
  writeFileSync(file, `import ${JSON.stringify('file://' + join(APP_ROOT, 'lib/paths.mjs'))};\n`);
  // Strip what the OUTER suite set — the child must look exactly like a developer's bare shell.
  // NODE_TEST_CONTEXT must go too: leaked into the runner's MAIN process it makes node --test
  // think IT is a child and it silently runs nothing at all (observed: exit 0, empty output).
  const env = { ...process.env };
  delete env.METASKILLS_STATE_DIR;
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', file], { env, encoding: 'utf8' });
  assert.notEqual(r.status, 0, 'the bare run must fail');
  assert.match(r.stdout + r.stderr, /refusing to touch the real state dir/);
});

test('the same import succeeds when the isolation var is set', () => {
  // The suite itself is the proof (this file imported paths.mjs at the top), but state it.
  assert.ok(process.env.METASKILLS_STATE_DIR, 'suite runs isolated');
});
