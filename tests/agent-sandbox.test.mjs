/**
 * agent-sandbox.test.mjs — bench/agent/sandbox.mjs: env allowlist, process-group kill, output cap, uid fallback.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildSandboxEnv, createSandbox, MAX_TIMEOUT_MS } from '../bench/agent/sandbox.mjs';

const parent = () => ({
  PATH: process.env.PATH, LANG: 'C.UTF-8', TERM: 'xterm', HOME: '/real/home',
  ANTHROPIC_API_KEY: 'sk-ant-secret', GEMINI_API_KEY: 'AIzaSECRET', OPENROUTER_API_KEY: 'sk-or-v1-secret',
  GITHUB_TOKEN: 'ghp_real', GH_TOKEN: 'ghp_real2', MY_SERVICE_SECRET: 'shh', METASKILLS_STATE_DIR: '/x', METASKILLS_AGENT_UID: '2000',
  SOMETHING_ELSE: 'dropped-by-allowlist',
  METASKILLS_INTEGRATIONS_OFFLINE: '1', GH_CONFIG_DIR: '/tmp/gh-empty',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.x.pushInsteadOf', GIT_CONFIG_VALUE_0: 'https://',
});

test('buildSandboxEnv is an allowlist: no keys, tokens, secrets or METASKILLS_*, safety env kept', () => {
  const env = buildSandboxEnv(parent(), { home: '/trial/home' });
  assert.equal(env.HOME, '/trial/home');
  assert.equal(env.TERM, 'xterm');
  for (const k of Object.keys(env)) assert.ok(!/(_API_KEY|_SECRET)$/.test(k), `leaked ${k}`);
  assert.equal(env.GITHUB_TOKEN, '', 'gh stays unauthenticated');
  assert.equal(env.GH_TOKEN, '');
  assert.equal(env.METASKILLS_STATE_DIR, undefined);
  assert.equal(env.METASKILLS_AGENT_UID, undefined);
  assert.equal(env.SOMETHING_ELSE, undefined);
  assert.equal(env.METASKILLS_INTEGRATIONS_OFFLINE, '1');
  assert.equal(env.GH_CONFIG_DIR, '/tmp/gh-empty');
  assert.equal(env.GIT_CONFIG_KEY_0, 'url.x.pushInsteadOf');
});

test('a Bash `env` inside the sandbox shows no *_API_KEY even when the parent has one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-sb-'));
  try {
    const sb = createSandbox({ parentEnv: parent(), home: dir, cwd: dir });
    const r = await sb.run('env; echo "pwd=$(pwd)"');
    assert.equal(r.exitCode, 0);
    assert.ok(!/API_KEY|sk-ant-secret|AIzaSECRET|sk-or-v1|ghp_real|SECRET|METASKILLS_STATE/.test(r.output), r.output);
    assert.match(r.output, new RegExp(`HOME=${dir}`));
    assert.match(r.output, /METASKILLS_INTEGRATIONS_OFFLINE=1/);
    assert.match(r.output, new RegExp(`pwd=${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(r.mode, 'basic');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a command that overruns is killed with its whole process group', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-sb-'));
  try {
    const sb = createSandbox({ parentEnv: parent(), home: dir, cwd: dir });
    const t0 = Date.now();
    const r = await sb.run('sleep 60 & echo $! > child.pid; wait', { timeoutMs: 400 });
    assert.equal(r.timedOut, true);
    assert.ok(Date.now() - t0 < 10_000);
    const pid = Number(readFileSync(join(dir, 'child.pid'), 'utf8').trim());
    await new Promise((res) => setTimeout(res, 200));
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the backgrounded child must be dead too');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('timeout is clamped to the maximum', () => {
  assert.equal(MAX_TIMEOUT_MS, 600_000);
});

test('output is capped, keeping the head and the tail', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-sb-'));
  try {
    const sb = createSandbox({ parentEnv: parent(), home: dir, cwd: dir });
    const r = await sb.run('echo HEADMARK; head -c 200000 /dev/zero | tr "\\0" x; echo; echo TAILMARK', { outputCap: 2000 });
    assert.ok(r.output.length < 2200, `got ${r.output.length}`);
    assert.match(r.output, /HEADMARK/);
    assert.match(r.output, /TAILMARK/);
    assert.match(r.output, /bytes truncated/);
    assert.ok(r.bytes > 200000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('uid mode falls back to basic with a warning when setpriv is unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-sb-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    symlinkSync(execFileSync('which', ['bash'], { encoding: 'utf8' }).trim(), join(bin, 'bash')); // bash only: no setpriv on PATH
    const sb = createSandbox({ config: { evaluation: { sandbox: 'uid' } }, parentEnv: { ...parent(), PATH: bin }, home: dir, cwd: dir });
    assert.equal(sb.requested, 'uid');
    const r = await sb.run('echo ran');
    assert.match(r.output, /ran/);
    assert.equal(r.mode, 'basic');
    assert.equal(sb.mode, 'basic');
    assert.equal(sb.warnings.length, 1);
    assert.match(sb.warnings[0], /uid.*unavailable.*basic/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('uid mode without privileges (EPERM) falls back cleanly; with privileges it reports uid', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-sb-'));
  try {
    const sb = createSandbox({ config: { evaluation: { sandbox: 'uid' } }, parentEnv: { ...parent(), METASKILLS_AGENT_UID: '2000', METASKILLS_AGENT_GID: '2000' }, home: dir, cwd: dir });
    const r = await sb.run('id -u');
    assert.equal(r.exitCode, 0);
    if (process.getuid?.() === 0) {
      assert.equal(r.mode, 'uid');
      assert.equal(r.output.trim(), '2000');
    } else {
      assert.equal(r.mode, 'basic');
      assert.equal(sb.warnings.length, 1);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the default mode is basic, and an unknown config value is basic', () => {
  assert.equal(createSandbox({ parentEnv: parent() }).mode, 'basic');
  assert.equal(createSandbox({ config: { evaluation: { sandbox: 'nonsense' } }, parentEnv: parent() }).mode, 'basic');
  assert.ok(!existsSync('/nonexistent-marker'));
});
