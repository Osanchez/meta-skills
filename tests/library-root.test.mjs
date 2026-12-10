import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, realpathSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeLibraryRoot, setLibraryRoot, inspectLibrary, LibraryRootError } from '../lib/library-root.mjs';
import { LIBRARY_ROOT, LIBRARY_SETTINGS_PATH, APP_ROOT } from '../lib/roots.mjs';

test('the active library is the fixture the preload built, chosen by env', () => {
  const d = describeLibraryRoot();
  assert.equal(d.active.path, LIBRARY_ROOT);
  assert.equal(d.envOverride, true);
  assert.equal(d.active.git, true);
  assert.equal(d.active.hasLibrary, true);
  assert.ok(d.active.skills > 0);
  assert.equal(d.active.origin, 'https://github.com/example-org/skill-library.git');
});

test('a folder without .ai-shared is refused unless asked to create a library there', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-libroot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => setLibraryRoot(dir), (e) => e instanceof LibraryRootError && e.status === 422);
  assert.equal(existsSync(join(dir, '.ai-shared')), false, 'nothing written on refusal');

  setLibraryRoot(dir, { init: true });
  const lib = inspectLibrary(dir);
  assert.equal(lib.hasLibrary, true);
  assert.equal(lib.git, true);
  const starter = readdirSync(join(APP_ROOT, 'templates', 'library', '.ai-shared', 'skills'), { withFileTypes: true })
    .filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.equal(lib.skills, starter.length, 'exactly the starter skills, never a copy of anyone\'s library');
  assert.deepEqual(starter, ['setup-metaskills-hub', 'skill-upgrade-assistant', 'write-regression-probe', 'write-skill-contract']);
  assert.ok(existsSync(join(dir, '.ai-shared', 'context', 'repos.yaml')));
  assert.equal(JSON.parse(readFileSync(LIBRARY_SETTINGS_PATH, 'utf8')).root, realpathSync(dir));
});

test('init never overwrites an existing library', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-libroot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  setLibraryRoot(dir, { init: true });
  // Saving the same folder again with init must not re-copy over it.
  assert.doesNotThrow(() => setLibraryRoot(dir, { init: true }));
});

test('a relative path or a missing folder is a clear refusal', () => {
  assert.throws(() => setLibraryRoot('relative/path'), (e) => e instanceof LibraryRootError && e.status === 400);
  assert.throws(() => setLibraryRoot('/no/such/folder/here'), (e) => e instanceof LibraryRootError && e.status === 404);
});

test('an empty value goes back to the default', () => {
  setLibraryRoot('');
  assert.equal(JSON.parse(readFileSync(LIBRARY_SETTINGS_PATH, 'utf8')).root, null);
});
