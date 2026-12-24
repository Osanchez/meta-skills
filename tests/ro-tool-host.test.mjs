/**
 * ro-tool-host.test.mjs — U6: sandbox.runArgv (no shell), the GitLog tool's hardened argv, the tool host
 * round trip (non-uid mode), and a real uid check that skips where setpriv or root is unavailable.
 * Run with: node --test --import ./tests/setup-isolated-state.mjs tests/ro-tool-host.test.mjs
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox, uidArgv } from '../bench/agent/sandbox.mjs';
import { buildGitLogArgv, createGitLogTool, gitLogEnv } from '../bench/agent/ro-tool-host.mjs';
import { makeExecutor } from '../lib/explore.mjs';

let dir; let repo;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-rohost-'));
  repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.js'), 'one\ntwo\n');
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'first commit');
  writeFileSync(join(repo, 'src', 'b.js'), 'x\n');
  git('add', '.');
  git('commit', '-q', '-m', 'second commit');
});
after(() => rmSync(dir, { recursive: true, force: true }));

const basic = () => createSandbox({ config: {}, parentEnv: { PATH: process.env.PATH }, cwd: dir });

// --- runArgv -----------------------------------------------------------------------------

test('runArgv never invokes a shell: ; and $() stay literal', async () => {
  const marker = join(dir, 'pwned');
  const arg = `a; touch ${marker} $(touch ${marker}) \`touch ${marker}\` "q"`;
  const r = await basic().runArgv('printf', ['%s', arg]);
  assert.equal(r.exitCode, 0);
  assert.equal(r.output, arg);
  assert.equal(existsSync(marker), false);
});

test('runArgv in uid mode wraps argv in setpriv with the same flags, no sh -c', async () => {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.pid = 99999999;
    setImmediate(() => c.emit('close', 0, null));
    return c;
  };
  // The uid switch works, and the agent uid is denied the files check() tries to read.
  const spawnSyncFn = (bin, args) => {
    const reader = ['cat', 'head'].find((r) => args.includes(r));
    return reader ? { status: 1, stderr: `${reader}: x: Permission denied\n` } : { status: 0 };
  };
  const sb = createSandbox({ config: { evaluation: { sandbox: 'uid' } }, parentEnv: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-SECRET' }, serverGid: 1000, spawnFn, spawnSyncFn });
  await sb.runArgv('git', ['log', '$(id)']);
  assert.equal(calls[0].bin, 'setpriv');
  assert.deepEqual(calls[0].args, ['--reuid=2000', '--regid=1000', '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', 'git', 'log', '$(id)']);
  assert.deepEqual(uidArgv('x', ['y'], { uid: 2000, gid: 5 })[1].slice(-2), ['x', 'y']);
  assert.ok(!JSON.stringify(calls[0].opts.env).includes('sk-ant-SECRET'));
});

test('runArgv fails closed in uid mode when the switch is unavailable', async () => {
  const sb = createSandbox({ config: { evaluation: { sandbox: 'uid' } }, parentEnv: { PATH: '/usr/bin' }, serverGid: 1000, spawnFn: () => assert.fail('spawned'), spawnSyncFn: () => ({ status: 1, stderr: 'nope\n' }) });
  const r = await sb.runArgv('git', ['log']);
  assert.equal(r.exitCode, null);
  assert.match(r.sandboxError, /unavailable/);
  assert.throws(() => sb.spawnArgv('node', []), /unavailable/);
});

// --- GitLog ------------------------------------------------------------------------------

test('GitLog argv carries the hardening flags and is bounded', () => {
  const argv = buildGitLogArgv({ root: '/r', count: 9999, path: 'src/a.js' });
  const joined = argv.join(' ');
  for (const f of ['core.fsmonitor=', 'core.hooksPath=/dev/null', 'safe.directory=*', '--no-pager', '--no-ext-diff', '--no-textconv', '--literal-pathspecs']) {
    assert.ok(joined.includes(f), `missing ${f}`);
  }
  assert.equal(argv[argv.indexOf('log')], 'log');
  assert.equal(argv[argv.indexOf('-n') + 1], '30');
  assert.deepEqual(argv.slice(-2), ['--', 'src/a.js']);
  assert.ok(!argv.includes('show') && !argv.includes('diff') && !argv.includes('-p'));
  const env = gitLogEnv('/h');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.HOME, '/h');
});

test('GitLog tool: logs a repo, confines paths, rejects foreign repos, never runs a shell', async () => {
  const seen = [];
  const sb = basic();
  const tool = createGitLogTool({ roots: [repo], runArgv: (b, a, o) => { seen.push({ b, a, o }); return sb.runArgv(b, a, o); } });
  try {
    const ok = await tool.handler({});
    assert.equal(ok.isError, false);
    assert.match(ok.content, /second commit/);
    assert.match(ok.content, /first commit/);
    const one = await tool.handler({ path: 'src/a.js', n: 1 });
    assert.match(one.content, /first commit/);
    assert.doesNotMatch(one.content, /second commit/);
    assert.equal(seen[0].b, 'git');
    assert.equal(seen[0].o.env.GIT_CONFIG_NOSYSTEM, '1');
    assert.ok(existsSync(seen[0].o.env.HOME));
    assert.equal((await tool.handler({ path: '../outside' })).isError, true);
    assert.equal((await tool.handler({ path: '/etc/passwd' })).isError, true);
    assert.equal((await tool.handler({ repo: dir })).isError, true);
    const inj = await tool.handler({ path: '; touch x; $(id)' });
    assert.equal(existsSync(join(repo, 'x')), false);
    assert.equal(inj.isError, false); // a literal pathspec that matches nothing
  } finally { tool.dispose(); }
});

// --- host round trip (non-uid mode: spawned directly, same protocol) -----------------------

test('host round trip: definitions on start, one request in, one response out, redacted again by the parent', async () => {
  writeFileSync(join(repo, 'src', 'key.txt'), 'token AKIAABCDEFGHIJKLMNOP\n');
  const sb = basic();
  // The executor path for uid mode, driven with a basic sandbox so it needs no root.
  const ex = await makeExecutor({ evaluation: { sandbox: 'uid' } }, { roots: [repo], sandbox: { check: () => ({ ok: true }), spawnArgv: (bin, args, o) => sb.spawnArgv(bin, args, o) } });
  assert.ok(ex, 'host started');
  try {
    assert.equal(ex.label, 'uid-host');
    assert.deepEqual(ex.definitions.map((d) => d.name), ['Read', 'Glob', 'Grep', 'GitLog']);
    const r = await ex.execute({ id: '1', name: 'Read', input: { file_path: join(repo, 'src', 'a.js') } });
    assert.equal(r.isError, false);
    assert.match(r.content, /\ttwo/);
    const k = await ex.execute({ id: '2', name: 'Read', input: { file_path: join(repo, 'src', 'key.txt') } });
    assert.ok(!k.content.includes('AKIAABCDEFGHIJKLMNOP'), 'redacted');
    const g = await ex.execute({ id: '3', name: 'GitLog', input: { n: 1 } });
    assert.match(g.content, /second commit/);
    const w = await ex.execute({ id: '4', name: 'Write', input: { file_path: join(repo, 'w'), content: 'x' } });
    assert.equal(w.isError, true);
    assert.equal(existsSync(join(repo, 'w')), false);
    const [a, b] = await Promise.all([
      ex.execute({ id: '5', name: 'Read', input: { file_path: join(repo, 'src', 'a.js'), limit: 1 } }),
      ex.execute({ id: '6', name: 'Glob', input: { pattern: '**/*.js', path: repo } }),
    ]);
    assert.match(a.content, /one/);
    assert.match(b.content, /a\.js/);
  } finally { await ex.close(); }
  const after = await ex.execute({ id: '7', name: 'Read', input: { file_path: join(repo, 'src', 'a.js') } });
  assert.equal(after.isError, true, 'closed host answers with an error');
});

