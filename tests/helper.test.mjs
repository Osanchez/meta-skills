/**
 * helper.test.mjs — the Mac helper (helper/), installed into a temp folder and driven for real over
 * HTTP and through helperctl. claude and codex are stub programs: nothing here signs in or calls a
 * model. The stubs replay event shapes recorded from Claude Code 2.1.358 and Codex 0.179.0.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexGlobalInstructions, safeMessage } from '../helper/metaskills-helper.mjs';

const INSTALL = join(dirname(fileURLToPath(import.meta.url)), '..', 'helper', 'install.sh');
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'ms-helper-')));
const installs = [];

/** One stub for both programs. The scenario is a word in the prompt, because the helper passes no
 *  environment through; sign-in state is a file beside the stub. */
const STUB = `#!${process.execPath}
const fs = require('fs'), path = require('path'), cp = require('child_process');
const here = path.dirname(process.argv[1]), name = path.basename(process.argv[1]), args = process.argv.slice(2);
const flag = (f) => fs.existsSync(path.join(here, f));
const out = (o) => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\\n');
if (args[0] === '--version') { out(name === 'claude' ? '2.1.358 (Claude Code)' : 'codex-cli 0.179.0'); process.exit(0); }
if (args[0] === 'auth' || args[0] === 'login') {
  fs.appendFileSync(path.join(here, 'probes'), args.join(' ') + '\\n');
  if (flag('probe-hang')) { hang(); return; }
  if (flag('signed-out')) { if (name === 'claude') out({ loggedIn: false }); process.exit(1); }
  if (name === 'claude') out({ loggedIn: true, subscriptionType: 'max', email: 'owner@example.com', orgName: 'Private Org' });
  process.exit(0);
}
function hang() {
  const kid = cp.spawn('/bin/sleep', ['60'], { stdio: 'inherit' });
  fs.writeFileSync(path.join(here, 'pids.tmp'), process.pid + ' ' + kid.pid);
  fs.renameSync(path.join(here, 'pids.tmp'), path.join(here, 'pids'));
  process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);
}
const input = fs.readFileSync(0, 'utf8');
const s = (/scenario:([a-z-]+)/.exec(input) || [])[1] || 'ok';
const after = (f) => args[args.indexOf(f) + 1];
const sysFile = name === 'claude' ? after('--system-prompt-file') : JSON.parse(args.find((a) => a.startsWith('model_instructions_file=')).split('=')[1]);
const runDir = path.dirname(sysFile);
fs.appendFileSync(path.join(here, 'calls.jsonl'), JSON.stringify({ name, args, env: process.env, cwd: process.cwd(), cwdFiles: fs.readdirSync('.'),
  runMode: fs.statSync(runDir).mode & 0o777, runDir, system: fs.readFileSync(sysFile, 'utf8'), input,
  schemaFile: args.includes('--output-schema') ? fs.readFileSync(after('--output-schema'), 'utf8') : null }) + '\\n');
if (s === 'hang') { hang();
} else if (s === 'flood') { const x = 'x'.repeat(65536) + '\\n'; const go = () => { while (process.stdout.write(x)); process.stdout.once('drain', go); }; go(); }
else if (name === 'claude') claude(); else codex();
function claude() {
  const init = { type: 'system', subtype: 'init', tools: args.includes('--json-schema') ? ['StructuredOutput'] : [], mcp_servers: [], plugins: [{ name: 'p', path: 'builtin' }] };
  if (s === 'extra-tool') init.tools.push('Bash');
  if (s === 'mcp') init.mcp_servers.push({ name: 'x' });
  if (s === 'plugin') init.plugins.push({ name: 'x', path: '/somewhere/x' });
  if (s !== 'no-init') out(init);
  if (['extra-tool', 'mcp', 'plugin'].includes(s)) { setInterval(() => {}, 1000); return; }
  const fail = (o) => { out({ type: 'result', subtype: 'success', is_error: true, ...o }); process.exitCode = 1; };
  if (s === 'signed-out') return fail({ result: 'Not logged in \\u00b7 Please run /login' });
  if (s === 'rate') { out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1798459200 } }); return fail({ result: 'limit' }); }
  if (s === 'http-limit') return fail({ result: 'too many', api_error_status: 429 });
  if (s === 'boom') return fail({ result: 'Broke for owner@example.com in /Users/someone/x with sk-ant-' + 'a1B2'.repeat(10) + ' ' + 'y '.repeat(300) });
  if (s !== 'no-init') {
    out({ type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-haiku-5-5' } } });
    out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }, { type: 'tool_use', name: 'StructuredOutput' }] } });
  }
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1798459200 } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Hello \\u00e9', stop_reason: 'end_turn', total_cost_usd: 0.0003,
    usage: { input_tokens: 2, output_tokens: 188, cache_creation_input_tokens: 1170, cache_read_input_tokens: 5 },
    modelUsage: { 'claude-haiku-5-5': { outputTokens: 188, canonicalModel: 'claude-haiku-5-5' } },
    ...(args.includes('--json-schema') && s !== 'no-structured' ? { structured_output: { title: 'ok' } } : {}) });
}
function codex() {
  out({ type: 'thread.started' });
  out({ type: 'item.completed', item: { id: 'i0', type: 'error', message: 'Code Mode is unavailable', severity: 'warning' } });
  if (s.startsWith('item-')) { out({ type: 'item.started', item: { id: 'i1', type: s.slice(5).replace(/-/g, '_') } }); setInterval(() => {}, 1000); return; }
  if (s === 'usage') { out({ type: 'turn.failed', error: { message: "You've hit your usage limit." } }); process.exitCode = 1; return; }
  if (s === 'boom') { out({ type: 'turn.failed', error: { message: JSON.stringify({ error: { message: 'Invalid schema' }, status: 400 }) } }); process.exitCode = 1; return; }
  out({ type: 'item.completed', item: { id: 'i0b', type: 'reasoning', text: 'hm' } });
  out({ type: 'item.started', item: { id: 'i1', type: 'tool_call', tool: 'exec' } });
  out({ type: 'item.completed', item: { id: 'i1', type: 'tool_call', tool: 'exec' } });
  out({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: '{"title":"ok"}' } });
  fs.writeFileSync(after('-o'), s === 'no-structured' ? 'sorry' : '{"title":"ok"}');
  out({ type: 'turn.completed', usage: { input_tokens: 4506, cached_input_tokens: 2210, cache_write_input_tokens: 0, output_tokens: 189 } });
}
`;

