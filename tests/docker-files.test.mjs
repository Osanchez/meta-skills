/**
 * docker-files.test.mjs — the container files: the image builds for both architectures, the macOS
 * override mounts exactly what it should, and metaskills.sh picks the right files, refuses bad settings
 * and survives macOS bash 3.2. The script runs for real against stub `docker`, `uname` and `lsof`.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { APP_ROOT } from '../lib/paths.mjs';

const read = (rel) => readFileSync(join(APP_ROOT, rel), 'utf8');
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const HELPER_DIR = 'Library/Application Support/MetaSkillsHelper';

/** The mounts the macOS override asks for, with its variables filled in: `{ source, readOnly }`. */
function overrideMounts(vars, docker) {
  const text = read('docker/docker-compose.orbstack.yaml');
  const fill = (v) => v.replaceAll('${HOME}', vars.HOME).replace(/\$\{(\w+)(?::[-?]([^}]*))?\}/g, (_, k, fallback) => vars[k] ?? fallback);
  return text.split('- type: bind').slice(1).map((m) => ({
    source: resolve(docker, fill(m.match(/source: "?([^"\n]+)"?/)[1])), readOnly: /read_only: true/.test(m),
  }));
}
/** Those mounts the way `docker compose config --format json` prints them, `&` escapes included. */
const composeJson = (mounts) => JSON.stringify({ services: { metaskills: { volumes: mounts.map((m) => ({
  type: 'bind', source: m.source, target: m.source, ...(m.readOnly ? { read_only: true } : {}), bind: { create_host_path: false },
})) } } }, null, 2).replaceAll('&', '\\u0026');

