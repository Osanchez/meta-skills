/**
 * agent-sandbox-uid.test.mjs — uid sandbox: exact command, fail closed, mode default, shared trial dirs,
 * no key in argv/output. Never switches uid (no root needed): spawn is stubbed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox, uidCommand, shareForAgent } from '../bench/agent/sandbox.mjs';
import { createAgentAdapter } from '../bench/lib/eval-harness.mjs';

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
const okProbe = () => ({ status: 0, stdout: '', stderr: '' });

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
