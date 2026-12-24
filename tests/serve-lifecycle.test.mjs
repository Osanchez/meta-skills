/**
 * `serve` start and stop, against a throwaway copy of the hub: the real one would build web/dist and
 * could install packages in this checkout. The copy's UI is a stub `vite` package that npm links from
 * a local folder, so the real `npm ci` runs without a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HAS_NPM = existsSync(join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
const BUILD_OK = "import { mkdirSync, writeFileSync } from 'node:fs';\n"
  + "mkdirSync('../dist', { recursive: true });\nwriteFileSync('../dist/index.html', '<title>stub ui</title>');\n";
const BUILD_HANGS = "import { writeFileSync } from 'node:fs';\n"
  + "writeFileSync('build.pid', String(process.pid));\nsetInterval(() => {}, 1000);\n";

const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2));

/** A copy of the hub's code with a stub UI: `vite` puts Vite in place, `installedLock` the file npm writes last. */
function hubCopy(t, { vite = true, installedLock = true, build = BUILD_OK } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ms-serve-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skip = new Set(['node_modules', 'web', 'state', 'library', 'personal', 'tests', 'package-lock.json']);
  for (const name of readdirSync(ROOT)) {
    if (!skip.has(name) && !name.startsWith('.')) cpSync(join(ROOT, name), join(dir, name), { recursive: true });
  }
  mkdirSync(join(dir, 'web'));
  for (const name of readdirSync(join(ROOT, 'web'))) {
    if (name !== 'app' && name !== 'dist') cpSync(join(ROOT, 'web', name), join(dir, 'web', name), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));

  const app = join(dir, 'web', 'app');
  mkdirSync(join(app, 'src'), { recursive: true });
  mkdirSync(join(app, 'node_modules'));
  const writeVite = (at) => {
    mkdirSync(join(at, 'bin'), { recursive: true });
    json(join(at, 'package.json'), { name: 'vite', version: '1.0.0', type: 'module' });
    writeFileSync(join(at, 'bin', 'vite.js'), build);
  };
  writeVite(join(app, 'stub-vite'));
  if (vite) writeVite(join(app, 'node_modules', 'vite'));
  if (installedLock) json(join(app, 'node_modules', '.package-lock.json'), {});
  json(join(app, 'package.json'), { name: 'stub-ui', version: '1.0.0', dependencies: { vite: 'file:stub-vite' } });
  json(join(app, 'package-lock.json'), {
    name: 'stub-ui', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'stub-ui', version: '1.0.0', dependencies: { vite: 'file:stub-vite' } },
      'node_modules/vite': { resolved: 'stub-vite', link: true },
      'stub-vite': { name: 'vite', version: '1.0.0' },
    },
  });
  return dir;
}

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}

async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Start `serve` in the copy, with the suite's isolated state and HOME, and never installing hooks. */
async function serve(t, dir, env = {}) {
  const port = await freePort();
  const base = { ...process.env };
  for (const k of ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'METASKILLS_AUTH_TOKEN',
    'METASKILLS_IN_CONTAINER', 'METASKILLS_BIND_HOST', 'NODE_ENV']) delete base[k];
  const child = spawn(process.execPath, ['cli.mjs', 'serve'], {
    cwd: dir,
    env: {
      ...base,
      METASKILLS_CAPTURE_AUTOINSTALL: '0',
      METASKILLS_STATE_DIR: join(dir, 'state'),
      METASKILLS_ENV_FILE: join(dir, 'secrets.env'),
      METASKILLS_PORT: String(port),
      npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
      npm_config_cache: join(dir, 'npm-cache'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const hub = { child, port, output: '' };
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { hub.output += d; });
  const exited = once(child, 'exit');
  t.after(() => { child.kill('SIGKILL'); });
  hub.ready = () => until(() => {
    if (child.exitCode !== null) throw new Error(`serve exited early:\n${hub.output}`);
    return hub.output.includes('command center: http');
  }, 'the server to listen');
  hub.stop = async (signal) => {
    const started = Date.now();
    child.kill(signal);
    const late = setTimeout(() => child.kill('SIGKILL'), 8000);
    const [code, by] = await exited;
    clearTimeout(late);
    return { code, by, ms: Date.now() - started };
  };
  return hub;
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} stops the server with exit 0 within 5 s, even with a request that never ends`, async (t) => {
    const hub = await serve(t, hubCopy(t));
    await hub.ready();
    assert.equal((await fetch(`http://127.0.0.1:${hub.port}/`)).status, 200, 'the UI is served');
    const socket = connect(hub.port, '127.0.0.1');
    socket.on('error', () => {});
    t.after(() => socket.destroy());
    await once(socket, 'connect');
    socket.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n'); // headers never finished
    await new Promise((r) => setTimeout(r, 100));

    const { code, by, ms } = await hub.stop(signal);
    assert.deepEqual({ code, by }, { code: 0, by: null });
    assert.ok(ms < 5000, `took ${ms} ms`);
  });
}