/** A throwaway checkout with stub programs first on PATH. Every stub call is a line in `calls`. */
function sandbox({ os = 'Darwin', env = {}, files = {}, helper = false, extraMounts = () => [], skills = 'dev/skills' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ms-docker-')));
  roots.push(root);
  const app = join(root, 'dev/app');
  const home = join(root, 'home');
  const bin = join(root, 'stub');
  const log = join(root, 'calls');
  for (const d of [app, home, bin, join(root, skills)]) mkdirSync(d, { recursive: true });
  cpSync(join(APP_ROOT, 'docker'), join(app, 'docker'), {
    recursive: true, filter: (p) => !p.endsWith('docker-compose.local.yaml'),
  });
  cpSync(join(APP_ROOT, 'bin'), join(app, 'bin'), { recursive: true });
  cpSync(join(APP_ROOT, 'templates'), join(app, 'templates'), { recursive: true });
  const stub = (path, body) => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub(join(bin, 'uname'), `echo ${os}`);
  // The image's content is whatever STUB_CONTENT_FILE holds; a build replaces it with STUB_NEW_CONTENT.
  stub(join(bin, 'docker'), `echo "docker $*" >> "${log}"
case "$*" in
  *"config --images"*) echo metaskills-hub:local ;;
  *"config --help"*) echo "\${STUB_CONFIG_HELP-  --no-env-resolution}" ;;
  *"config --format json"*) [ -z "$STUB_CONFIG_FAILS" ] && cat "${root}/config.json" ;;
  "image inspect"*) [ -f "${root}/content" ] && cat "${root}/content" ;;
  *" build"*) [ -n "$STUB_BUILD_FAILS" ] && exit 1; echo "$STUB_NEW_CONTENT" > "${root}/content" ;;
esac`);
  stub(join(bin, 'lsof'), 'exit "${STUB_LSOF:-1}"');
  stub(join(bin, 'open'), `echo "open $*" >> "${log}"`);
  if (helper) {
    mkdirSync(join(home, HELPER_DIR), { recursive: true });
    stub(join(home, HELPER_DIR, 'helperctl'), `echo "helperctl $1" >> "${log}"; exit "\${STUB_HELPER_RC:-0}"`);
  }
  const settings = { METASKILLS_APP_DIR: app, METASKILLS_REPOS_DIR: join(root, 'dev'), METASKILLS_LIBRARY_DIR: join(root, skills), ...env };
  writeFileSync(join(root, 'config.json'), composeJson([...overrideMounts({ ...settings, HOME: home }, join(app, 'docker')), ...extraMounts(app)]));
  writeFileSync(join(app, '.env'), Object.entries(settings).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}\n`).join(''));
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(app, rel), text);
  const run = (verb, extra = {}) => {
    writeFileSync(log, '');
    const r = spawnSync('/bin/bash', [join(app, 'docker/metaskills.sh'), verb], {
      encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ENGINE: 'docker', ...extra },
    });
    return { status: r.status, out: r.stdout, err: r.stderr, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  };
  return { root, app, home, run };
}
const composeUp = (r) => r.calls.find((c) => / up -d$/.test(c));

test('the Dockerfile picks the Node build for the target architecture and still checks its checksum', () => {
  const text = read('docker/Dockerfile');
  assert.doesNotMatch(text, /linux-(x64|arm64)/, 'no fixed architecture');
  assert.match(text, /^ARG TARGETARCH$/m);
  assert.match(text, /\$\{TARGETARCH:-\$\(dpkg --print-architecture\)\}/);
  assert.match(text, /amd64\) node_arch=x64/);
  assert.match(text, /arm64\) node_arch=arm64/);
  assert.match(text, /\*\) .*exit 1/);
  assert.match(text, /sha256sum -c -/);
});

test('the macOS override mounts exactly the intended folders with the intended modes', () => {
  const text = read('docker/docker-compose.orbstack.yaml');
  const block = text.slice(text.indexOf('\n    volumes:'), text.indexOf('\n    healthcheck:'));
  const mounts = block.split('- type: bind').slice(1).map((m) => [
    m.match(/target: "(.+)"/)[1], /read_only: true/.test(m) ? 'ro' : 'rw', /bind: [&*]existing/.test(m),
  ]);
  const app = '${METASKILLS_APP_DIR}';
  assert.deepEqual(mounts, [
    ['${METASKILLS_REPOS_DIR}', 'ro', true],
    [app, 'ro', true],
    [`${app}/state`, 'rw', true],
    [`${app}/library`, 'rw', true],
    ['${METASKILLS_LIBRARY_DIR}', 'rw', true],
    [`${app}/node_modules`, 'rw', true],
    [`${app}/web/app/node_modules`, 'rw', true],
    [`${app}/web/dist`, 'rw', true],
    ['${HOME}/.claude/projects', 'ro', true],
    ['${HOME}/.codex/sessions', 'ro', true],
  ]);
  assert.match(block, /create_host_path: false/);
  assert.match(text, /^ {4}restart: "no"$/m);
  assert.match(text, /MetaSkillsHelper\/helper\.env"\n\s+required: false/);
});

test('up on macOS adds the override and the local file last, makes the mount folders, and never the read-write repos file', () => {
  const s = sandbox({ files: { 'docker/docker-compose.local.yaml': 'services: {}\n' } });
  const r = s.run('up');
  assert.equal(r.status, 0, r.err);
  const files = [...composeUp(r).matchAll(/-f \S*\/(\S+)/g)].map((m) => m[1]);
  assert.deepEqual(files, ['docker-compose.yaml', 'docker-compose.docker.yaml', 'docker-compose.orbstack.yaml', 'docker-compose.local.yaml']);
  for (const d of ['state', '.container/node_modules', '.container/web_node_modules', '.container/dist', '.container/empty',
    'node_modules', 'web/app/node_modules', 'web/dist', 'library/.git']) {
    assert.ok(existsSync(join(s.app, d)), d);
  }
});

test('on Linux up needs none of the macOS settings, folders or files', () => {
  const s = sandbox({ os: 'Linux', env: { METASKILLS_APP_DIR: null, METASKILLS_LIBRARY_DIR: null }, helper: true });
  const r = s.run('up');
  assert.equal(r.status, 0, r.err);
  assert.match(composeUp(r), /docker-compose\.repos\.yaml/);
  assert.doesNotMatch(composeUp(r), /orbstack/);
  assert.ok(!r.calls.some((c) => c.startsWith('helperctl')));
  assert.ok(!existsSync(join(s.app, 'state')));
});

test('a missing .env does not trip the empty-array rule of bash 3.2', () => {
  const s = sandbox({ os: 'Linux' });
  execFileSync('rm', [join(s.app, '.env')]);
  for (const verb of ['config', 'db:up']) {
    const r = s.run(verb);
    assert.equal(r.status, 0, r.err);
    assert.doesNotMatch(r.err, /unbound variable/);
  }
  // Newer bash accepts a bare expansion, so also check the text.
  assert.doesNotMatch(read('docker/metaskills.sh').replaceAll('${extra[@]+"${extra[@]}"}', ''), /"\$\{extra\[@\]\}"/);
});

test('macOS stops with the setting to fix, before anything starts', () => {
  const cases = [
    [{ METASKILLS_APP_DIR: null }, /METASKILLS_APP_DIR is not set/],
    [{ METASKILLS_REPOS_DIR: '' }, /METASKILLS_REPOS_DIR is not set/],
    [{ METASKILLS_LIBRARY_DIR: null }, /METASKILLS_LIBRARY_DIR is not set/],
    [{ METASKILLS_LIBRARY_DIR: '~/skills' }, /METASKILLS_LIBRARY_DIR must be a full path/],
    [{ METASKILLS_LIBRARY_DIR: '/no/such/folder' }, /METASKILLS_LIBRARY_DIR is not a folder/],
    [{ METASKILLS_APP_DIR: tmpdir() }, /METASKILLS_APP_DIR must be this checkout/],
  ];
  for (const [env, message] of cases) {
    const r = sandbox({ env, helper: true }).run('up');
    assert.equal(r.status, 1);
    assert.match(r.err, message);
    assert.deepEqual(r.calls, []);
  }
});

test('settings are read from .env the way compose reads them, and the shell wins', () => {
  const s = sandbox({ env: { METASKILLS_PORT: '"8123"  # my port' } });
  assert.match(s.run('up').out, /127\.0\.0\.1:8123\//);
  assert.match(s.run('up', { METASKILLS_PORT: '8124' }).out, /127\.0\.0\.1:8124\//);
});

test('up starts the helper before the container and down stops it', () => {
  const s = sandbox({ helper: true });
  const up = s.run('up');
  const started = up.calls.indexOf('helperctl start');
  assert.ok(started >= 0 && started < up.calls.indexOf(composeUp(up)), up.calls.join('\n'));
  const down = s.run('down');
  assert.equal(down.status, 0, down.err);
  assert.match(down.calls[0], / down$/);
  assert.equal(down.calls.at(-1), 'helperctl stop');
});

test('a missing or failing helper never stops the hub from starting', () => {
  const missing = sandbox().run('up');
  assert.equal(missing.status, 0, missing.err);
  assert.match(missing.out, /bash helper\/install\.sh/);
  assert.ok(composeUp(missing));
  const failing = sandbox({ helper: true }).run('up', { STUB_HELPER_RC: '1' });
  assert.equal(failing.status, 0, failing.err);
  assert.match(failing.err, /helper did not start/);
  assert.ok(composeUp(failing));
});

test('down stops the helper even when the settings are broken', () => {
  const r = sandbox({ env: { METASKILLS_LIBRARY_DIR: null }, helper: true }).run('down');
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, ['helperctl stop']);
});

test('the replaced image becomes :previous only when a successful build changed it', () => {
  const s = sandbox();
  const keeps = (r) => r.calls.includes('docker tag metaskills-hub:replaced metaskills-hub:previous');
  assert.equal(keeps(s.run('up', { STUB_NEW_CONTENT: 'one' })), false, 'first build has nothing to keep');
  assert.equal(keeps(s.run('up', { STUB_NEW_CONTENT: 'one' })), false, 'unchanged');
  assert.equal(keeps(s.run('up', { STUB_NEW_CONTENT: 'two' })), true, 'changed');
  const broken = s.run('up', { STUB_BUILD_FAILS: '1' });
  assert.notEqual(broken.status, 0);
  assert.equal(keeps(broken), false);
  assert.equal(composeUp(broken), undefined, 'a failed build starts nothing');
  assert.equal(broken.calls.at(-1), 'docker rmi metaskills-hub:replaced');
});

test('config leaves env file values out', () => {
  assert.match(sandbox().run('config').calls.at(-1), / config --no-env-resolution$/);
});

test('config refuses, instead of printing keys, when compose cannot leave them out', () => {
  const r = sandbox().run('config', { STUB_CONFIG_HELP: '  --format string' });
  assert.equal(r.status, 1);
  assert.match(r.err, /--no-env-resolution/);
  assert.equal(r.calls.length, 1, 'only the help was asked for');
});

/** Sources strictly inside the source of a writable mount. */
const insideWritable = (mounts) => mounts.filter((m) => mounts.some((w) => !w.readOnly && m.source.startsWith(`${w.source}/`)));

test('no mount source sits inside a folder the container can write to', () => {
  const vars = { METASKILLS_APP_DIR: '/m/dev/app', METASKILLS_REPOS_DIR: '/m/dev', METASKILLS_LIBRARY_DIR: '/m/dev/skills', HOME: '/m/home' };
  const mounts = overrideMounts(vars, '/m/dev/app/docker');
  assert.equal(mounts.length, 10);
  assert.ok(mounts.some((m) => m.source === '/m/home/.codex/sessions' && m.readOnly));
  assert.deepEqual(insideWritable(mounts), []);
});

// The preload moves HOME, and Docker finds its compose plugin through the real one.
const dockerEnv = { PATH: process.env.PATH, DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(userInfo().homedir, '.docker') };
const compose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', env: dockerEnv });
test('the same holds in the config the real compose merges', { skip: compose.status !== 0 && 'docker compose is not installed' }, () => {
  const s = sandbox();
  const files = ['', '.docker', '.orbstack'].flatMap((f) => ['-f', join(s.app, `docker/docker-compose${f}.yaml`)]);
  const out = execFileSync('docker', ['compose', '--env-file', join(s.app, '.env'), ...files, 'config', '--format', 'json'],
    { encoding: 'utf8', env: { ...dockerEnv, HOME: s.home } });
  const mounts = JSON.parse(out).services.metaskills.volumes.map((v) => ({ source: v.source, readOnly: v.read_only === true }));
  assert.equal(mounts.length, 10);
  assert.deepEqual(insideWritable(mounts), []);
  // The script reads this output by line, so the stub's copy must keep the real layout.
  const lines = (text) => text.split('\n').filter((l) => /"source": /.test(l)).map((l) => l.trim()).sort();
  assert.deepEqual(lines(composeJson(mounts)), lines(out));
});

test('up and restart refuse a mount source that is a link, or below one in the checkout, and touch nothing', () => {
  for (const linked of ['.container', '.container/dist', 'state', 'library']) {
    const s = sandbox({ helper: true });
    assert.equal(s.run('up').status, 0);
    const moved = join(s.root, 'elsewhere');
    renameSync(join(s.app, linked), moved);
    symlinkSync(moved, join(s.app, linked));
    for (const verb of ['up', 'restart']) {
      const r = s.run(verb);
      assert.equal(r.status, 1, `${verb} with ${linked}`);
      assert.ok(r.err.includes(`${join(s.app, linked)} is a symbolic link`), r.err);
      assert.equal(r.calls.length, 1, 'only the config was read');
    }
  }
});

test('up refuses a skills folder whose contents include another mount, and a mount inside a writable one', () => {
  const cases = [
    [{ env: { METASKILLS_LIBRARY_DIR: realpathSync(tmpdir()) } }, /dev\/app is inside/],
    [{ extraMounts: (app) => [{ source: join(app, 'state/home'), readOnly: true }] }, /state\/home is inside .*state, which the hub can change/],
  ];
  for (const [options, message] of cases) {
    const r = sandbox({ helper: true, ...options }).run('up');
    assert.equal(r.status, 1);
    assert.match(r.err, message);
    assert.equal(composeUp(r), undefined);
  }
});

test('up refuses when the mounts cannot be read, and accepts a folder name compose escapes', () => {
  const unread = sandbox().run('up', { STUB_CONFIG_FAILS: '1' });
  assert.equal(unread.status, 1);
  assert.match(unread.err, /could not be checked/);
  const odd = sandbox({ skills: 'dev/skills & more' }).run('up');
  assert.equal(odd.status, 0, odd.err);
});

test('restart recreates the container on macOS, so its mounts are the checked ones', () => {
  const mac = sandbox().run('restart');
  assert.equal(mac.status, 0, mac.err);
  assert.match(mac.calls.at(-1), / up -d --no-build --force-recreate$/);
  assert.match(sandbox({ os: 'Linux' }).run('restart').calls.at(-1), / restart$/);
});

test('an old state/container is left alone and mentioned once', () => {
  const s = sandbox();
  mkdirSync(join(s.app, 'state/container/dist'), { recursive: true });
  const r = s.run('up');
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out.split('\n').filter((l) => /state\/container.*delete/.test(l)).length, 1);
  assert.ok(existsSync(join(s.app, 'state/container/dist')));
  assert.doesNotMatch(sandbox().run('up').out, /state\/container/);
});

test('macOS checks the port with lsof and opens the browser with open', () => {
  const s = sandbox({ env: { METASKILLS_PORT: '8123' } });
  assert.match(s.run('doctor').out, /port 8123 free/);
  assert.match(s.run('doctor', { STUB_LSOF: '0' }).out, /port 8123 already in use/);
  assert.deepEqual(s.run('open').calls, ['open http://127.0.0.1:8123/']);
});
