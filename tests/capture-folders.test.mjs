import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { STATE_DIR } from '../lib/paths.mjs';
import { allowedRoots, captureFolders, foldersHash, isInside, matchFolder, setRecording, TEMP_ROOTS } from '../lib/capture/folders.mjs';

// Fixtures live in the OS temp dir, which is denied by default, so they pass their own denyRoots.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'capture-folders-')));
after(() => rmSync(base, { recursive: true, force: true }));
const open = { denyRoots: [] };
let n = 0;
const scratch = () => { const d = join(base, `t${++n}`); mkdirSync(d); return d; };
const dir = (...parts) => { const d = join(...parts); mkdirSync(d, { recursive: true }); return d; };
const added = (key, path) => ({ key, origin: 'added', override: null, path });
const folder = (key, path, extra = {}) => ({ key, path, record: true, previous: [], ...extra });
const UNMATCHED = { code: 'unmatched', folder: null };
const matched = (cwd, folders, opts = open) => matchFolder(cwd, folders, opts).folder?.key ?? null;

test('which folders record: pointed-at folders by default, found ones not, and the switch overrides both', () => {
  const statePath = join(scratch(), 'capture', 'folders.json');
  const opts = {
    ...open,
    statePath,
    locations: [
      added('mine', '/a/mine'),
      { key: 'pointed', origin: 'registry', override: '/a/pointed', path: '/a/pointed' },
      { key: 'found', origin: 'registry', override: null, path: '/a/found' },
    ],
  };
  const on = () => captureFolders(opts).filter((f) => f.record).map((f) => f.key);
  assert.deepEqual(on(), ['mine', 'pointed']);
  assert.equal(existsSync(statePath), false, 'reading writes nothing');

  assert.equal(setRecording('found', true, opts).record, true);
  assert.equal(setRecording('mine', false, opts).record, false);
  assert.deepEqual(on(), ['pointed', 'found']);
  assert.equal(captureFolders(opts)[0].defaultOn, true);
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).record, { found: true, mine: false });
  assert.equal(statSync(statePath).mode & 0o777, 0o600);

  assert.throws(() => setRecording('nope', true, opts), { status: 404 });
  assert.throws(() => setRecording('mine', 'yes', opts), { status: 400 });
});

test('an unusable settings file turns every folder off, is reported, and is never overwritten', () => {
  const locations = [added('mine', '/a/mine'), added('other', '/a/other')];
  const good = { record: { mine: false }, paths: {}, previous: {} };
  const bad = [
    '', '{ "record": {', 'null', '[]', '{}',
    ...[{ record: [] }, { record: { mine: 'no' } }, { paths: { mine: 1 } }, { previous: { mine: '/a/old' } }].map((v) => JSON.stringify({ ...good, ...v })),
  ];
  for (const text of bad) {
    const statePath = join(scratch(), 'folders.json');
    writeFileSync(statePath, text);
    const folders = captureFolders({ ...open, statePath, locations, update: true });
    assert.deepEqual(folders.map((f) => [f.record, f.error]), [[false, 'settings-unreadable'], [false, 'settings-unreadable']], text);
    assert.deepEqual(matchFolder('/a/mine', folders, open), UNMATCHED);
    assert.throws(() => setRecording('mine', true, { ...open, statePath, locations }), /settings-unreadable/);
    assert.equal(readFileSync(statePath, 'utf8'), text);
  }
  // Present but not readable as a file.
  assert.equal(captureFolders({ ...open, statePath: scratch(), locations })[0].error, 'settings-unreadable');
  // Missing still means the defaults.
  const [f] = captureFolders({ ...open, statePath: join(scratch(), 'folders.json'), locations });
  assert.deepEqual([f.record, f.error], [true, null]);
});