test('SIGTERM during the UI build exits 0 at once and stops the build', async (t) => {
  const dir = hubCopy(t, { build: BUILD_HANGS });
  const hub = await serve(t, dir);
  const pidFile = join(dir, 'web', 'app', 'build.pid');
  const pid = Number(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8'), 'the build to start'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } });

  const { code, by, ms } = await hub.stop('SIGTERM');
  assert.deepEqual({ code, by }, { code: 0, by: null });
  assert.ok(ms < 5000, `took ${ms} ms`);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the build to stop', 3000);
});

for (const [what, state] of [
  ['Vite is missing, although node_modules exists', { vite: false }],
  ['an earlier install was interrupted: Vite is there, npm\'s own lock file is not', { installedLock: false }],
]) {
  test(`UI dependencies are installed with npm ci when ${what}`, { skip: HAS_NPM ? false : 'no npm next to this node' }, async (t) => {
    const dir = hubCopy(t, state);
    const app = join(dir, 'web', 'app');
    // `npm ci` empties node_modules first; `npm install` would leave this file alone.
    mkdirSync(join(app, 'node_modules', 'leftover'));
    writeFileSync(join(app, 'node_modules', 'leftover', 'x.js'), '');
    const lock = readFileSync(join(app, 'package-lock.json'), 'utf8');

    const hub = await serve(t, dir);
    await hub.ready();
    assert.ok(existsSync(join(app, 'node_modules', 'vite', 'bin', 'vite.js')), hub.output);
    assert.ok(existsSync(join(app, 'node_modules', '.package-lock.json')), 'the next start will not install again');
    assert.equal(existsSync(join(app, 'node_modules', 'leftover')), false, 'a clean install');
    assert.equal(readFileSync(join(app, 'package-lock.json'), 'utf8'), lock, 'lockfile untouched');
    const res = await fetch(`http://127.0.0.1:${hub.port}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /stub ui/);
    await hub.stop('SIGTERM');
  });
}

test('npm ci and the UI build never see the saved keys or the rest of the hub\'s environment',
  { skip: HAS_NPM ? false : 'no npm next to this node' }, async (t) => {
    const writeNames = (file) => `import { writeFileSync as write } from 'node:fs';\n`
      + `write('${file}', JSON.stringify(Object.keys(process.env)));\n`;
    const dir = hubCopy(t, { vite: false, build: writeNames('build-env.json') + BUILD_OK });
    const app = join(dir, 'web', 'app');
    writeFileSync(join(app, 'postinstall.mjs'), writeNames('install-env.json'));
    const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
    json(join(app, 'package.json'), { ...pkg, scripts: { postinstall: 'node postinstall.mjs' } });
    writeFileSync(join(dir, 'secrets.env'), 'GEMINI_API_KEY=TESTONLYsaved\n');

    const hub = await serve(t, dir, {
      ANTHROPIC_API_KEY: 'TESTONLYenv', METASKILLS_HELPER_TOKEN: 'TESTONLYhelper', AWS_SECRET_ACCESS_KEY: 'TESTONLYaws',
      LC_ALL: 'C', NODE_EXTRA_CA_CERTS: '', https_proxy: '', NO_PROXY: '*',
    });
    await hub.ready();
    const names = (file) => JSON.parse(readFileSync(join(app, file), 'utf8'));
    const build = names('build-env.json');
    const allowed = /^(PATH|HOME|TMPDIR|LANG|LC_\w+|NODE_EXTRA_CA_CERTS|https_proxy|NO_PROXY|npm_config_\w+)$/;
    // macOS adds the __CF name to every process itself.
    assert.deepEqual(build.filter((n) => !allowed.test(n) && n !== '__CF_USER_TEXT_ENCODING'), []);
    for (const n of ['PATH', 'HOME', 'LC_ALL', 'NODE_EXTRA_CA_CERTS', 'https_proxy', 'NO_PROXY', 'npm_config_offline']) {
      assert.ok(build.includes(n), `${n} is passed on`);
    }
    assert.deepEqual(names('install-env.json').filter((n) => /_API_KEY$|TOKEN|SECRET|^METASKILLS_/.test(n)), []);
    await hub.stop('SIGTERM');
  });

test('a key saved in Settings is still set after a restart with the same environment, and is never printed', async (t) => {
  const dir = hubCopy(t);
  const fake = 'sk-ant-api03-TESTONLYsaved1111';
  // The environment a container is restarted with: whatever it was created with, here an older key.
  const env = { METASKILLS_IN_CONTAINER: '1', ANTHROPIC_API_KEY: 'sk-ant-api03-TESTONLYolder2222' };
  const secretsOf = async (hub, path, init) => {
    const res = await fetch(`http://127.0.0.1:${hub.port}${path}`, init);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.equal(text.includes('TESTONLY'), false, 'no value in the response');
    return text;
  };

  const first = await serve(t, dir, env);
  await first.ready();
  await secretsOf(first, '/api/secrets', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ANTHROPIC_API_KEY: fake }),
  });
  await first.stop('SIGTERM');

  const second = await serve(t, dir, env);
  await second.ready();
  assert.match(await secretsOf(second, '/api/settings'), /"last4":\s*"1111"/);
  await second.stop('SIGTERM');

  const state = join(dir, 'state');
  const logged = readdirSync(state, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('');
  assert.ok(logged.includes('secrets-changed'), 'the audit log is among the files checked');
  assert.equal((first.output + second.output + logged).includes('TESTONLY'), false, 'no value printed or logged');
});