test('uid mode fails closed: a host that never says ready, or a failed check, gives null', async () => {
  const cfg = { evaluation: { sandbox: 'uid' } };
  assert.equal(await makeExecutor(cfg, { roots: [repo], sandbox: { check: () => ({ ok: false, error: 'x' }), spawnArgv: () => assert.fail('spawned') } }), null);
  const sb = basic();
  const silent = join(dir, 'silent.mjs');
  writeFileSync(silent, 'setInterval(() => {}, 1000);\n');
  assert.equal(await makeExecutor(cfg, { roots: [repo], hostPath: silent, startMs: 300, sandbox: { check: () => ({ ok: true }), spawnArgv: (b, a, o) => sb.spawnArgv(b, a, o) } }), null);
  const crash = join(dir, 'crash.mjs');
  writeFileSync(crash, 'process.exit(3);\n');
  assert.equal(await makeExecutor(cfg, { roots: [repo], hostPath: crash, startMs: 5000, sandbox: { check: () => ({ ok: true }), spawnArgv: (b, a, o) => sb.spawnArgv(b, a, o) } }), null);
  assert.equal(await makeExecutor(cfg, { roots: [repo], sandbox: { check: () => ({ ok: true }), spawnArgv: () => { throw new Error('boom'); } } }), null);
});

// --- real uid ----------------------------------------------------------------------------

const isRoot = process.getuid?.() === 0;
const hasSetpriv = spawnSync('setpriv', ['--version'], { encoding: 'utf8' }).status === 0;

test('uid host cannot read a 0600 file owned by the server uid (root + setpriv only)', { skip: !isRoot || !hasSetpriv ? 'needs root and setpriv' : false }, async (t) => {
  const share = mkdtempSync(join(tmpdir(), 'ms-rohost-uid-'));
  try {
    chmodSync(share, 0o755);
    writeFileSync(join(share, 'open.txt'), 'visible\n', { mode: 0o644 });
    writeFileSync(join(share, 'secret.txt'), 'TOPSECRETVALUE\n', { mode: 0o600 });
    chmodSync(join(share, 'secret.txt'), 0o600);
    const ex = await makeExecutor({ evaluation: { sandbox: 'uid' } }, { roots: [share], appDirs: [] });
    if (!ex) return t.skip('uid host could not start here (node or the host script is not reachable by uid 2000)');
    try {
      const open = await ex.execute({ id: '1', name: 'Read', input: { file_path: join(share, 'open.txt') } });
      assert.match(open.content, /visible/);
      const sec = await ex.execute({ id: '2', name: 'Read', input: { file_path: join(share, 'secret.txt') } });
      assert.equal(sec.isError, true);
      assert.ok(!sec.content.includes('TOPSECRETVALUE'));
      const grep = await ex.execute({ id: '3', name: 'Grep', input: { pattern: 'TOPSECRETVALUE', path: share } });
      assert.ok(!grep.content.includes('TOPSECRETVALUE'));
    } finally { await ex.close(); }
  } finally { rmSync(share, { recursive: true, force: true }); }
});