test('rule: the start directory decides, on a path boundary, and the longest folder wins even when off', () => {
  const folders = [folder('app', '/a/app'), folder('nested', '/a/app/nested', { record: false })];
  assert.equal(matched('/a/app', folders), 'app');
  assert.equal(matched('/a/app/src/deep', folders), 'app');
  assert.equal(matched('/a/app2', folders), null);
  assert.equal(matched('/a', folders), null);
  assert.deepEqual(matchFolder('/a/app/nested/src', folders, open), UNMATCHED);
  assert.equal(matched('/a/app/nested2', folders), 'app');
  for (const cwd of [null, undefined, '', 'a/app']) assert.deepEqual(matchFolder(cwd, folders, open), UNMATCHED);
});

test('rule: real paths are compared too, and a long symlink does not outrank a nested folder', () => {
  const root = scratch();
  const real = dir(root, 'r');
  const nested = dir(real, 'n');
  const link = join(root, 'a-much-longer-name-for-the-same-folder');
  symlinkSync(real, link);
  assert.equal(matched(real, [folder('app', link)]), 'app');
  assert.equal(matched(link, [folder('app', real)]), 'app');
  const folders = [folder('app', link), folder('nested', nested, { record: false })];
  assert.deepEqual(matchFolder(join(link, 'n'), folders, open), UNMATCHED);
});

test('existence is not required', () => {
  assert.equal(matched('/not-mounted/app/src', [folder('app', '/not-mounted/app')]), 'app');
});

