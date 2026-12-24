/**
 * capture-autoinstall.test.mjs — the hooks are opt-in, and never installed against the user's wishes.
 *
 * DELIBERATELY does not exercise install() or uninstall(). Those write to the real
 * `~/.claude/settings.json`, which the test sandbox does not isolate (it isolates STATE_DIR only),
 * so calling them here would edit the developer's own Claude configuration as a side effect of
 * running the suite. What IS tested is every path that decides NOT to write — which is the half
 * that carries the risk, since the failure mode is a service silently re-enabling capture that
 * somebody deliberately turned off.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_DIR, CONFIG_OVERRIDE_PATH } from '../lib/paths.mjs';
import { ensureInstalled } from '../hooks/install-hooks.mjs';
import { resetConfigCache } from '../lib/config.mjs';

const OPT_OUT_PATH = join(STATE_DIR, 'capture-opt-out.json');

function cleanup() {
  rmSync(OPT_OUT_PATH, { force: true });
  rmSync(CONFIG_OVERRIDE_PATH, { force: true });
  resetConfigCache();
}

test('an explicit uninstall survives a restart — the service must not re-enable capture', (t) => {
  t.after(cleanup);
  // The marker uninstall() leaves behind. Without honouring it, restarting the command center would
  // immediately reinstall the hooks the user just removed, and an opt-out a restart reverses is not
  // an opt-out at all.
  writeFileSync(CONFIG_OVERRIDE_PATH, JSON.stringify({ capture: { autoInstall: true } }));
  resetConfigCache();
  writeFileSync(OPT_OUT_PATH, JSON.stringify({ at: '2026-01-01T00:00:00.000Z' }));
  const r = ensureInstalled();
  assert.match(r.skipped, /uninstalled explicitly/);
  assert.ok(existsSync(OPT_OUT_PATH), 'the marker is left in place, not consumed');
});

test('autoInstall: false in config disables it without needing an uninstall', (t) => {
  t.after(cleanup);
  writeFileSync(CONFIG_OVERRIDE_PATH, JSON.stringify({ capture: { autoInstall: false } }));
  resetConfigCache();
  const r = ensureInstalled();
  assert.equal(r.skipped, 'disabled in config');
});

test('as shipped, starting the hub installs no hooks: the scanner records without them', (t) => {
  t.after(cleanup);
  resetConfigCache();
  const settings = join(process.env.HOME, '.claude', 'settings.json'); // the suite's own home folder
  assert.equal(ensureInstalled().skipped, 'disabled in config');
  assert.equal(existsSync(settings), false);
});