const run = (cmd, args, env = process.env) => new Promise((resolve) => {
  execFile(cmd, args, { env, timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 'signal') : 0, stdout, stderr }));
});
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(check, what, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = check(); if (v) return v; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const freePort = () => new Promise((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Install into a fresh folder. The path has a space in it, as the real one does. */
async function install({ limits = {} } = {}) {
  const base = mkdtempSync(join(ROOT, 'i-'));
  const bin = join(base, 'bin');
  mkdirSync(bin);
  for (const name of ['claude', 'codex']) writeFileSync(join(bin, name), STUB, { mode: 0o755 });
  const dir = join(base, 'App Support', 'MetaSkillsHelper');
  const env = { ...process.env, METASKILLS_HELPER_DIR: dir, METASKILLS_CLAUDE_BIN: join(bin, 'claude'), METASKILLS_CODEX_BIN: join(bin, 'codex'), ANTHROPIC_API_KEY: 'must-not-leak' };
  const h = {
    dir, bin, env,
    installer: (...args) => run('/bin/bash', [INSTALL, ...args], env),
    ctl: (verb) => run(join(dir, 'helperctl'), [verb], env),
    config: () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')),
    edit: (fn) => { const c = h.config(); fn(c); writeFileSync(join(dir, 'config.json'), JSON.stringify(c)); },
    pid: () => Number(readFileSync(join(dir, 'helper.pid'), 'utf8')),
    calls: () => (existsSync(join(bin, 'calls.jsonl')) ? readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    log: () => readFileSync(join(dir, 'helper.log'), 'utf8'),
  };
  installs.push(h);
  h.installed = await h.installer();
  assert.equal(h.installed.code, 0, h.installed.stderr);
  const port = await freePort();
  h.edit((c) => { c.port = port; Object.assign(c.limits, limits); });
  return h;
}

/** A raw request, because fetch cannot set Host. */
function call(h, { method = 'GET', path = '/v1/status', headers = {}, body, onLine, signal } = {}) {
  const { port, token } = h.config();
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, method, path, agent: false, signal,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    }, (res) => {
      let text = '';
      let rest = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        const parts = (rest + c).split('\n');
        rest = parts.pop();
        for (const l of parts) onLine?.(JSON.parse(l));
      });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, lines: text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)));
  });
}

const SCHEMA = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false };
const job = (over = {}) => ({
  requestId: randomUUID(), harness: 'claude', job: 'author', model: 'claude-haiku-5-5', effort: 'low', system: 'SYSTEM-TEXT', input: 'PROMPT-TEXT', schema: null, ...over,
});
const codexJob = (over = {}) => job({ harness: 'codex', model: 'gpt-5.6-luna', ...over });
const post = (h, body, opts = {}) => call(h, { method: 'POST', path: '/v1/run', body, ...opts });
const last = (r) => r.lines.at(-1);