test('worktrees: a linked worktree matches the project it came from', () => {
  const root = scratch();
  const repo = dir(root, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const worktree = join(root, 'elsewhere', 'wt');
  git('worktree', 'add', '-q', worktree);
  const src = dir(worktree, 'src');
  const folders = [folder('repo', repo)];
  assert.equal(matched(src, folders), 'repo');
  assert.equal(matched(src, [folder('repo', repo, { record: false })]), null);
  assert.equal(matched(src, [...folders, folder('wt', worktree)]), 'wt', 'a registered worktree is its own folder');

  // Another repository is not a worktree of this one.
  const other = dir(root, 'other');
  execFileSync('git', ['-C', other, 'init', '-q'], { stdio: 'ignore' });
  assert.equal(matched(other, folders), null);

  rmSync(worktree, { recursive: true });
  assert.equal(matched(src, folders), null, 'a deleted worktree cannot be resolved');
});

test('worktrees: one of a switched-off project is unmatched even under a recording parent', () => {
  const parent = scratch();
  const repo = dir(parent, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const worktree = join(parent, 'wt');
  git('worktree', 'add', '-q', worktree);
  const src = dir(worktree, 'src');
  const off = [folder('parent', parent), folder('repo', repo, { record: false })];
  assert.deepEqual(matchFolder(worktree, off, open), UNMATCHED);
  assert.deepEqual(matchFolder(src, off, open), UNMATCHED);
  assert.equal(matched(join(parent, 'plain'), off), 'parent');
  assert.equal(matched(src, [folder('parent', parent), folder('repo', repo)]), 'parent', 'the order is unchanged when it is on');
});

test('moved folder: the old path keeps matching unless another folder covers it', () => {
  const root = scratch();
  const statePath = join(root, 'folders.json');
  const from = dir(root, 'old');
  const to = join(root, 'new');
  const scan = (...locations) => captureFolders({ ...open, statePath, update: true, locations });
  scan(added('app', from));
  renameSync(from, to);
  const folders = scan(added('app', to));
  assert.deepEqual(folders[0].previous, [from]);
  assert.equal(matched(join(from, 'src'), folders), 'app');
  assert.equal(matched(join(to, 'src'), folders), 'app');
  assert.deepEqual(scan(added('app', to))[0].previous, [from], 'kept on later scans');

  const covered = scan(added('app', to), added('other', from));
  assert.equal(matched(join(from, 'src'), covered), 'other');

  scan();
  assert.deepEqual(scan(added('app', to))[0].previous, [], 'an unregistered key loses its history');
});

test('moved folder: no history while the old path still exists or its parent is missing', () => {
  const root = scratch();
  const still = dir(root, 'still');
  const volume = join(root, 'volume');
  const gone = join(volume, 'app');
  const to = dir(root, 'to');
  const run = (first) => {
    const statePath = join(scratch(), 'folders.json');
    const scan = (path) => captureFolders({ ...open, statePath, update: true, locations: [added('app', path)] })[0].previous;
    scan(first);
    return () => scan(to);
  };
  assert.deepEqual(run(still)(), []);
  const rescan = run(gone);
  assert.deepEqual(rescan(), []);
  mkdirSync(volume);
  assert.deepEqual(rescan(), [gone], 'decided once the parent is there to look in');
});

test('several folders: steps may run in any recording folder or the start directory', () => {
  const folders = [folder('app', '/a/app', { previous: ['/a/old'] }), folder('lib', '/a/lib'), folder('off', '/a/off', { record: false })];
  const roots = allowedRoots(folders, '/wt/app');
  const allowed = (cwd) => roots.some((r) => isInside(cwd, r));
  for (const cwd of ['/a/app/x', '/a/old', '/a/lib', '/wt/app/src']) assert.equal(allowed(cwd), true, cwd);
  for (const cwd of ['/a/off', '/a/library', '/wt', '/elsewhere']) assert.equal(allowed(cwd), false, cwd);
});

test('children: a subagent follows its parent, or its own directory when the parent is absent', () => {
  const folders = [folder('app', '/a/app')];
  const parent = matchFolder('/a/app', folders, open);
  assert.equal(matched('/elsewhere', folders, { ...open, parent }), 'app');
  assert.deepEqual(matchFolder('/a/app', folders, { ...open, parent: UNMATCHED }), UNMATCHED);
  assert.equal(matched('/a/app/sub', folders, { ...open, parent: null }), 'app');
});

test('unmatched: the decision carries nothing about the session', () => {
  assert.deepEqual(matchFolder('/private-project/x', [folder('app', '/a/app')], open), UNMATCHED);
});

test('hub runs are denied even when the folder around them is registered', () => {
  const folders = [folder('hub', dirname(STATE_DIR)), folder('home', '/h')];
  const denied = { code: 'hub-run', folder: null };
  assert.deepEqual(matchFolder(STATE_DIR, folders, open), denied);
  // The run folder is deleted afterwards, and the agent may have logged its real path.
  assert.deepEqual(matchFolder(join(realpathSync(STATE_DIR), 'agent-runs', 'gone'), folders, open), denied);
  assert.equal(matched(join(dirname(STATE_DIR), 'src'), folders), 'hub');
  assert.deepEqual(matchFolder('/h/Library/Application Support/MetaSkillsHelper/runs/r1/cwd', folders, open), denied);
  assert.equal(matched('/h/MetaSkillsHelper/docs', folders), 'home');
});

test('temporary directories are denied by default, and a folder registered in one cannot record', () => {
  const folders = [folder('all', '/')];
  for (const root of TEMP_ROOTS) assert.deepEqual(matchFolder(join(root, 'x'), folders), { code: 'temporary', folder: null }, root);
  for (const root of ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders']) assert.ok(TEMP_ROOTS.includes(root), root);
  assert.equal(matched('/tmpfiles', folders, {}), 'all');
  const [f] = captureFolders({ locations: [added('t', '/tmp/t')], statePath: join(scratch(), 'folders.json') });
  assert.deepEqual([f.record, f.defaultOn, f.temporary], [false, true, true]);
});

test('foldersHash changes with a path, a switch, a history or a folder, not with order', () => {
  const a = folder('a', '/a/a');
  const b = folder('b', '/a/b');
  const hash = foldersHash([a, b]);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(foldersHash([b, a]), hash);
  for (const changed of [[a], [a, { ...b, path: '/a/c' }], [a, { ...b, record: false }], [a, { ...b, previous: ['/a/z'] }]]) {
    assert.notEqual(foldersHash(changed), hash);
  }
});
