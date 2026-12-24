/**
 * agent-sandbox-uid.test.mjs — uid sandbox: exact command, fail closed, mode default, shared trial dirs,
 * file owners proven in the state dir and on the key files, no key in argv/output. Never switches uid (no root needed): spawn is
 * stubbed, so these tests cannot show how a real folder mount behaves.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, symlinkSync, chmodSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox, uidCommand, shareForAgent } from '../bench/agent/sandbox.mjs';
import { createAgentAdapter } from '../bench/lib/eval-harness.mjs';
import { APP_ROOT } from '../lib/paths.mjs';

const UID_CFG = { evaluation: { sandbox: 'uid' } };
const KEYS = { ANTHROPIC_API_KEY: 'sk-ant-SECRETA', GEMINI_API_KEY: 'AIzaSECRETG', OPENROUTER_API_KEY: 'sk-or-SECRETO' };
const mode = (p) => statSync(p).mode & 0o7777;

function fakeSpawn(calls) {
  return (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 99999999;
    setImmediate(() => { child.stdout.emit('data', Buffer.from('out')); child.emit('close', 0, null); });
    return child;
  };
}
const isCat = (args) => args.includes('cat');
const isHead = (args) => args.includes('head');
const denied = (args) => ({ status: 1, stdout: '', stderr: `cat: ${args.at(-1)}: Permission denied\n` });
const headDenied = (args) => ({ status: 1, stderr: `head: cannot open '${args.at(-1)}' for reading: Permission denied\n` });
/** A working uid switch on a mount that respects file owners. */
const okProbe = (bin, args) => (isCat(args) ? denied(args) : isHead(args) ? headDenied(args) : { status: 0, stdout: '', stderr: '' });

test('uid mode builds the exact setpriv command, with the server gid and umask 002', async () => {
  const calls = [];
  const sb = createSandbox({ config: UID_CFG, parentEnv: { PATH: '/usr/bin', ...KEYS }, serverGid: 1000, spawnFn: fakeSpawn(calls), spawnSyncFn: okProbe });
  const r = await sb.run('echo "$X"; ls');
  assert.equal(r.mode, 'uid');
  assert.deepEqual(calls[0].args, [
    '--reuid=2000', '--regid=1000', '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs',
    'sh', '-c', 'umask 002; exec bash -c "$1"', 'sh', 'echo "$X"; ls',
  ]);
  assert.equal(calls[0].bin, 'setpriv');
  assert.deepEqual(uidCommand('true', { uid: 2000, gid: 7 })[1].slice(0, 2), ['--reuid=2000', '--regid=7']);
});

test('no key reaches the argv or env of an agent command', async () => {
  const calls = [];
  const sb = createSandbox({ config: UID_CFG, parentEnv: { PATH: '/usr/bin', ...KEYS }, serverGid: 1000, spawnFn: fakeSpawn(calls), spawnSyncFn: okProbe });
  await sb.run('env');
  const seen = JSON.stringify([calls[0].args, calls[0].opts.env]);
  for (const v of Object.values(KEYS)) assert.ok(!seen.includes(v), `leaked ${v}`);
});

test('fail closed: when setpriv errors, the command returns an error and nothing is spawned', async () => {
  for (const probe of [
    () => ({ error: Object.assign(new Error('spawn setpriv ENOENT'), { code: 'ENOENT' }) }),
    () => ({ status: 1, stderr: 'setpriv: setresuid failed: Operation not permitted\n' }),
  ]) {
    const calls = [];
    const sb = createSandbox({ config: UID_CFG, parentEnv: { PATH: '/usr/bin' }, serverGid: 1000, spawnFn: fakeSpawn(calls), spawnSyncFn: probe });
    const r = await sb.run('echo hi');
    assert.equal(calls.length, 0, 'no basic fallback');
    assert.equal(r.mode, 'uid');
    assert.equal(r.exitCode, null);
    assert.match(r.sandboxError, /sandbox 'uid' unavailable \((setpriv is not installed|setpriv: setresuid failed: Operation not permitted)\)/);
    assert.equal(sb.mode, 'uid');
    assert.equal(sb.check().ok, false);
  }
});

test('fail closed: an agent uid equal to the server uid is refused', () => {
  const sb = createSandbox({ config: UID_CFG, parentEnv: { PATH: '/usr/bin', METASKILLS_AGENT_UID: String(process.getuid()) }, serverGid: 1000, spawnSyncFn: okProbe });
  assert.match(sb.check().error, /own uid/);
});