let main;
before(async () => {
  main = await install();
  const r = await main.ctl('start');
  assert.equal(r.code, 0, r.stderr);
});
after(async () => {
  for (const h of installs) if (existsSync(join(h.dir, 'helperctl'))) await h.ctl('stop');
  rmSync(ROOT, { recursive: true, force: true });
});

// --- install --------------------------------------------------------------------------------

test('install copies the helper, writes private files, and starts nothing', async () => {
  const h = await install();
  assert.match(h.installed.stdout, /SHA-256\s+[0-9a-f]{64}/);
  assert.equal(readFileSync(join(h.dir, 'metaskills-helper.mjs'), 'utf8'), readFileSync(join(dirname(INSTALL), 'metaskills-helper.mjs'), 'utf8'));
  for (const f of ['config.json', 'helper.env']) assert.equal(statSync(join(h.dir, f)).mode & 0o777, 0o600, f);
  assert.equal(statSync(h.dir).mode & 0o777, 0o700);
  const c = h.config();
  assert.match(c.token, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(join(h.dir, 'helper.env'), 'utf8'), `METASKILLS_HELPER_TOKEN=${c.token}\n`);
  assert.deepEqual(c.programs, { claude: join(h.bin, 'claude'), codex: join(h.bin, 'codex') });
  assert.ok(!h.installed.stdout.includes(c.token));
  assert.ok(!existsSync(join(h.dir, 'helper.pid')));
  assert.equal((await h.ctl('status')).code, 3);

  // A second install keeps the token and the owner's limits.
  h.edit((x) => { x.limits.maxRunsPerDay = 7; });
  assert.equal((await h.installer()).code, 0);
  assert.equal(h.config().token, c.token);
  assert.equal(h.config().limits.maxRunsPerDay, 7);
});

test('the installed defaults are the documented limits and port', async () => {
  const h = installs.at(-1);
  h.edit((c) => { delete c.limits; delete c.port; });
  assert.equal((await h.installer()).code, 0);
  assert.equal(h.config().port, 8097);
  assert.deepEqual(h.config().limits, {
    maxRunsPerDay: 200, maxConcurrent: 2, maxQueued: 8, maxBodyBytes: 8388608, maxOutputBytes: 16777216,
    runTimeoutMs: 600000, idleExitMs: 600000, pingMs: 10000, statusCacheMs: 30000,
  });
});

test('uninstall stops the helper and leaves files that are not its own', async () => {
  const h = await install();
  assert.equal((await h.ctl('start')).code, 0);
  const pid = h.pid();
  writeFileSync(join(h.dir, 'mine.txt'), 'keep');
  const r = await h.installer('--uninstall');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!alive(pid));
  assert.deepEqual(readdirSync(h.dir), ['mine.txt']);
});

test('a relative install folder and an unknown option are refused', async () => {
  assert.equal((await run('/bin/bash', [INSTALL], { ...process.env, METASKILLS_HELPER_DIR: 'here' })).code, 1);
  assert.equal((await main.installer('--other')).code, 2);
});

// --- helperctl ------------------------------------------------------------------------------

test('start when already running is a no-op, and simultaneous starts leave one helper', async () => {
  const pid = main.pid();
  const again = await main.ctl('start');
  assert.equal(again.code, 0);
  assert.match(again.stdout, /already running/);
  assert.equal(main.pid(), pid);

  const h = await install();
  const both = await Promise.all([h.ctl('start'), h.ctl('start')]);
  assert.deepEqual(both.map((r) => r.code), [0, 0], both.map((r) => r.stderr).join());
  assert.equal(both.filter((r) => /helper started/.test(r.stdout)).length, 1);
  assert.equal((await h.ctl('stop')).code, 0);
  assert.equal((await h.ctl('status')).code, 3);
});

test('stop never signals a process that is not the helper', async () => {
  const h = await install();
  // The hard case: a program that only mentions the helper's path.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', join(h.dir, 'metaskills-helper.mjs')], { stdio: 'ignore' });
  try {
    writeFileSync(join(h.dir, 'helper.pid'), `${other.pid}\n`);
    const r = await h.ctl('stop');
    assert.equal(r.code, 0);
    assert.match(r.stdout, /not running/);
    await sleep(200);
    assert.ok(alive(other.pid));
    // start is not fooled by the same stale pid either.
    writeFileSync(join(h.dir, 'helper.pid'), `${other.pid}\n`);
    assert.match((await h.ctl('start')).stdout, /helper started/);
    const { pid } = { pid: h.pid() };
    assert.notEqual(pid, other.pid);
    assert.equal((await h.ctl('stop')).code, 0);
    assert.ok(!alive(pid));
    assert.ok(!existsSync(join(h.dir, 'helper.pid')));
  } finally { other.kill('SIGKILL'); }
});

