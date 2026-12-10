/**
 * kiro-import.test.mjs — the on-disk Kiro sweep.
 *
 * Runs under the isolated state dir (setup-isolated-state.mjs), so a sweep writes into a throwaway
 * store.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { importKiroSessions } from '../lib/kiro/import.mjs';

test('a missing sessions directory is a clean no-op, not an error', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-kiro-none-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const res = await importKiroSessions({ dir: join(dir, 'does-not-exist') });
  assert.deepEqual(res, { scanned: 0, imported: 0, skipped: 0 });
});