/** check() in a fresh state dir, with `onCat` answering the owner probe; returns what was seen. */
function probeWith(onCat, { missing = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-probe-'));
  const seen = [];
  const spawned = [];
  try {
    const sb = createSandbox({
      config: UID_CFG, parentEnv: { PATH: '/usr/bin', ...KEYS }, serverGid: 1000, stateDir: missing ? join(dir, 'gone') : dir, keyFiles: [], spawnFn: fakeSpawn(spawned),
      spawnSyncFn: (bin, args, opts) => {
        if (!isCat(args)) return { status: 0, stdout: '', stderr: '' };
        const file = args.at(-1);
        seen.push({ bin, args, opts, file, mode: mode(file), text: readFileSync(file, 'utf8') });
        return onCat(args, file);
      },
    });
    const result = sb.check();
    sb.check();
    const run = sb.run('echo hi');
    return { result, seen, spawned, run, left: readdirSync(dir) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const UNSAFE = 'this folder mount ignores file owners, so the agent could read your keys; refusing to run';

test('owner probe: a random 0600 file in the state dir is read as the agent uid, once, then deleted', () => {
  const a = probeWith(denied);
  const b = probeWith(denied);
  assert.deepEqual(a.result, { ok: true, error: null });
  assert.equal(a.seen.length, 1, 'probed once per sandbox');
  const [p] = a.seen;
  assert.equal(p.bin, 'setpriv');
  assert.deepEqual(p.args, ['--reuid=2000', '--regid=1000', '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', 'cat', p.file]);
  assert.equal(p.mode, 0o600);
  assert.ok(p.text.length >= 32);
  assert.notEqual(p.text, b.seen[0].text);
  assert.ok(!JSON.stringify([p.args, p.opts.env]).includes(p.text), 'the content is not handed to the agent');
  for (const v of Object.values(KEYS)) assert.ok(!JSON.stringify(p.opts.env).includes(v));
  assert.deepEqual(a.left, []);
});

test('owner probe: the default location is the configured state dir', () => {
  let file;
  createSandbox({ config: UID_CFG, parentEnv: { PATH: '/usr/bin' }, serverGid: 1000, spawnSyncFn: (bin, args) => { if (isCat(args)) file = args.at(-1); return okProbe(bin, args); } }).check();
  assert.equal(join(file, '..'), process.env.METASKILLS_STATE_DIR);
  assert.equal(existsSync(file), false);
});

test('owner probe: a readable file refuses every command, and the file is deleted', async () => {
  const { result, spawned, run, left } = probeWith((args, file) => ({ status: 0, stdout: readFileSync(file, 'utf8'), stderr: '' }));
  assert.deepEqual(result, { ok: false, error: `sandbox 'uid' unavailable: ${UNSAFE}` });
  assert.equal((await run).sandboxError, result.error);
  assert.equal(spawned.length, 0, 'nothing runs');
  assert.deepEqual(left, []);
});

test('owner probe: fails closed and cleans up when the check cannot be made', () => {
  for (const [name, onCat, o] of [
    ['timeout', () => ({ error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }), status: null })],
    ['spawn throws', () => { throw new Error('boom'); }],
    ['cat missing', () => ({ status: 127, stderr: 'setpriv: failed to execute cat: No such file or directory\n' })],
    ['killed', () => ({ status: null, signal: 'SIGKILL', stderr: '' })],
    ['other cat error', (args) => ({ status: 1, stderr: `cat: ${args.at(-1)}: No such file or directory\n` })],
    ['setpriv denied', () => ({ status: 1, stderr: 'setpriv: failed to execute cat: Permission denied\n' })],
    ['state dir missing', () => assert.fail('no file, no read'), { missing: true }],
  ]) {
    const { result, left } = probeWith(onCat, o);
    assert.equal(result.ok, false, name);
    assert.ok(result.error.includes(`${UNSAFE} (the check could not be made: `), `${name}: ${result.error}`);
    assert.deepEqual(left, [], name);
  }
});

/** check() with key files, `onHead` answering for each; the state-dir probe passes. */
function keyProbe(opts, onHead, parentEnv = {}) {
  const seen = [];
  const spawned = [];
  const sb = createSandbox({
    config: UID_CFG, parentEnv: { PATH: '/usr/bin', ...KEYS, ...parentEnv }, serverGid: 1000, spawnFn: fakeSpawn(spawned), ...opts,
    spawnSyncFn: (bin, args, o) => {
      if (!isHead(args)) return okProbe(bin, args);
      seen.push({ bin, args, opts: o, file: args.at(-1) });
      return onHead(args);
    },
  });
  return { sb, seen, spawned, result: sb.check() };
}

test('key files: each existing one is opened as the agent uid without reading it, a missing one is skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-keys-'));
  try {
    const [a, b] = ['a.env', 'b.env'].map((n) => join(dir, n));
    for (const f of [a, b]) writeFileSync(f, 'K=FAKECONTENT', { mode: 0o600 });
    const { sb, seen, result } = keyProbe({ keyFiles: [a, join(dir, 'missing'), b] }, headDenied);
    assert.deepEqual(result, { ok: true, error: null });
    sb.check();
    assert.deepEqual(seen.map((s) => s.file), [a, b], 'once each, missing skipped');
    assert.equal(seen[0].bin, 'setpriv');
    assert.deepEqual(seen[0].args, ['--reuid=2000', '--regid=1000', '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', 'head', '-c', '0', a]);
    assert.equal(seen[0].opts.stdio[1], 'ignore');
    for (const v of Object.values(KEYS)) assert.ok(!JSON.stringify(seen[0].opts.env).includes(v));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('key files: one the agent can open, or that cannot be checked, refuses every command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-keys-'));
  try {
    const [a, b] = ['a.env', 'b.env'].map((n) => join(dir, n));
    for (const f of [a, b]) writeFileSync(f, 'K=FAKECONTENT', { mode: 0o600 });
    for (const [name, answer] of [
      ['readable', () => ({ status: 0, stderr: '' })],
      ['timeout', () => ({ error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }), status: null })],
      ['spawn throws', () => { throw new Error('K=FAKECONTENT'); }],
      ['head missing', () => ({ status: 127, stderr: 'setpriv: failed to execute head: No such file or directory\n' })],
      ['setpriv denied', () => ({ status: 1, stderr: 'setpriv: failed to execute head: Permission denied\n' })],
      ['gone during the check', () => ({ status: 1, stderr: `head: cannot open '${b}' for reading: No such file or directory\n` })],
      ['other output', () => ({ status: 1, stderr: 'K=FAKECONTENT\n' })],
    ]) {
      // Only the second file is bad: every file counts, not just the first.
      const { sb, spawned, result } = keyProbe({ keyFiles: [a, b] }, (args) => (args.at(-1) === b ? answer() : headDenied(args)));
      assert.equal(result.ok, false, name);
      assert.ok(result.error.startsWith(`sandbox 'uid' unavailable: ${UNSAFE} (`), `${name}: ${result.error}`);
      assert.ok(result.error.includes(b), name);
      assert.ok(!result.error.includes('FAKECONTENT'), name);
      assert.equal((await sb.run('echo hi')).sandboxError, result.error);
      assert.equal(spawned.length, 0, name);
    }
    const blocked = keyProbe({ keyFiles: [join(a, 'not-a-dir')] }, () => assert.fail('not reached'));
    assert.match(blocked.result.error, /ENOTDIR/, 'only a missing file is skipped');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('key files: the default is METASKILLS_ENV_FILE from the parent env, plus the .env of the checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-keys-'));
  try {
    const custom = join(dir, 'custom.env');
    writeFileSync(custom, 'x', { mode: 0o600 });
    const own = existsSync(join(APP_ROOT, '.env')) ? [join(APP_ROOT, '.env')] : [];
    assert.deepEqual(keyProbe({}, headDenied, { METASKILLS_ENV_FILE: custom }).seen.map((s) => s.file), [custom, ...own]);
    assert.deepEqual(keyProbe({}, headDenied, { METASKILLS_ENV_FILE: join(APP_ROOT, '.env') }).seen.map((s) => s.file), own, 'not twice');
    assert.deepEqual(keyProbe({}, headDenied).seen.map((s) => s.file), own);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the mode default comes from METASKILLS_IN_CONTAINER (lib/config.mjs), and explicit config wins', async () => {
  const { defaultSandboxMode } = await import('../lib/config.mjs');
  assert.equal(defaultSandboxMode({ METASKILLS_IN_CONTAINER: '1' }), 'uid');
  assert.equal(defaultSandboxMode({ METASKILLS_IN_CONTAINER: 'true' }), 'uid');
  for (const v of [undefined, '', '0', 'false']) assert.equal(defaultSandboxMode({ METASKILLS_IN_CONTAINER: v }), 'basic');
  const prev = process.env.METASKILLS_IN_CONTAINER;
  try {
    const { getConfig } = await import('../lib/config.mjs');
    process.env.METASKILLS_IN_CONTAINER = '1';
    assert.equal(getConfig({ fresh: true }).evaluation.sandbox, 'uid');
    delete process.env.METASKILLS_IN_CONTAINER;
    assert.equal(getConfig({ fresh: true }).evaluation.sandbox, 'basic');
  } finally {
    if (prev === undefined) delete process.env.METASKILLS_IN_CONTAINER; else process.env.METASKILLS_IN_CONTAINER = prev;
    (await import('../lib/config.mjs')).resetConfigCache();
  }
});