test('start fails with a reason when another program holds the port, and never sends it the token', async () => {
  const h = await install();
  const seen = [];
  const squatter = createServer((req, res) => { seen.push(req.headers.authorization); res.end('{}'); });
  await new Promise((r) => { squatter.listen(h.config().port, '127.0.0.1', r); });
  try {
    const r = await h.ctl('start');
    assert.equal(r.code, 1);
    assert.match(r.stderr, /did not start/);
    assert.deepEqual(seen, []);
  } finally { squatter.close(); }
});

test('rotate-token replaces the token in both files and restarts a running helper', async () => {
  const h = await install();
  assert.equal((await h.ctl('start')).code, 0);
  const old = h.config().token;
  const r = await h.installer('--rotate-token');
  assert.equal(r.code, 0, r.stderr);
  const { token } = h.config();
  assert.notEqual(token, old);
  assert.ok(!(r.stdout + r.stderr).includes(token));
  assert.equal(readFileSync(join(h.dir, 'helper.env'), 'utf8'), `METASKILLS_HELPER_TOKEN=${token}\n`);
  assert.equal((await call(h)).status, 200);
  assert.equal((await call(h, { headers: { authorization: `Bearer ${old}` } })).status, 401);
  assert.equal((await h.ctl('stop')).code, 0);
});

test('a config file others can read is refused', async () => {
  const h = await install();
  chmodSync(join(h.dir, 'config.json'), 0o644);
  const r = await h.ctl('start');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /only you can read/);
});

test('the helper ends by itself when idle, but not during a run or while it is asked for its status', async () => {
  const h = await install({ limits: { idleExitMs: 1200, runTimeoutMs: 3000, statusCacheMs: 60000 } });
  assert.equal((await h.ctl('start')).code, 0);
  const pid = h.pid();
  for (let i = 0; i < 5; i += 1) { await sleep(400); assert.equal((await call(h)).status, 200); }
  // Longer than the idle limit, without any other request.
  assert.equal(last(await post(h, job({ input: 'scenario:hang' }))).code, 'timeout');
  assert.ok(alive(pid));
  // Requests without the token do not keep it alive.
  const end = Date.now() + 5000;
  while (alive(pid) && Date.now() < end) { await call(h, { headers: { authorization: 'Bearer x' } }).catch(() => {}); await sleep(100); }
  assert.ok(!alive(pid));
  assert.ok(!existsSync(join(h.dir, 'helper.pid')));
});

// --- leftovers ------------------------------------------------------------------------------

const stubPids = async (h) => (await until(() => existsSync(join(h.bin, 'pids')) && readFileSync(join(h.bin, 'pids'), 'utf8'), 'the stub')).split(' ').map(Number);
const runFolders = (h) => readdirSync(join(h.dir, 'runs')).filter((f) => !f.startsWith('.'));

test('stopping during a status check ends the check and what it started', async () => {
  const h = await install({ limits: { statusCacheMs: 1 } });
  assert.equal((await h.ctl('start')).code, 0);
  writeFileSync(join(h.bin, 'probe-hang'), '');
  assert.equal((await call(h)).status, 200, 'a slow check is answered from the last one');
  const pids = await stubPids(h);
  assert.ok(pids.every(alive));
  assert.equal((await h.ctl('stop')).code, 0);
  await until(() => !pids.some(alive), 'the check to end');
  assert.deepEqual(runFolders(h), []);
});

test('a killed helper\'s program and prompt are cleared by the next stop, and by the next start', async () => {
  for (const verb of ['stop', 'start']) {
    const h = await install();
    assert.equal((await h.ctl('start')).code, 0);
    const lost = post(h, job({ input: 'scenario:hang' })).catch(() => {});
    const pids = await stubPids(h);
    const helper = h.pid();
    process.kill(helper, 'SIGKILL');
    await lost;
    await until(() => !alive(helper), 'the helper to end');
    assert.ok(pids.every(alive), 'the program outlives a killed helper');
    assert.equal(runFolders(h).length, 1);
    assert.equal((await h.ctl(verb)).code, 0);
    await until(() => !pids.some(alive), `${verb} to end the program`);
    assert.deepEqual(runFolders(h).filter((f) => !f.startsWith('probe-')), []);
    assert.equal((await h.ctl('stop')).code, 0);
  }
});

