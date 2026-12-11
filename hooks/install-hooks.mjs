#!/usr/bin/env node
/**
 * install-hooks.mjs — idempotently wire the capture hooks into ~/.claude/settings.json
 * (user-level, so capture applies across every project, not just this repo).
 *
 * Re-running install updates our own entries in place (matched by command path, not blindly
 * appended) and never touches any other hook the user has configured.
 */

import { readJson, writeJsonAtomic, removeFile } from '../lib/store.mjs';
import { getConfig } from '../lib/config.mjs';
import { METASKILLS_ROOT, STATE_DIR } from '../lib/paths.mjs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

const USER_SETTINGS_PATH = join(homedir(), '.claude', 'settings.json');
// Records a deliberate uninstall, so an auto-install on the next start cannot override the user.
const OPT_OUT_PATH = join(STATE_DIR, 'capture-opt-out.json');
const CAPTURE_STEP_SCRIPT = join(METASKILLS_ROOT, 'hooks', 'capture-step.mjs');
const CAPTURE_SEAL_SCRIPT = join(METASKILLS_ROOT, 'hooks', 'capture-seal.mjs');
const CAPTURE_PROMPT_SCRIPT = join(METASKILLS_ROOT, 'hooks', 'capture-prompt.mjs');
const OUR_MARKER = join(METASKILLS_ROOT, 'hooks', 'capture-');

function isOurGroup(group) {
  return (group.hooks || []).every((h) => typeof h.command === 'string' && h.command.includes(OUR_MARKER));
}

/** Quote for both POSIX shells and cmd.exe: double quotes, so paths with spaces survive. */
function quoteArg(p) {
  return `"${String(p).replace(/"/g, '\\"')}"`;
}

// The absolute node that ran the installer, not whatever `node` resolves to at hook time.
// isOurGroup matches on the script path only, so older entries that start with bare `node` match too.
function buildGroup(scriptPath, { matcher, timeout } = {}) {
  const group = { hooks: [{ type: 'command', command: `${quoteArg(process.execPath)} ${quoteArg(scriptPath)}`, timeout }] };
  if (matcher) group.matcher = matcher;
  return group;
}

/** Replace any of our own previously-installed groups for `event` with `newGroup`, leaving
 *  every other group (the user's own hooks, if any) untouched. */
function upsertEvent(settings, event, newGroup) {
  settings.hooks ??= {};
  const existing = settings.hooks[event] ?? [];
  settings.hooks[event] = [...existing.filter((g) => !isOurGroup(g)), newGroup];
}

export function install({ settingsPath } = {}) {
  const target = settingsPath ? resolve(settingsPath) : USER_SETTINGS_PATH;
  // An explicit install is also an explicit opt back IN (global target only).
  if (!settingsPath) removeFile(OPT_OUT_PATH);
  const config = getConfig();
  const timeout = config.capture.hookTimeoutSeconds;

  const settings = readJson(target, {});
  upsertEvent(settings, 'PostToolUse', buildGroup(CAPTURE_STEP_SCRIPT, { matcher: config.capture.matcher, timeout }));
  // No matcher — UserPromptSubmit is not a tool event; it fires on every prompt the user submits.
  upsertEvent(settings, 'UserPromptSubmit', buildGroup(CAPTURE_PROMPT_SCRIPT, { timeout }));
  upsertEvent(settings, 'Stop', buildGroup(CAPTURE_SEAL_SCRIPT, { timeout }));
  upsertEvent(settings, 'SessionEnd', buildGroup(CAPTURE_SEAL_SCRIPT, { timeout }));

  writeJsonAtomic(target, settings);
  return { settingsPath: target, installed: ['PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionEnd'] };
}

export function uninstall({ settingsPath } = {}) {
  const target = settingsPath ? resolve(settingsPath) : USER_SETTINGS_PATH;
  const settings = readJson(target, {});
  if (!settings.hooks) return { settingsPath: target, removed: [] };
  const removed = [];
  for (const event of Object.keys(settings.hooks)) {
    const before = settings.hooks[event].length;
    settings.hooks[event] = settings.hooks[event].filter((g) => !isOurGroup(g));
    if (settings.hooks[event].length !== before) removed.push(event);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  writeJsonAtomic(target, settings);
  // Remember the choice. Without this, starting the service would immediately reinstall the hooks
  // the user just removed — an opt-out that a restart silently reverses is not an opt-out.
  // A custom --settings target is a separate file; it does not record the global opt-out.
  if (!settingsPath) writeJsonAtomic(OPT_OUT_PATH, { at: new Date().toISOString() });
  return { settingsPath: target, removed };
}

/**
 * Install the capture hooks unless they are already there or the user has opted out.
 *
 * Capture is the foundation the whole pipeline sits on: with no hooks there are no sessions, so
 * clustering has nothing to cluster and authoring can never propose anything. Leaving it as a
 * manual step meant a working install could sit there recording nothing, with the only evidence a
 * grey dot in the navbar. So the command center turns it on when it starts.
 *
 * Two constraints this respects, because it writes to a file OUTSIDE the repo
 * (`~/.claude/settings.json`):
 *
 *   - Opt-out is honoured: `capture.autoInstall: false` in the metaskills config disables it, and
 *     an explicit `npm run ms:capture:uninstall` is NOT undone on the next start — the uninstall
 *     records the opt-out so restarting the service cannot silently re-enable it.
 *   - It is idempotent and reports what it did, rather than editing settings silently.
 */
export function ensureInstalled({ log = () => {} } = {}) {
  const config = getConfig();
  if (config.capture?.autoInstall === false) return { skipped: 'disabled in config' };
  if (readJson(OPT_OUT_PATH, null)) return { skipped: 'uninstalled explicitly — run ms:capture:install to turn it back on' };
  if (captureStatus().enabled) return { skipped: 'already installed' };
  const result = install();
  log(`capture: installed session hooks into ${result.settingsPath} (${result.installed.join(', ')})`);
  return result;
}

/** Capture is on iff our hooks are installed — there is no separate enable flag. */
export function captureStatus() {
  const settings = readJson(USER_SETTINGS_PATH, {});
  const groups = settings.hooks?.PostToolUse ?? [];
  return { enabled: groups.some((g) => isOurGroup(g)), settingsPath: USER_SETTINGS_PATH };
}