test('shareForAgent: dirs 2770, files g+rw, parents 0710, symlinks and other bits left alone', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ms-share-'));
  try {
    const parent = join(tmp, 'skilltest-x');
    const wt = join(parent, 'wt');
    mkdirSync(join(wt, 'sub'), { recursive: true });
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700); chmodSync(wt, 0o700); chmodSync(join(wt, 'sub'), 0o700);
    writeFileSync(join(wt, 'a.txt'), 'x', { mode: 0o600 });
    writeFileSync(join(wt, 'sub', 'run.sh'), '#!/bin/sh', { mode: 0o700 });
    writeFileSync(join(tmp, 'outside.txt'), 'x', { mode: 0o600 });
    symlinkSync(join(tmp, 'outside.txt'), join(wt, 'link'));
    shareForAgent([wt], { tmpRoot: tmp });
    assert.equal(mode(wt), 0o2770);
    assert.equal(mode(join(wt, 'sub')), 0o2770);
    assert.equal(mode(join(wt, 'a.txt')), 0o660);
    assert.equal(mode(join(wt, 'sub', 'run.sh')), 0o770);
    assert.equal(mode(parent), 0o710, 'traverse, not list');
    assert.equal(mode(join(tmp, 'outside.txt')), 0o600, 'a symlink target is not followed');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('shareForAgent: 0700 ancestors (state/-like) all get g+x, other bits stay clear', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ms-share-'));
  try {
    const a = join(tmp, 'a'); const b = join(a, 'b'); const wt = join(b, 'wt');
    mkdirSync(wt, { recursive: true });
    for (const d of [a, b, wt]) chmodSync(d, 0o700);
    shareForAgent([wt], { tmpRoot: tmp });
    assert.equal(mode(a), 0o710);
    assert.equal(mode(b), 0o710);
    assert.equal(mode(wt), 0o2770);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('adapter: isolate() and prepareWorktree() share dirs only in uid mode', () => {
  const wt = mkdtempSync(join(tmpdir(), 'ms-wt-'));
  let iso;
  try {
    const basic = createAgentAdapter({ config: {}, baseEnv: {} });
    basic.prepareWorktree(wt);
    assert.equal(mode(wt), 0o700, 'basic mode leaves modes alone');
    const uid = createAgentAdapter({ config: UID_CFG, baseEnv: {} });
    uid.prepareWorktree(wt);
    assert.equal(mode(wt), 0o2770);
    iso = uid.isolate(null);
    assert.equal(mode(iso.env.HOME), 0o2770);
    assert.equal(mode(iso.env.BENCH_AGENT_SKILLS_DIR), 0o2770);
    assert.equal(mode(iso.env.GH_CONFIG_DIR), 0o2770);
    assert.equal(mode(join(iso.env.HOME, '..')), 0o2770);
  } finally { iso?.cleanup(); rmSync(wt, { recursive: true, force: true }); }
});

test('adapter: no provider key in the loop child argv or in its stream-json output, only its own key in env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-key-'));
  try {
    const stub = join(dir, 'stub.mjs');
    writeFileSync(stub, `
      const keys = Object.keys(process.env).filter((k) => /_API_KEY$/.test(k));
      console.log(JSON.stringify({ type: 'system', subtype: 'init', argv: process.argv.slice(2), keys }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', ms_agent: { sandbox: 'uid' } }));
    `);
    const adapter = createAgentAdapter({ provider: 'gemini', model: 'm', config: {}, runScript: stub, baseEnv: { ...KEYS, PATH: process.env.PATH } });
    const args = adapter.buildArgs(dir, { addDirs: [dir], env: {} });
    for (const v of Object.values(KEYS)) assert.ok(!args.join(' ').includes(v), 'key in argv');
    const r = adapter.runOnce('prompt', dir, { env: {} });
    const out = JSON.stringify(r.transcript);
    for (const v of Object.values(KEYS)) assert.ok(!out.includes(v), 'key in output');
    assert.equal(r.failure, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('adapter: a refused uid sandbox marks the trial envFailed with the cause, and is not retried', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-refuse-'));
  try {
    const stub = join(dir, 'stub.mjs');
    writeFileSync(join(dir, 'n'), '0');
    writeFileSync(stub, `
      import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(join(dir, 'runs'))}, 'x');
      console.log(JSON.stringify({ type: 'result', subtype: 'error_sandbox', is_error: true, result: "sandbox 'uid' unavailable (setpriv is not installed); refusing to run agent commands without it", ms_agent: { stopReason: 'sandbox', sandbox: 'uid' } }));
      process.exit(3);
    `);
    const adapter = createAgentAdapter({ provider: 'gemini', model: 'm', config: UID_CFG, runScript: stub, baseEnv: { PATH: process.env.PATH }, waitMs: 1, retries: 3 });
    const r = adapter.run('p', dir, { env: {} });
    assert.equal(r.envFailed, true);
    assert.equal(r.sandboxFailed, true);
    assert.match(r.failure, /setpriv is not installed/);
    assert.equal(statSync(join(dir, 'runs')).size, 1, 'ran once');
    assert.equal(r.sandbox, 'uid');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