test('a saved pid that now belongs to something else is left alone', async () => {
  const h = await install();
  assert.equal((await h.ctl('start')).code, 0);
  const lost = post(h, job({ input: 'scenario:hang' })).catch(() => {});
  const pids = await stubPids(h);
  process.kill(h.pid(), 'SIGKILL');
  await lost;
  const [name] = runFolders(h);
  const real = JSON.parse(readFileSync(join(h.dir, 'runs', name, 'child.json'), 'utf8'));
  assert.equal(real.pid, pids[0]);
  try {
    // One detail wrong at a time, for a process that is really there.
    for (const wrong of [{ started: 'Mon Jan  1 00:00:00 2001' }, { program: '/bin/sleep' }, { program: null }, { pid: pids[1] }]) {
      const dir = join(h.dir, 'runs', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'child.json'), JSON.stringify({ ...real, ...wrong }));
      assert.equal((await h.ctl('stop')).code, 0);
      assert.ok(pids.every(alive), JSON.stringify(wrong));
      assert.deepEqual(runFolders(h), [], 'the folder goes either way');
    }
  } finally { process.kill(-real.pid, 'SIGKILL'); }
});

test('without its pid file a running helper is still found, reported and stopped', async () => {
  const h = await install();
  assert.equal((await h.ctl('start')).code, 0);
  const pid = h.pid();
  rmSync(join(h.dir, 'helper.pid'));
  assert.match((await h.ctl('status')).stdout, new RegExp(`running \\(pid ${pid},`));
  assert.match((await h.ctl('start')).stdout, /already running/);
  assert.match((await h.ctl('stop')).stdout, /helper stopped/);
  assert.ok(!alive(pid));
  assert.match((await h.ctl('stop')).stdout, /not running: no process of yours/);
});

test('an update still stops the old helper when its Node.js has moved', async () => {
  const h = await install();
  assert.equal((await h.ctl('start')).code, 0);
  const pid = h.pid();
  const ctl = join(h.dir, 'helperctl');
  writeFileSync(ctl, readFileSync(ctl, 'utf8').replace(/^NODE=.*$/m, 'NODE=/nonexistent/node'));
  assert.notEqual((await h.ctl('status')).code, 0);
  const r = await h.installer();
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!alive(pid));
});

// --- messages -------------------------------------------------------------------------------

test('a hostile message of 1 MB is made safe in under 100 ms', () => {
  const MB = 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(MB / unit.length));
  for (const unit of ['a', 'a.', 'a@', 'a-', 'eyJaaaaa-', 'eyJaaaaa.', 'sk-', 'Bearer ', 'Bearer', ' ', 'aA1', '/Users/', 'a.a@a.a ', 'x@y.zz ']) {
    for (const text of [fill(unit), ` ${fill(unit)}`, fill(unit).slice(0, 19_000) + fill(' b')]) {
      const t = performance.now();
      const out = safeMessage(text, 'f'.repeat(64));
      const ms = performance.now() - t;
      assert.ok(ms < 100, `${JSON.stringify(unit)}: ${Math.round(ms)} ms`);
      assert.ok(out.length <= 300);
    }
  }
});

test('messages lose keys and addresses, even where a long one is cut', () => {
  const token = 'f'.repeat(64);
  const out = safeMessage(`a first.last+tag@mail.example.com b ${token} c eyJhbGciOi.eyJzdWIiOi.c2lnbmF0 d Bearer abcdefgh123 e`, token);
  assert.equal(out, 'a [REDACTED] b [REDACTED] c [REDACTED] d Bearer [REDACTED] e');
  // Redaction shortens this enough to bring the cut into view; half a key must not be there.
  const long = `${`${'a'.repeat(1990)}@example.com `.repeat(9)}${'b'.repeat(1960)}@x.com sk-ant-${'q'.repeat(400)}`;
  assert.doesNotMatch(safeMessage(long, token), /sk-|qq/);
});

test('global Codex instructions are detected by existence alone', () => {
  const home = mkdtempSync(join(ROOT, 'home-'));
  assert.equal(codexGlobalInstructions(home), false);
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex', 'AGENTS.md'), 'private', { mode: 0o000 });
  assert.equal(codexGlobalInstructions(home), true);
});

// --- access ---------------------------------------------------------------------------------

test('401 without the right token; 403 for another Host or any Origin', async () => {
  const { port, token } = main.config();
  for (const authorization of ['', 'Bearer', `Bearer ${token}x`, `Bearer ${token.slice(1)}`, token]) {
    assert.equal((await call(main, { headers: { authorization } })).status, 401, authorization.replace(token, '<token>'));
  }
  for (const host of [`localhost:${port}`, '127.0.0.1', `evil.example:${port}`]) assert.equal((await call(main, { headers: { host } })).status, 403, host);
  for (const origin of [`http://127.0.0.1:${port}`, 'null', '']) assert.equal((await call(main, { headers: { origin } })).status, 403, `origin "${origin}"`);
  assert.equal((await call(main, { headers: { host: `host.docker.internal:${port}` } })).status, 200);
  assert.equal((await call(main, { path: '/v1/other' })).status, 404);
  assert.equal((await call(main, { path: '/v1/run' })).status, 405);
});

