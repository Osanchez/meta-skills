/** The domain layout: where skills, evals and support files are, and choosing such a library. */
import { DOMAIN_LIBRARY, DOMAIN_SKILLS, DOMAIN_ORIGIN, createDomainLibrary, git, skillMd, writeFiles } from './helpers/domain-library.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const roots = await import('../lib/roots.mjs');
const paths = await import('../lib/paths.mjs');
const locator = await import('../lib/skill-locator.mjs');
const { ensureSupport, saveEvals } = await import('../lib/library-support.mjs');
const { setLibraryRoot, inspectLibrary, describeLibraryRoot, saveLastDomain, LibraryRootError } = await import('../lib/library-root.mjs');

const { APP_ROOT, STATE_DIR, SUPPORT_ROOT, AI_SHARED_DIR, LIVE_SKILLS_DIR, LIBRARY_SETTINGS_PATH } = roots;
const inLibrary = (...p) => join(DOMAIN_LIBRARY, ...p);
const settings = () => JSON.parse(readFileSync(LIBRARY_SETTINGS_PATH, 'utf8'));

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ms-layout-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file under `dir`, .git included, as { path: content }. */
function snapshot(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort()
    .map((p) => [p, readFileSync(p, 'base64')]));
}

/** Put a second `compare-options` in the other domain for one test. */
function addClash(t) {
  const dir = inLibrary('game-development', 'skills', 'compare-options');
  writeFiles(dir, { 'SKILL.md': skillMd('compare-options') });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(args, env = {}) {
  const { NODE_TEST_CONTEXT, ...rest } = process.env;
  const r = spawnSync(process.execPath, [join(APP_ROOT, 'cli.mjs'), ...args], { encoding: 'utf8', env: { ...rest, ...env } });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

const refusal = (status, code, text = /./) => (e) => {
  assert.ok(e instanceof LibraryRootError, String(e));
  assert.deepEqual([e.status, e.code], [status, code]);
  assert.match(e.message, text);
  return true;
};

test('the layout is detected, and support files move to a private folder named after the library', () => {
  assert.equal(roots.LIBRARY_LAYOUT, 'domain');
  assert.equal(roots.LIBRARY_ROOT, DOMAIN_LIBRARY);
  assert.match(SUPPORT_ROOT.slice(STATE_DIR.length + 1), /^libraries\/domain-library-[0-9a-f]{8}$/);
  assert.equal(AI_SHARED_DIR, join(SUPPORT_ROOT, '.ai-shared'));
  assert.equal(paths.SKILLS_DIR, LIVE_SKILLS_DIR);
  for (const p of [paths.PROBES_DIR, paths.SENSITIVE_PATHS_YAML, paths.FORBIDDEN_STRINGS_PATH, paths.SKILL_CLASSIFICATION_PATH]) {
    assert.ok(p.startsWith(AI_SHARED_DIR), p);
  }
});

test('detectLayout: dot folders, node_modules and symlinks are no domain; .ai-shared wins', (t) => {
  const dir = tempDir(t);
  assert.equal(roots.detectLayout(dir), null);
  assert.equal(roots.detectLayout(join(dir, 'gone')), null);
  for (const d of ['.hidden', 'node_modules', 'Upper']) writeFiles(dir, { [`${d}/skills/one-skill/SKILL.md`]: 'x' });
  mkdirSync(join(dir, 'empty', 'skills', 'no-definition'), { recursive: true });
  symlinkSync(inLibrary('general'), join(dir, 'linked'));
  mkdirSync(join(dir, 'half'));
  symlinkSync(inLibrary('general', 'skills'), join(dir, 'half', 'skills'));
  assert.equal(roots.detectLayout(dir), null);
  writeFiles(dir, { 'tools/skills/one-skill/SKILL.md': 'x' });
  assert.equal(roots.detectLayout(dir), 'domain');
  mkdirSync(join(dir, '.ai-shared'));
  assert.equal(roots.detectLayout(dir), 'ai-shared');
  assert.equal(roots.supportRootFor(dir, 'ai-shared'), dir);
});

test('skills are found in both domains, with evals in the support folder', () => {
  assert.deepEqual(locator.listSkills(), DOMAIN_SKILLS.map(({ name, domain }) => (
    { name, dir: inLibrary(domain, 'skills', name), domain, clash: null })));
  for (const { name, domain } of DOMAIN_SKILLS) {
    const dir = inLibrary(domain, 'skills', name);
    assert.equal(locator.skillDir(name), dir);
    assert.equal(locator.skillRelDir(name), `${domain}/skills/${name}`);
    assert.equal(locator.evalDir(name), join(LIVE_SKILLS_DIR, name));
    assert.equal(locator.evalDirFor(dir), join(LIVE_SKILLS_DIR, name));
    assert.equal(locator.evalDirFor(realpathSync(dir)), join(LIVE_SKILLS_DIR, name));
    assert.equal(locator.packageFileBase(name, 'references/notes.md'), dir);
    for (const p of ['tests', 'tests/a.md', './tests/a.md', 'eval-contract.md']) {
      assert.equal(locator.packageFileBase(name, p), join(LIVE_SKILLS_DIR, name), p);
    }
    for (const p of ['tests/../SKILL.md', 'references/eval-contract.md', 'testsuite.md']) {
      assert.equal(locator.packageFileBase(name, p), dir, p);
    }
  }
});

test('names that are no skill, or no name, resolve to null', () => {
  for (const name of ['no-such-skill', '', '.', '..', '../general', 'skills/compare-options', undefined]) {
    assert.equal(locator.skillDir(name), null, String(name));
  }
  assert.equal(locator.skillRelDir('no-such-skill'), null);
});

test('a skill added on disk is seen on the next read, and a symlinked one is ignored', (t) => {
  const added = inLibrary('general', 'skills', 'added-later');
  const linked = inLibrary('general', 'skills', 'linked-skill');
  t.after(() => { rmSync(added, { recursive: true, force: true }); rmSync(linked, { force: true }); });
  assert.equal(locator.skillDir('added-later'), null);
  writeFiles(added, { 'SKILL.md': skillMd('added-later') });
  symlinkSync(added, linked);
  assert.equal(locator.skillDir('added-later'), added);
  assert.equal(locator.skillDir('linked-skill'), null);
});

test('any other skills folder stays flat, and keeps evals beside the skill', (t) => {
  const staged = tempDir(t);
  writeFiles(staged, { 'compare-options/SKILL.md': 'x', 'not-a-skill/notes.md': 'x' });
  const dir = join(staged, 'compare-options');
  assert.deepEqual(locator.listSkills(staged), [{ name: 'compare-options', dir, domain: null, clash: null }]);
  assert.equal(locator.skillDir('compare-options', staged), dir);
  assert.equal(locator.skillDir('trace-frames', staged), null, 'never falls back to the live library');
  assert.equal(locator.evalDir('compare-options', staged), dir);
  assert.equal(locator.evalDirFor(dir), dir);
  assert.deepEqual(locator.listSkills(join(staged, 'gone')), []);
  // The same through the env override a staged Tier-3 run uses.
  assert.equal(cli(['skill:path', 'compare-options'], { METASKILLS_SKILLS_DIR: staged }).out, dir);
  assert.equal(cli(['skill:path', 'trace-frames'], { METASKILLS_SKILLS_DIR: staged }).status, 1);
  assert.notEqual(cli(['skill:path', 'trace-frames'], { METASKILLS_SKILLS_DIR: 'relative' }).status, 0);
});

test('one name in two domains: reads use the first domain, and acting on it is refused', (t) => {
  locator.assertNoClash('compare-options');
  const other = addClash(t);
  const dir = inLibrary('general', 'skills', 'compare-options');
  const [found] = locator.listSkills();
  assert.deepEqual(found, { name: 'compare-options', dir: other, domain: 'game-development', clash: ['game-development', 'general'] });
  assert.equal(locator.listSkills().length, DOMAIN_SKILLS.length);
  assert.equal(locator.skillDir('compare-options'), other);
  assert.throws(() => locator.assertNoClash('compare-options'),
    (e) => e instanceof locator.SkillClashError && e.message.includes(dir) && e.message.includes(other));
  locator.assertNoClash('trace-frames');
  assert.deepEqual(inspectLibrary(DOMAIN_LIBRARY).clashes, [{ name: 'compare-options', domains: ['game-development', 'general'] }]);
});

test('the starters are found apart from the library, with their evals beside them', () => {
  assert.equal(locator.listBuiltins().length, 4);
  const dir = locator.builtinSkillDir('write-skill-contract');
  assert.ok(existsSync(join(dir, 'SKILL.md')));
  assert.equal(locator.evalDirFor(dir), dir);
  assert.equal(locator.skillDir('write-skill-contract'), null);
  assert.equal(locator.builtinSkillDir('compare-options'), null);
});

test('ensureSupport makes the folder without the starters, once, and never overwrites', (t) => {
  t.after(() => rmSync(SUPPORT_ROOT, { recursive: true, force: true }));
  rmSync(SUPPORT_ROOT, { recursive: true, force: true });
  assert.equal(ensureSupport({ layout: 'ai-shared' }), false);
  assert.equal(existsSync(SUPPORT_ROOT), false);

  assert.equal(ensureSupport(), true);
  assert.deepEqual(readdirSync(LIVE_SKILLS_DIR), []);
  const catalog = JSON.parse(readFileSync(paths.SKILL_CLASSIFICATION_PATH, 'utf8'));
  assert.deepEqual(catalog.skills, {});
  assert.ok(catalog.meta.types.action, 'the catalog explains itself as the template does');
  assert.ok(existsSync(join(AI_SHARED_DIR, 'context', 'repos.yaml')));
  assert.deepEqual(readdirSync(SUPPORT_ROOT).sort(), ['.ai-shared', 'library.json'], 'no temporary folder left');
  const record = JSON.parse(readFileSync(join(SUPPORT_ROOT, 'library.json'), 'utf8'));
  assert.deepEqual([record.root, record.origin], [DOMAIN_LIBRARY, DOMAIN_ORIGIN]);
  assert.ok(Date.parse(record.createdAt));

  writeFileSync(join(AI_SHARED_DIR, 'context', 'repos.yaml'), 'mine\n');
  assert.equal(ensureSupport(), false);
  assert.equal(readFileSync(join(AI_SHARED_DIR, 'context', 'repos.yaml'), 'utf8'), 'mine\n');
});

test('library.json never keeps a credential from the remote address', (t) => {
  const { dir } = createDomainLibrary(join(tempDir(t), 'token-library'));
  git(dir, 'remote', 'set-url', 'origin', 'https://user:not-a-real-token@example.test/org/repo.git');
  ensureSupport({ root: dir, layout: 'domain' });
  const record = readFileSync(join(roots.supportRootFor(dir, 'domain'), 'library.json'), 'utf8');
  assert.equal(JSON.parse(record).origin, 'https://example.test/org/repo.git');
});

test('saveEvals keeps what it replaces, and only takes the contract and tests', (t) => {
  t.after(() => rmSync(SUPPORT_ROOT, { recursive: true, force: true }));
  ensureSupport();
  const staged = tempDir(t);
  const dest = locator.evalDir('trace-frames');
  const history = join(LIVE_SKILLS_DIR, '.history', 'trace-frames');

  writeFiles(staged, { 'SKILL.md': 'x' });
  assert.equal(saveEvals('trace-frames', staged), null);
  writeFiles(staged, { 'eval-contract.md': 'one', 'tests/a.md': 'a' });
  assert.equal(saveEvals('trace-frames', staged), dest);
  assert.deepEqual(readdirSync(dest).sort(), ['eval-contract.md', 'tests']);
  assert.deepEqual(readdirSync(history), [], 'nothing was replaced');

  rmSync(join(staged, 'tests'), { recursive: true });
  writeFiles(staged, { 'eval-contract.md': 'two' });
  saveEvals('trace-frames', staged);
  assert.deepEqual(readdirSync(dest), ['eval-contract.md']);
  assert.equal(readFileSync(join(dest, 'eval-contract.md'), 'utf8'), 'two');
  const [kept, ...more] = readdirSync(history);
  assert.deepEqual(more, []);
  assert.match(kept, /^\d{4}-\d\d-\d\dT/);
  assert.equal(readFileSync(join(history, kept, 'eval-contract.md'), 'utf8'), 'one');
  assert.equal(readFileSync(join(history, kept, 'tests', 'a.md'), 'utf8'), 'a');

  assert.throws(() => saveEvals('../outside', staged), /not a skill name/);
  assert.ok(!locator.listSkills().some((s) => s.name.startsWith('.')));
  assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain'), '');
});

test('setting a domain library stores it absolute and changes no byte in it', (t) => {
  const { dir } = createDomainLibrary(join(tempDir(t), 'picked-library'));
  // A file whose timestamp no longer matches the index: a plain `git status` would rewrite the index.
  writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md')));
  const before = snapshot(dir);
  setLibraryRoot('~/picked-library', { home: join(dir, '..') });
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(settings(), { root: dir, lastDomain: null });
  assert.ok(existsSync(join(roots.supportRootFor(dir, 'domain'), '.ai-shared', 'context')));

  saveLastDomain('general');
  setLibraryRoot(dir);
  assert.deepEqual(settings(), { root: dir, lastDomain: 'general' }, 'kept for the same library');
  assert.throws(() => saveLastDomain('../general'), LibraryRootError);
  setLibraryRoot(DOMAIN_LIBRARY);
  assert.equal(settings().lastDomain, null, 'dropped with the library it belonged to');
});

test('each refusal has its code, and writes nothing', (t) => {
  const dir = tempDir(t);
  setLibraryRoot('');
  const saved = settings();
  const before = snapshot(DOMAIN_LIBRARY);
  const top = realpathSync(DOMAIN_LIBRARY);
  assert.throws(() => setLibraryRoot('relative/path'), refusal(400, 'not-absolute'));
  assert.throws(() => setLibraryRoot(join(dir, 'gone')), refusal(404, 'missing'));
  assert.throws(() => setLibraryRoot(dir), refusal(422, 'no-library'));
  assert.throws(() => setLibraryRoot(DOMAIN_LIBRARY, { init: true }), refusal(409, 'has-skills'));
  for (const [path, init] of [['general', false], ['general/skills', true], ['new-folder/deeper', true]]) {
    assert.throws(() => setLibraryRoot(inLibrary(path), { init }),
      (e) => refusal(422, 'inside-repo')(e) && e.message.endsWith(`Pick the repository root: ${top}`), path);
  }
  assert.deepEqual(settings(), saved);
  assert.deepEqual(snapshot(DOMAIN_LIBRARY), before);
  assert.deepEqual(readdirSync(dir), []);
});

/** Refused with and without init, nothing created, and inspect agrees that Create is not on offer. */
function refusesCreate(dir, check) {
  const saved = existsSync(LIBRARY_SETTINGS_PATH) ? settings() : null;
  for (const init of [false, true]) assert.throws(() => setLibraryRoot(dir, { init }), check, `${dir} init=${init}`);
  assert.equal(inspectLibrary(dir).canCreate, false, dir);
  assert.equal(existsSync(join(dir, '.ai-shared')), false, dir);
  assert.deepEqual(existsSync(LIBRARY_SETTINGS_PATH) ? settings() : null, saved);
}

test('a library is only created in a new or empty folder', (t) => {
  const dir = tempDir(t);
  const fresh = join(dir, 'fresh');
  writeFiles(fresh, { '.gitignore': 'mine\n', 'README.md': 'mine\n', 'LICENSE.txt': 'x', '.DS_Store': 'x' });
  git(fresh, 'init', '-q');
  assert.equal(inspectLibrary(fresh).canCreate, true);
  assert.throws(() => setLibraryRoot(fresh), (e) => refusal(422, 'no-library')(e) && e.canCreate);
  setLibraryRoot(fresh, { init: true });
  assert.equal(readFileSync(join(fresh, 'README.md'), 'utf8'), 'mine\n');
  assert.deepEqual([inspectLibrary(fresh).layout, inspectLibrary(fresh).canCreate], ['ai-shared', false]);
  assert.equal(inspectLibrary(join(dir, 'new', 'deeper')).canCreate, true);
  setLibraryRoot(join(dir, 'new', 'deeper'), { init: true });

  const text = /Pick an empty folder, or one that already holds skills/;
  for (const [name, file] of [['code', 'index.js'], ['hidden', '.env.example'], ['docs', 'README-files/a.md']]) {
    writeFiles(join(dir, name), { [file]: 'x' });
    refusesCreate(join(dir, name), refusal(422, 'not-empty', text));
  }
  writeFiles(dir, { 'mono/assets/general/skills/one-skill/SKILL.md': 'x' });
  refusesCreate(join(dir, 'mono'), refusal(422, 'not-empty', text));
});

test('no library is created below another one, git repo or not', (t) => {
  const dir = tempDir(t);
  for (const lib of ['plain', 'mono/assets']) writeFiles(dir, { [`${lib}/general/skills/one-skill/SKILL.md`]: 'x' });
  git(join(dir, 'mono'), 'init', '-q');
  writeFiles(dir, { 'flat/.ai-shared/skills/one-skill/SKILL.md': 'x' });
  mkdirSync(join(dir, 'plain', 'nested'));
  git(join(dir, 'plain', 'nested'), 'init', '-q'); // its own git repo is no way out
  mkdirSync(join(dir, 'flat', 'empty'));
  for (const [path, lib] of [['plain/general', 'plain'], ['plain/nested', 'plain'], ['mono/assets/general', 'mono/assets'], ['flat/empty', 'flat']]) {
    refusesCreate(join(dir, path), (e) => refusal(422, 'inside-repo')(e) && e.message.endsWith(`: ${join(dir, lib)}`));
  }
});

test('a folder the hub can not write to is a plain refusal', { skip: process.getuid?.() === 0 && 'root can write anywhere' }, (t) => {
  const dir = tempDir(t);
  chmodSync(dir, 0o555);
  refusesCreate(dir, refusal(403, 'not-writable', /can't write to/));
  assert.throws(() => setLibraryRoot(join(dir, 'new'), { init: true }), refusal(403, 'not-writable'));
});

test('inspectLibrary reports domains, support folder and git state', (t) => {
  const { dir } = createDomainLibrary(join(tempDir(t), 'seen-library'));
  const lib = inspectLibrary(dir);
  assert.deepEqual([lib.layout, lib.hasLibrary, lib.skills, lib.clashes], ['domain', true, 3, []]);
  assert.deepEqual(lib.domains, [{ name: 'game-development', skills: 1 }, { name: 'general', skills: 2 }]);
  assert.equal(lib.supportDir, roots.supportRootFor(dir, 'domain'));
  assert.deepEqual(lib.gitState, { branch: 'main', dirty: false, ahead: 0, behind: 0 });

  git(dir, 'commit', '-q', '--allow-empty', '-m', 'local only');
  writeFileSync(join(dir, 'new.txt'), 'x');
  assert.deepEqual(inspectLibrary(dir).gitState, { branch: 'main', dirty: true, ahead: 1, behind: 0 });
  git(dir, 'checkout', '-q', '--detach');
  assert.deepEqual(inspectLibrary(dir).gitState, { branch: null, dirty: true, ahead: null, behind: null });

  const none = inspectLibrary(join(dir, 'gone'));
  assert.deepEqual([none.exists, none.layout, none.supportDir, none.domains], [false, null, null, []]);
  assert.deepEqual(none.gitState, { branch: null, dirty: null, ahead: null, behind: null });
});

test('a saved folder that is gone is named, not silently replaced', (t) => {
  const { dir } = createDomainLibrary(join(tempDir(t), 'lost-library'));
  setLibraryRoot(dir);
  assert.equal(describeLibraryRoot({ env: {} }).missingRoot, null);
  rmSync(dir, { recursive: true });
  assert.equal(describeLibraryRoot({ env: {} }).missingRoot, dir);
  assert.equal(describeLibraryRoot().missingRoot, null, 'the env override is in charge');
});

test('the cli verbs: skill:path, library:path --support, library:set and eval', (t) => {
  t.after(() => rmSync(SUPPORT_ROOT, { recursive: true, force: true }));
  rmSync(SUPPORT_ROOT, { recursive: true, force: true });
  assert.equal(cli(['library:path', '--support']).out, SUPPORT_ROOT);
  assert.ok(existsSync(AI_SHARED_DIR), 'any verb creates the support folder first');
  assert.equal(cli(['library:path']).out, DOMAIN_LIBRARY);
  assert.equal(cli(['library:path', '--app']).out, APP_ROOT);
  assert.equal(cli(['skill:path', 'trace-frames']).out, inLibrary('game-development', 'skills', 'trace-frames'));
  assert.equal(cli(['skill:path', 'trace-frames', '--evals']).out, join(LIVE_SKILLS_DIR, 'trace-frames'));
  assert.equal(cli(['skill:path', 'write-skill-contract', '--evals']).out, locator.builtinSkillDir('write-skill-contract'));
  assert.equal(cli(['skill:path', 'no-such-skill']).status, 1);
  assert.equal(cli(['skill:path']).status, 2);

  assert.equal(cli(['library:set']).status, 2);
  const refused = cli(['library:set', inLibrary('general')]);
  assert.equal(refused.status, 1);
  assert.match(refused.err, /^.*Pick the repository root: .*$/);
  const { dir } = createDomainLibrary(join(tempDir(t), 'cli-library'));
  const set = cli(['library:set', dir], { METASKILLS_LIBRARY_ROOT: '' });
  assert.equal(set.status, 0, set.err);
  assert.match(set.out, /3 skill\(s\) by domain: game-development 1, general 2/);
  assert.equal(settings().root, dir);
  assert.equal(cli(['library:path'], { METASKILLS_LIBRARY_ROOT: '' }).out, dir, 'used from the next start');

  const report = cli(['eval']);
  assert.equal(report.status, 0, report.err);
  for (const { name } of DOMAIN_SKILLS) assert.match(report.out, new RegExp(`^${name} `, 'm'));
  assert.match(cli(['eval', 'no-such-skill']).err, new RegExp(`in ${DOMAIN_LIBRARY}$`));
});

test('an ai-shared library keeps its own support files and has no separate starters', (t) => {
  const dir = join(tempDir(t), 'flat-library');
  setLibraryRoot(dir, { init: true });
  const lib = inspectLibrary(dir);
  assert.deepEqual([lib.layout, lib.skills, lib.domains, lib.supportDir], ['ai-shared', 4, [], null]);
  const env = { METASKILLS_LIBRARY_ROOT: dir };
  const live = join(dir, '.ai-shared', 'skills', 'write-skill-contract');
  assert.equal(cli(['library:path', '--support'], env).out, dir);
  assert.equal(cli(['skill:path', 'write-skill-contract'], env).out, live);
  assert.equal(cli(['skill:path', 'write-skill-contract', '--evals'], env).out, live);
  assert.equal(existsSync(roots.supportRootFor(dir, 'domain')), false);
  const probe = `import('${join(APP_ROOT, 'lib', 'skill-locator.mjs')}').then((l) => console.log(JSON.stringify([l.skillRelDir('any-name'), l.listBuiltins(), l.listSkills().length])))`;
  const r = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', env: { ...process.env, ...env, METASKILLS_SKILLS_DIR: '' } });
  assert.deepEqual(JSON.parse(r.stdout), ['.ai-shared/skills/any-name', [], 4], r.stderr);
});

test('the fixture passes the collection checks a public library runs on itself', () => {
  const r = spawnSync('python3', ['-B', '-m', 'unittest', 'discover', '-s', 'tests'], { cwd: DOMAIN_LIBRARY, encoding: 'utf8' });
  assert.equal(r.status, 0, r.error?.message ?? r.stderr);
});
