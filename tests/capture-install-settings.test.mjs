/**
 * capture-install-settings.test.mjs — install/uninstall against an explicit --settings file.
 * Only temp dirs are used; the real ~/.claude is never touched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { install, uninstall } from '../hooks/install-hooks.mjs';
import { METASKILLS_ROOT, STATE_DIR } from '../lib/paths.mjs';

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const EVENTS = ['PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionEnd'];

test('install --settings creates file and parent dir, uses absolute node path, is idempotent', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'nested dir', '.claude', 'settings.local.json');
  const r = install({ settingsPath: file });
  assert.equal(r.settingsPath, file);
  const first = read(file);
  for (const e of EVENTS) {
    assert.equal(first.hooks[e].length, 1);
    const cmd = first.hooks[e][0].hooks[0].command;
    assert.ok(cmd.startsWith(`"${process.execPath}" "`), cmd);
    assert.ok(cmd.includes(join(METASKILLS_ROOT, 'hooks', 'capture-')));
  }
  install({ settingsPath: file });
  assert.deepEqual(read(file), first);
});

test('install preserves unrelated keys and other hooks; old bare-node entries are replaced', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  const oldCmd = `node ${join(METASKILLS_ROOT, 'hooks', 'capture-step.mjs')}`;
  writeFileSync(file, JSON.stringify({
    theme: 'dark',
    hooks: { PostToolUse: [
      { hooks: [{ type: 'command', command: 'echo mine' }] },
      { matcher: '*', hooks: [{ type: 'command', command: oldCmd }] },
    ] },
  }));
  install({ settingsPath: file });
  const s = read(file);
  assert.equal(s.theme, 'dark');
  const post = s.hooks.PostToolUse;
  assert.equal(post.length, 2);
  assert.equal(post[0].hooks[0].command, 'echo mine');
  assert.ok(post[1].hooks[0].command.startsWith(`"${process.execPath}"`));
});

test('uninstall --settings removes new and old-style entries only, and not the global opt-out', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  const oldCmd = `node ${join(METASKILLS_ROOT, 'hooks', 'capture-seal.mjs')}`;
  writeFileSync(file, JSON.stringify({
    keep: 1,
    hooks: { Stop: [{ hooks: [{ type: 'command', command: oldCmd }] }, { hooks: [{ type: 'command', command: 'echo mine' }] }] },
  }));
  install({ settingsPath: file });
  const r = uninstall({ settingsPath: file });
  assert.ok(r.removed.includes('Stop') && r.removed.includes('PostToolUse'));
  const s = read(file);
  assert.equal(s.keep, 1);
  assert.deepEqual(Object.keys(s.hooks), ['Stop']);
  assert.equal(s.hooks.Stop[0].hooks[0].command, 'echo mine');
  assert.ok(!existsSync(join(STATE_DIR, 'capture-opt-out.json')));
});