test('status has exactly the documented fields and nothing personal', async () => {
  const r = await call(main);
  const { runsToday, codexGlobalInstructions: global, ...rest } = r.lines[0];
  assert.ok(Number.isInteger(runsToday));
  assert.equal(typeof global, 'boolean');
  assert.deepEqual(rest, {
    version: '1.0.0', maxRunsPerDay: 200,
    harnesses: { claude: { installed: true, version: '2.1.358', signedIn: true, plan: 'max' }, codex: { installed: true, version: '0.179.0', signedIn: true } },
  });
  const probes = readFileSync(join(main.bin, 'probes'), 'utf8');
  await call(main);
  assert.equal(readFileSync(join(main.bin, 'probes'), 'utf8'), probes, 'a second call within 30 s uses the cache');
});

test('400 for every malformed run, and no program starts', async () => {
  const started = main.calls().length;
  const { schema, ...noSchema } = job();
  const bad = {
    'unknown key': { ...job(), args: ['--x'] },
    'missing key': noSchema,
    'flag as model': job({ model: '--x' }),
    'other program\'s model': job({ model: 'gpt-5.6-luna' }),
    'model with a newline': job({ model: 'claude-x\n' }),
    'job agent': job({ job: 'agent' }),
    'inherited name as harness': job({ harness: 'constructor' }),
    'harness as array': job({ harness: ['claude'] }),
    effort: job({ effort: 'huge' }),
    'path as requestId': job({ requestId: '../../x' }),
    'empty input': job({ input: '' }),
    'system not text': job({ system: null }),
    'schema as text': job({ schema: '{}' }),
    'schema too large': job({ schema: { description: 'x'.repeat(65 * 1024) } }),
    'not an object': [],
    'not JSON': '{',
    '__proto__ key': JSON.stringify(job()).replace('{', '{"__proto__":{},'),
  };
  for (const [name, body] of Object.entries(bad)) {
    const r = await post(main, body);
    assert.equal(r.status, 400, name);
    assert.equal(r.lines[0].code, 'bad-request', name);
  }
  assert.equal((await post(main, job(), { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal(main.calls().length, started);
});

// --- runs -----------------------------------------------------------------------------------

const ENV_BOTH = ['HOME', 'LANG', 'LOGNAME', 'METASKILLS_EVAL_RUN', 'METASKILLS_HUB_RUN', 'PATH', 'TMPDIR', 'USER'];
/** macOS itself adds this one to every process that uses CoreFoundation. */
const envNames = (c) => Object.keys(c.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').sort();

test('claude gets exactly the specified arguments, environment, folder and input', async () => {
  const body = job({ schema: SCHEMA });
  const r = await post(main, body);
  const c = main.calls().at(-1);
  const dir = join(main.dir, 'runs', body.requestId);
  assert.deepEqual(c.args, [
    '-p', '--safe-mode', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', '', '--disallowedTools', 'mcp__*', '--disable-slash-commands', '--no-chrome', '--no-session-persistence',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--system-prompt-file', `${dir}/system.txt`,
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--model', 'claude-haiku-5-5', '--effort', 'low', '--json-schema', JSON.stringify(SCHEMA),
  ]);
  assert.deepEqual(envNames(c), [...ENV_BOTH, 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'DISABLE_AUTOUPDATER'].sort());
  assert.equal(c.env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(c.env.TMPDIR, dir);
  assert.equal(c.cwd, `${dir}/cwd`);
  assert.deepEqual(c.cwdFiles, []);
  assert.equal(c.runMode, 0o700);
  assert.equal(c.system, 'SYSTEM-TEXT');
  assert.equal(c.input, '[metaskills-hub-run]\nPROMPT-TEXT');
  assert.ok(!existsSync(dir), 'the run folder is deleted');

  assert.equal(r.status, 200);
  assert.ok(r.lines.some((l) => l.type === 'progress' && l.kind === 'text' && l.text === 'Hel'));
  assert.equal(r.lines.filter((l) => l.type === 'result' || l.type === 'error').length, 1);
  const { durationMs, ...result } = last(r);
  assert.ok(durationMs >= 0);
  assert.deepEqual(result, {
    type: 'result', text: 'Hello \u00e9', structured: { title: 'ok' }, model: 'claude-haiku-5-5', modelSource: 'reported',
    usage: { input: 2, output: 188, cacheRead: 5, cacheWrite: 1170 }, listPriceUsd: 0.0003, stopReason: 'end_turn', toolAttempts: 1,
  });
});

test('codex gets exactly the specified arguments and environment', async () => {
  const body = codexJob({ schema: SCHEMA });
  const r = await post(main, body);
  const c = main.calls().at(-1);
  const dir = join(main.dir, 'runs', body.requestId);
  const off = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation',
    'in_app_browser', 'goals', 'tool_suggest', 'remote_plugin', 'view_image', 'skill_mcp_dependency_install', 'workspace_dependencies', 'code_mode_host', 'sleep_tool'];
  assert.deepEqual(c.args, [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--strict-config', '--no-subagents',
    '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never', '-C', `${dir}/cwd`,
    ...off.flatMap((f) => ['--disable', f]),
    '-c', `model_instructions_file="${dir}/system.txt"`, '-c', 'model_reasoning_effort="low"', '-c', 'approval_policy="never"',
    '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0', '-c', 'skills.include_instructions=false',
    '-c', 'include_permissions_instructions=false', '-c', 'include_environment_context=false', '-c', 'include_apps_instructions=false',
    '--model', 'gpt-5.6-luna', '--output-schema', `${dir}/schema.json`, '-o', `${dir}/last.txt`, '-',
  ]);
  assert.deepEqual(envNames(c), ENV_BOTH);
  assert.deepEqual(JSON.parse(c.schemaFile), SCHEMA);
  const { durationMs, ...result } = last(r);
  assert.deepEqual(result, {
    type: 'result', text: '{"title":"ok"}', structured: { title: 'ok' }, model: 'gpt-5.6-luna', modelSource: 'requested',
    usage: { input: 2296, output: 189, cacheRead: 2210, cacheWrite: 0 }, listPriceUsd: null, stopReason: null, toolAttempts: 1,
  });
});

test('without a schema neither program is given one, and structured is null', async () => {
  for (const [make, option] of [[job, '--json-schema'], [codexJob, '--output-schema']]) {
    const r = await post(main, make());
    assert.equal(last(r).type, 'result');
    assert.equal(last(r).structured, null);
    assert.ok(!main.calls().at(-1).args.includes(option));
  }
});

test('a program that starts with more than it should is stopped', async () => {
  for (const s of ['extra-tool', 'mcp', 'plugin', 'no-init']) assert.equal(last(await post(main, job({ input: `scenario:${s}` }))).code, 'unexpected-setup', s);
  for (const s of ['command-execution', 'mcp-tool-call', 'file-change', 'web-search', 'todo-list', 'made-up-later']) {
    assert.equal(last(await post(main, codexJob({ input: `scenario:item-${s}` }))).code, 'unexpected-setup', s);
  }
});

test('each failure has its own code', async () => {
  const rate = last(await post(main, job({ input: 'scenario:rate' })));
  assert.equal(rate.code, 'usage-limit');
  assert.equal(rate.resetsAt, new Date(1798459200 * 1000).toISOString());
  assert.equal(last(await post(main, job({ input: 'scenario:http-limit' }))).code, 'usage-limit');
  assert.equal(last(await post(main, codexJob({ input: 'scenario:usage' }))).code, 'usage-limit');
  assert.equal(last(await post(main, job({ input: 'scenario:signed-out' }))).code, 'signed-out');
  for (const make of [job, codexJob]) assert.equal(last(await post(main, make({ input: 'scenario:no-structured', schema: SCHEMA }))).code, 'no-structured-output');
  const codex = last(await post(main, codexJob({ input: 'scenario:boom' })));
  assert.deepEqual([codex.code, codex.message], ['cli-error', 'Invalid schema']);

  const boom = last(await post(main, job({ input: 'scenario:boom' })));
  assert.equal(boom.code, 'cli-error');
  assert.equal(boom.message.length, 300);
  assert.doesNotMatch(boom.message, /example\.com|someone|a1B2/);
});

test('an unexplained failure while signed out is reported as signed out', async () => {
  writeFileSync(join(main.bin, 'signed-out'), '');
  try {
    for (const make of [job, codexJob]) assert.equal(last(await post(main, make({ input: 'scenario:boom' }))).code, 'signed-out');
    const s = (await call(main)).lines[0].harnesses;
    assert.deepEqual([s.claude.signedIn, s.codex.signedIn], [false, false]);
  } finally { rmSync(join(main.bin, 'signed-out')); }
});

test('disconnecting kills the program and everything it started', async () => {
  const stop = new AbortController();
  const gone = post(main, job({ input: 'scenario:hang' }), { signal: stop.signal }).catch((e) => e.name);
  const pids = (await until(() => existsSync(join(main.bin, 'pids')) && readFileSync(join(main.bin, 'pids'), 'utf8'), 'the stub')).split(' ').map(Number);
  assert.ok(pids.every(alive));
  stop.abort();
  assert.equal(await gone, 'AbortError');
  await until(() => !pids.some(alive), 'both processes to end');
  await until(() => readdirSync(join(main.dir, 'runs')).filter((f) => !f.startsWith('.')).length === 0, 'the run folder to go');
  rmSync(join(main.bin, 'pids'));
});

test('stopping the helper ends a run in progress and tells the hub', async () => {
  const h = await install();
  assert.equal((await h.ctl('start')).code, 0);
  const pending = post(h, job({ input: 'scenario:hang' }));
  const pids = (await until(() => existsSync(join(h.bin, 'pids')) && readFileSync(join(h.bin, 'pids'), 'utf8'), 'the stub')).split(' ').map(Number);
  assert.equal((await h.ctl('stop')).code, 0);
  assert.equal(last(await pending).code, 'cancelled');
  assert.ok(!pids.some(alive));
});

test('body, output, time, queue and daily limits each trip; pings keep a waiting call alive', async () => {
  const h = await install({ limits: { maxBodyBytes: 4096, maxOutputBytes: 200_000, runTimeoutMs: 1500, maxConcurrent: 1, maxQueued: 1, maxRunsPerDay: 4, pingMs: 200 } });
  assert.equal((await h.ctl('start')).code, 0);
  assert.equal((await post(h, job({ input: 'x'.repeat(5000) }))).status, 413);
  // Without a content-length the size is only known while reading.
  assert.equal((await post(h, job({ input: 'x'.repeat(5000) }), { headers: { 'transfer-encoding': 'chunked' } })).status, 413);

  assert.equal(last(await post(h, job({ input: 'scenario:flood' }))).code, 'output-limit');

  const waiting = [];
  const first = post(h, job({ input: 'scenario:hang' }));
  await until(() => existsSync(join(h.bin, 'pids')), 'the first run');
  const second = post(h, job(), { onLine: (l) => waiting.push(l) });
  await until(() => waiting.length, 'the second run to queue');
  const third = await post(h, job());
  assert.deepEqual([third.status, third.lines[0].code], [429, 'busy']);
  const timedOut = last(await first);
  assert.equal(timedOut.code, 'timeout');
  assert.match(timedOut.message, /limit of 2 seconds/);
  const r = await second;
  assert.equal(last(r).type, 'result');
  assert.ok(r.lines.some((l) => l.type === 'ping'));
  assert.match(waiting[0].text, /Waiting/);

  // Three used (a refused call costs nothing); the fourth is the last, and a restart gives none back.
  assert.equal((await call(h)).lines[0].runsToday, 3);
  assert.equal(last(await post(h, job())).type, 'result');
  assert.equal((await h.ctl('stop')).code, 0);
  assert.equal((await h.ctl('start')).code, 0);
  const over = await post(h, job());
  assert.deepEqual([over.status, over.lines[0].code], [429, 'daily-limit']);

  // Yesterday's count does not carry over, and a damaged one is never read as zero.
  writeFileSync(join(h.dir, 'runs.json'), '{"day":"2001-01-01","count":4}');
  assert.equal(last(await post(h, job())).type, 'result');
  writeFileSync(join(h.dir, 'runs.json'), 'x');
  assert.equal((await post(h, job())).status, 500);
  assert.equal((await h.ctl('stop')).code, 0);
});

test('a missing program is reported, and a program behind a link may be updated', async () => {
  const h = await install();
  symlinkSync(join(h.bin, 'claude'), join(h.bin, 'link'));
  h.edit((c) => { c.programs = { claude: join(h.bin, 'link'), codex: null }; });
  assert.equal((await h.ctl('start')).code, 0);
  assert.deepEqual((await call(h)).lines[0].harnesses.codex, { installed: false, version: null, signedIn: false });
  assert.equal((await post(h, codexJob())).lines[0].code, 'not-installed');
  rmSync(join(h.bin, 'link'));
  assert.equal((await post(h, job())).lines[0].code, 'not-installed');
  assert.equal((await call(h)).lines[0].runsToday, 0);
  assert.equal((await h.ctl('stop')).code, 0);
});

test('the log says what ran and holds no prompt, reply, token or email', () => {
  const log = main.log();
  const entry = log.trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.harness);
  assert.deepEqual(Object.keys(entry), ['time', 'harness', 'job', 'model', 'code', 'durationMs']);
  for (const s of ['PROMPT-TEXT', 'SYSTEM-TEXT', 'scenario', 'Hello', 'title', 'example.com', main.config().token]) assert.ok(!log.includes(s), s.slice(0, 12));
  assert.equal(statSync(join(main.dir, 'helper.log')).mode & 0o777, 0o600);
});
