/**
 * metaskills-helper.mjs — runs the installed Claude Code or Codex program for the containerised hub.
 *
 * The hub in the container has no sign-in and cannot start a program on the Mac. This file can, and
 * is kept narrow on purpose: two pinned programs, one fixed argument list each, no tools, an empty
 * folder to run in, and only model, effort, prompt and reply schema chosen by the caller.
 *
 * One file with no dependencies, because install.sh COPIES it out of the checkout and only that copy
 * runs. Everything it reads or writes is in its own folder.
 *
 *   serve                 the HTTP service (started by `start`, never by hand)
 *   start | stop | status | rotate-token      what `helperctl` calls
 *   configure <claude path or ''> <codex path or ''>      what install.sh calls
 */

import { createServer, request as httpRequest } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  accessSync, appendFileSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const SCRIPT = realpathSync(fileURLToPath(import.meta.url));
const DIR = dirname(SCRIPT);
const CONFIG_PATH = join(DIR, 'config.json');
const ENV_PATH = join(DIR, 'helper.env');
const PID_PATH = join(DIR, 'helper.pid');
const COUNT_PATH = join(DIR, 'runs.json');
const LOG_PATH = join(DIR, 'helper.log');
const RUNS_DIR = join(DIR, 'runs');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8097;
const DEFAULT_LIMITS = {
  maxRunsPerDay: 200,
  maxConcurrent: 2,
  maxQueued: 8,
  maxBodyBytes: 8 * 1024 * 1024,
  maxOutputBytes: 16 * 1024 * 1024,
  runTimeoutMs: 600_000,
  idleExitMs: 600_000,
  pingMs: 10_000,
  statusCacheMs: 30_000,
};
const MAX_SCHEMA_BYTES = 64 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 3000;
const PROBE_TIMEOUT_MS = 10_000;
/** The hub gives up on a status call after 3 s, so a slow probe is answered from the last one. */
const PROBE_WAIT_MS = 2000;
const MAX_PROBE_BYTES = 1024 * 1024;
/** The most of a program's message that is ever searched; 300 characters of it are shown. */
const MAX_MESSAGE_CHARS = 20_000;

const HARNESSES = { claude: 'Claude Code', codex: 'Codex' };
const MODEL_PREFIX = { claude: 'claude-', codex: 'gpt-' };
const JOBS = ['author', 'autofix', 'chat', 'tests', 'probes', 'atlas', 'summaries', 'judge'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const RUN_KEYS = ['requestId', 'harness', 'job', 'model', 'effort', 'system', 'input', 'schema'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUB_RUN_MARK = '[metaskills-hub-run]';

const CODEX_DISABLED = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'browser_use', 'browser_use_external', 'computer_use',
  'image_generation', 'in_app_browser', 'goals', 'tool_suggest', 'remote_plugin', 'view_image',
  'skill_mcp_dependency_install', 'workspace_dependencies', 'code_mode_host', 'sleep_tool',
];
/** The only Codex items a plain reply is made of. Any other kind, known or new, fails the run. */
const CODEX_ALLOWED_ITEMS = new Set(['agent_message', 'reasoning', 'error', 'tool_call']);

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

class HelperError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

// ---------------------------------------------------------------------------------------------
// Files in the helper's folder
// ---------------------------------------------------------------------------------------------

function writePrivate(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}

function loadConfig() {
  let st;
  try { st = lstatSync(CONFIG_PATH); } catch { throw new Error('config.json is missing; run helper/install.sh again'); }
  if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
    throw new Error('config.json must be a file that only you can read (chmod 600)');
  }
  let raw;
  // Not the parser's own message: it quotes the text, and the text holds the token.
  try { raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { throw new Error('config.json is not valid JSON'); }
  if (!isObject(raw)) throw new Error('config.json is not an object');
  if (typeof raw.token !== 'string' || !/^[0-9a-f]{64}$/.test(raw.token)) throw new Error('config.json has no valid token');
  const port = raw.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('config.json: port is not valid');
  const programs = {};
  for (const h of Object.keys(HARNESSES)) {
    const p = raw.programs?.[h] ?? null;
    if (p !== null && (typeof p !== 'string' || !isAbsolute(p))) throw new Error(`config.json: programs.${h} must be a full path or null`);
    programs[h] = p;
  }
  const limits = { ...DEFAULT_LIMITS };
  for (const [k, v] of Object.entries(raw.limits ?? {})) {
    if (!Object.hasOwn(DEFAULT_LIMITS, k)) throw new Error('config.json: limits has an unknown name');
    // setTimeout runs at once for anything above 2^31-1, which would turn a long limit into none.
    if (!Number.isInteger(v) || v < (k === 'maxQueued' ? 0 : 1) || v > 2 ** 31 - 1) throw new Error(`config.json: limits.${k} is not valid`);
    limits[k] = v;
  }
  return { token: raw.token, port, programs, limits };
}

function saveConfig({ token, port, programs, limits }) {
  writePrivate(CONFIG_PATH, `${JSON.stringify({ token, port, programs, limits }, null, 2)}\n`);
  writePrivate(ENV_PATH, `METASKILLS_HELPER_TOKEN=${token}\n`);
}

const newToken = () => randomBytes(32).toString('hex');

function configure([claude = '', codex = '']) {
  let old = {};
  try { lstatSync(CONFIG_PATH); old = loadConfig(); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  saveConfig({
    token: old.token ?? newToken(),
    port: old.port ?? DEFAULT_PORT,
    programs: { claude: claude || null, codex: codex || null },
    limits: old.limits ?? DEFAULT_LIMITS,
  });
}

/** Never given a prompt, reply, token or program message: callers pass codes and validated names. */
function log(entry) {
  try { appendFileSync(LOG_PATH, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 }); } catch { /* a full disk must not stop a run */ }
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Runs counted today. An unreadable file throws: guessing 0 would lift the daily limit. */
function runsToday() {
  let text;
  try { text = readFileSync(COUNT_PATH, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  const c = JSON.parse(text);
  if (!isObject(c) || typeof c.day !== 'string' || !Number.isInteger(c.count) || c.count < 0) throw new Error('bad count');
  return c.day === today() ? c.count : 0;
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

/** Run a system tool. Returns null on a non-zero exit (ps and lsof: nothing matched). */
function systemTool(path, args) {
  try {
    return execFileSync(path, args, {
      encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', TZ: 'UTC' },
    });
  } catch (err) {
    if (Number.isInteger(err.status)) return null;
    throw new Error(`${path} could not be run`);
  }
}

/** What tells one process from a later one with the same number, or null when it is gone. The file it
 *  runs comes from lsof, because a program can rename itself in ps, and Claude Code does. */
function identify(pid) {
  const m = /^\s*(\d+)\s+(\d+)\s+(\S.*\S)\s*$/.exec(systemTool('/bin/ps', ['-o', 'uid=,pgid=,lstart=', '-p', String(pid)]) ?? '');
  if (!m) return null;
  const program = /^n(\/.*)$/m.exec(systemTool('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn']) ?? '')?.[1] ?? null;
  return { uid: Number(m[1]), pgid: Number(m[2]), started: m[3], program };
}

/** Signal a program and everything it started. */
function killGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch { /* already gone */ }
}
const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

/** Groups this process started that have not ended: pid -> 'run' or 'probe'. */
const live = new Map();
let closing = false;

/** Start a pinned program in its own process group, and note in its folder who it is, so that a later
 *  helper can end it if this one is killed first. */
function spawnGroup(kind, path, args, harness, dir) {
  if (closing) throw new HelperError('cancelled', 'The helper is stopping.');
  const child = spawn(path, args, { cwd: join(dir, 'cwd'), env: childEnv(harness, dir), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {}); // it may exit before reading everything
  if (child.pid === undefined) return child;
  live.set(child.pid, kind);
  child.on('exit', () => {
    // Whatever it left behind goes too, and with it any hold on the output pipes.
    killGroup(child.pid, 'SIGKILL');
    live.delete(child.pid);
    setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 2000).unref();
  });
  try {
    const id = identify(child.pid);
    if (id) writePrivate(join(dir, 'child.json'), JSON.stringify({ pid: child.pid, started: id.started, program: id.program }));
  } catch { /* the run goes on; only a crash of the helper would miss it */ }
  return child;
}

/** End programs a killed helper left running and delete their folders, prompts included. A saved pid
 *  is only signalled when the user, the program file and the start time all still match. */
function clearRuns() {
  let names;
  try { names = readdirSync(RUNS_DIR); } catch { return; }
  for (const name of names) {
    if (!UUID.test(name) && !name.startsWith('probe-')) continue;
    const dir = join(RUNS_DIR, name);
    try {
      const saved = JSON.parse(readFileSync(join(dir, 'child.json'), 'utf8'));
      if (Number.isInteger(saved?.pid) && saved.pid > 1 && typeof saved.program === 'string') {
        const now = identify(saved.pid);
        if (now && now.uid === process.getuid() && now.pgid === saved.pid && now.started === saved.started && now.program === saved.program) {
          killGroup(saved.pid, 'SIGKILL');
          for (let i = 0; i < 100 && groupAlive(saved.pid); i += 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          log({ event: 'leftover-ended' });
        }
      }
    } catch { /* no note, or not readable: nothing that can be verified */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Programs
// ---------------------------------------------------------------------------------------------

/** The whole environment a program gets. Nothing is inherited, so no API key can leak into it. */
function childEnv(harness, tmp) {
  const u = userInfo();
  return {
    HOME: u.homedir,
    USER: u.username,
    LOGNAME: u.username,
    LANG: 'en_US.UTF-8',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: tmp,
    METASKILLS_HUB_RUN: '1',
    METASKILLS_EVAL_RUN: '1',
    ...(harness === 'claude' ? { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', DISABLE_AUTOUPDATER: '1' } : {}),
  };
}

function claudeArgs(run, dir) {
  return [
    '-p', '--safe-mode', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', '', '--disallowedTools', 'mcp__*', '--disable-slash-commands', '--no-chrome', '--no-session-persistence',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--system-prompt-file', join(dir, 'system.txt'),
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--model', run.model, '--effort', run.effort,
    ...(run.schema ? ['--json-schema', JSON.stringify(run.schema)] : []),
  ];
}

function codexArgs(run, dir) {
  const set = [
    `model_instructions_file=${JSON.stringify(join(dir, 'system.txt'))}`,
    `model_reasoning_effort=${JSON.stringify(run.effort)}`,
    'approval_policy="never"',
    'web_search="disabled"',
    'project_doc_max_bytes=0',
    'skills.include_instructions=false',
    'include_permissions_instructions=false',
    'include_environment_context=false',
    'include_apps_instructions=false',
  ];
  return [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--strict-config', '--no-subagents',
    '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never', '-C', join(dir, 'cwd'),
    ...CODEX_DISABLED.flatMap((f) => ['--disable', f]),
    ...set.flatMap((kv) => ['-c', kv]),
    '--model', run.model,
    ...(run.schema ? ['--output-schema', join(dir, 'schema.json')] : []),
    '-o', join(dir, 'last.txt'), '-',
  ];
}

function isInstalled(path) {
  if (!path) return false;
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}

/** One short status command. Resolves { code, stdout }; code is null when it did not finish. */
function probeCommand(harness, path, args) {
  return new Promise((resolve) => {
    let dir;
    try {
      dir = mkdtempSync(join(RUNS_DIR, 'probe-'));
      mkdirSync(join(dir, 'cwd'));
    } catch { resolve({ code: null, stdout: '' }); return; }
    let child;
    let stdout = '';
    let code = null;
    const done = () => { rmSync(dir, { recursive: true, force: true }); resolve({ code, stdout }); };
    try { child = spawnGroup('probe', path, args, harness, dir); } catch { done(); return; }
    if (child.pid === undefined) { child.on('error', done); return; }
    let cut = false;
    const end = () => { cut = true; killGroup(child.pid, 'SIGKILL'); };
    const timer = setTimeout(end, PROBE_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; if (stdout.length > MAX_PROBE_BYTES) end(); });
    child.stderr.resume();
    child.on('error', () => {});
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      if (!cut) code = exitCode;
      done();
    });
    child.stdin.end();
  });
}

async function probeHarness(harness, path) {
  if (!isInstalled(path)) {
    return { installed: false, version: null, signedIn: false, ...(harness === 'claude' ? { plan: null } : {}) };
  }
  const [ver, auth] = await Promise.all([
    probeCommand(harness, path, ['--version']),
    probeCommand(harness, path, harness === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status']),
  ]);
  const version = ver.code === 0 ? (ver.stdout.match(/\d+\.\d+\.\d+[\w.-]{0,40}/)?.[0] ?? null) : null;
  if (harness === 'codex') return { installed: true, version, signedIn: auth.code === 0 ? true : (auth.code === 1 ? false : null) };
  // That JSON also holds the email and the organization. Only these two fields leave this function.
  let signedIn = null;
  let plan = null;
  try {
    const j = JSON.parse(auth.stdout);
    if (typeof j.loggedIn === 'boolean') signedIn = j.loggedIn;
    if (typeof j.subscriptionType === 'string' && /^[a-z0-9_ -]{1,40}$/i.test(j.subscriptionType)) plan = j.subscriptionType;
  } catch { /* unknown stays null */ }
  return { installed: true, version, signedIn, plan };
}

/**
 * A program's own message, made safe to show: secrets and personal details out, THEN cut to 300,
 * because cutting first could leave half a key that no pattern matches. The hub redacts it again.
 * The text can be megabytes long and hostile, so its length is capped before any pattern runs and no
 * pattern may scan the same text once per starting point.
 */
export function safeMessage(text, token) {
  let s = String(text ?? '');
  if (s.length > MAX_MESSAGE_CHARS) {
    // Back to a space, so the cut never leaves half a key either.
    let end = MAX_MESSAGE_CHARS;
    while (end > 0 && !/\s/.test(s[end - 1])) end -= 1;
    s = end ? s.slice(0, end) : 'The program sent a message too long to show.';
  }
  return s
    .replaceAll(token, '[REDACTED]')
    .replace(/\beyJ[\w.-]{15,}/g, '[REDACTED]')
    .replace(/\b(?:sk|rk|gh[posru]|github_pat|xox[baprs]|npm)[-_][\w-]{10,}/g, '[REDACTED]')
    .replace(/\b(Bearer)\s+[\w\-.=+/]{8,}/gi, '$1 [REDACTED]')
    .replace(/(?<![\w.%+-])[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, '[REDACTED]')
    .replace(/\/(?:home|Users)\/[^/\s"']+/g, '~')
    .replace(/\b(?=\w*\d)(?=\w*[a-z])(?=\w*[A-Z])\w{24,}\b/g, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** Whether Codex will add the owner's own global instructions to every run: it has no setting that
 *  turns them off. Only whether the file exists; it is never opened. */
export function codexGlobalInstructions(home) {
  return existsSync(join(home, '.codex', 'AGENTS.md'));
}

const isoFromSeconds = (s) => (Number.isFinite(s) && s > 0 && s < 1e11 ? new Date(s * 1000).toISOString() : null);

/**
 * Readers turn a program's event stream into progress and one outcome.
 *   event(e)   -> throws HelperError to stop the run at once
 *   finish({exitCode, stderr, dir}) -> the result body, or throws HelperError
 */
function claudeReader(run, progress) {
  let sawInit = false;
  let limit = null;
  let result = null;
  let served = null;
  let toolAttempts = 0;
  let block = null;
  const unexpected = (what) => new HelperError('unexpected-setup', `Claude Code started with ${what}, so the run was stopped.`);

  function checkInit(e) {
    if (!Array.isArray(e.tools) || !Array.isArray(e.mcp_servers) || !Array.isArray(e.plugins)) throw unexpected('a setup the helper cannot read');
    if (e.tools.some((t) => t !== 'StructuredOutput')) throw unexpected('tools enabled');
    if (e.mcp_servers.length) throw unexpected('MCP servers');
    if (e.plugins.some((p) => p?.path !== 'builtin')) throw unexpected('plugins that are not built in');
    sawInit = true;
  }

  return {
    event(e) {
      if (e.type === 'system') {
        if (e.subtype === 'init') { checkInit(e); progress('status', 'Claude Code started'); }
        return;
      }
      if (e.type === 'rate_limit_event') {
        const info = e.rate_limit_info;
        if (typeof info?.status === 'string') limit = info.status.startsWith('allowed') ? null : { resetsAt: isoFromSeconds(info.resetsAt) };
        return;
      }
      if (e.type === 'result') { result = e; return; }
      if (e.type === 'stream_event') {
        if (!sawInit) throw unexpected('no setup report');
        const ev = e.event;
        if (ev?.type === 'message_start' && typeof ev.message?.model === 'string') served = ev.message.model;
        if (ev?.type === 'content_block_start') {
          block = ev.content_block;
          if (block?.type === 'thinking') progress('status', 'Thinking');
        }
        if (ev?.type === 'content_block_delta') {
          if (ev.delta?.type === 'text_delta' && ev.delta.text) progress('text', ev.delta.text);
          // With a schema the reply is written as the input of this one tool.
          if (ev.delta?.type === 'input_json_delta' && ev.delta.partial_json && block?.name === 'StructuredOutput') progress('text', ev.delta.partial_json);
        }
        return;
      }
      if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
        toolAttempts += e.message.content.filter((b) => b?.type === 'tool_use' && b.name !== 'StructuredOutput').length;
      }
    },
    finish({ exitCode, stderr }) {
      if (!result || result.is_error !== false || exitCode !== 0) {
        const message = [result?.result, ...(Array.isArray(result?.errors) ? result.errors : [])].filter((x) => typeof x === 'string' && x).join(' ') || stderr;
        if (/not logged in/i.test(`${message}\n${stderr}`)) throw new HelperError('signed-out', message);
        if (limit || Number(result?.api_error_status) === 429) {
          throw new HelperError('usage-limit', "You've reached your Claude plan's limit.", limit?.resetsAt ? { resetsAt: limit.resetsAt } : {});
        }
        throw new HelperError('cli-error', message || `Claude Code ended without a reply (exit ${exitCode}).`);
      }
      if (!sawInit) throw unexpected('no setup report');
      const structured = result.structured_output ?? null;
      if (run.schema && structured === null) throw new HelperError('no-structured-output', 'Claude Code replied without the structured answer that was asked for.');
      const used = Object.entries(isObject(result.modelUsage) ? result.modelUsage : {})
        .sort((a, b) => (b[1]?.outputTokens ?? 0) - (a[1]?.outputTokens ?? 0))[0];
      const model = used?.[1]?.canonicalModel ?? used?.[0] ?? served;
      const u = result.usage ?? {};
      return {
        text: typeof result.result === 'string' ? result.result : '',
        structured,
        model: model ?? run.model,
        modelSource: model ? 'reported' : 'requested',
        usage: {
          input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
          cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
        },
        listPriceUsd: Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null,
        stopReason: result.stop_reason ?? null,
        toolAttempts,
      };
    },
  };
}

/** Codex wraps the service's JSON error in a string; the sentence inside is what a person can use. */
function codexMessage(raw) {
  const text = typeof raw === 'string' ? raw : '';
  try { return JSON.parse(text)?.error?.message ?? text; } catch { return text; }
}

function codexReader(run, progress, limits) {
  let usage = null;
  let failure = null;
  let lastError = null;
  let reply = null;
  const attempts = new Set();
  return {
    event(e) {
      if (e.type === 'thread.started') progress('status', 'Codex started');
      else if (e.type === 'turn.completed') usage = isObject(e.usage) ? e.usage : {};
      else if (e.type === 'turn.failed') failure = codexMessage(e.error?.message) || 'Codex failed.';
      else if (e.type === 'error') lastError = codexMessage(e.message);
      else if (typeof e.type === 'string' && e.type.startsWith('item.')) {
        const { type, id, text } = e.item ?? {};
        if (!CODEX_ALLOWED_ITEMS.has(type)) throw new HelperError('unexpected-setup', 'Codex tried to act outside its reply, so the run was stopped.');
        if (type === 'tool_call') attempts.add(id ?? attempts.size);
        if (type === 'reasoning' && e.type === 'item.started') progress('status', 'Thinking');
        if (type === 'agent_message' && e.type === 'item.completed' && typeof text === 'string') {
          reply = text;
          progress('text', text);
        }
      }
    },
    finish({ exitCode, stderr, dir }) {
      if (failure !== null || !usage || exitCode !== 0) {
        const message = failure || lastError || stderr;
        if (/not logged in/i.test(message)) throw new HelperError('signed-out', message);
        if (/usage limit/i.test(message)) throw new HelperError('usage-limit', "You've reached your ChatGPT plan's limit.");
        throw new HelperError('cli-error', message || `Codex ended without a reply (exit ${exitCode}).`);
      }
      let text = reply;
      try {
        const st = lstatSync(join(dir, 'last.txt'));
        if (st.isFile() && st.size > 0 && st.size <= limits.maxOutputBytes) text = readFileSync(join(dir, 'last.txt'), 'utf8');
      } catch { /* the event stream has the same text */ }
      if (text === null) throw new HelperError('cli-error', 'Codex ended without a reply.');
      let structured = null;
      if (run.schema) {
        try { structured = JSON.parse(text); } catch { /* reported below */ }
        if (structured === null) throw new HelperError('no-structured-output', 'Codex replied without the structured answer that was asked for.');
      }
      const cacheRead = usage.cached_input_tokens ?? 0;
      const cacheWrite = usage.cache_write_input_tokens ?? 0;
      return {
        text,
        structured,
        // Codex reports neither the model it used nor a price.
        model: run.model,
        modelSource: 'requested',
        usage: { input: Math.max(0, (usage.input_tokens ?? 0) - cacheRead - cacheWrite), output: usage.output_tokens ?? 0, cacheRead, cacheWrite },
        listPriceUsd: null,
        stopReason: null,
        toolAttempts: attempts.size,
      };
    },
  };
}

/** Run one program to its end. `job.abort` (a HelperError) decides the outcome when it is set. */
function runProgram(job, path, limits, progress) {
  const { run } = job;
  const dir = join(RUNS_DIR, run.requestId);
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(dir, 'cwd'), { mode: 0o700 });
  writeFileSync(join(dir, 'system.txt'), run.system, { mode: 0o600 });
  if (run.harness === 'codex' && run.schema) writeFileSync(join(dir, 'schema.json'), JSON.stringify(run.schema), { mode: 0o600 });
  const args = run.harness === 'claude' ? claudeArgs(run, dir) : codexArgs(run, dir);
  const reader = run.harness === 'claude' ? claudeReader(run, progress) : codexReader(run, progress, limits);

  return new Promise((resolve, reject) => {
    const child = spawnGroup('run', path, args, run.harness, dir);
    let bytes = 0;
    let stderr = '';
    let pending = [];
    let settled = false;
    const decoder = new StringDecoder('utf8');

    job.stop = (error) => {
      if (job.abort) return;
      job.abort = error;
      if (child.pid === undefined) return;
      killGroup(child.pid, 'SIGTERM');
      setTimeout(() => killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS).unref();
    };
    if (job.abort) { const e = job.abort; job.abort = null; job.stop(e); }
    const timer = setTimeout(() => job.stop(new HelperError('timeout', `The run took longer than the limit of ${Math.round(limits.runTimeoutMs / 1000)} seconds.`)), limits.runTimeoutMs);

    const line = (text) => {
      if (job.abort || !text.trim()) return;
      let e;
      try { e = JSON.parse(text); } catch { return; /* a warning, not an event */ }
      if (!isObject(e)) return;
      try { reader.event(e); } catch (err) {
        job.stop(err instanceof HelperError ? err : new HelperError('cli-error', 'The helper could not read the reply.'));
      }
    };
    const count = (chunk) => {
      bytes += chunk.length;
      if (bytes <= limits.maxOutputBytes) return true;
      job.stop(new HelperError('output-limit', `The program wrote more than the limit of ${limits.maxOutputBytes} bytes.`));
      return false;
    };
    child.stdout.on('data', (chunk) => {
      if (!count(chunk)) return;
      const parts = decoder.write(chunk).split('\n');
      while (parts.length > 1) {
        line(pending.join('') + parts.shift());
        pending = [];
      }
      pending.push(parts[0]);
    });
    child.stderr.on('data', (chunk) => { if (count(chunk)) stderr = (stderr + chunk.toString('utf8')).slice(-4000); });

    const settle = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      job.stop = (error) => { job.abort ??= error; };
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* removed at the next start */ }
      fn();
    };
    child.on('error', (err) => {
      if (child.pid !== undefined) return;
      settle(() => reject(job.abort ?? (['ENOENT', 'EACCES'].includes(err.code)
        ? new HelperError('not-installed', `${HARNESSES[run.harness]} isn't installed on this Mac.`)
        : new HelperError('cli-error', `${HARNESSES[run.harness]} could not be started.`))));
    });
    child.on('close', (exitCode) => {
      line(pending.join('') + decoder.end());
      let outcome;
      let failed = job.abort;
      if (!failed) {
        try { outcome = reader.finish({ exitCode, stderr, dir }); } catch (err) {
          failed = err instanceof HelperError ? err : new HelperError('cli-error', 'The helper could not read the reply.');
        }
      }
      settle(() => (failed ? reject(failed) : resolve(outcome)));
    });
    child.stdin.end(`${HUB_RUN_MARK}\n${run.input}`);
  });
}

// ---------------------------------------------------------------------------------------------
// HTTP service
// ---------------------------------------------------------------------------------------------

/** Returns a sentence naming the first problem, or null. Never echoes a value the caller sent. */
function requestProblem(b) {
  if (!isObject(b)) return 'The body must be a JSON object.';
  if (Object.keys(b).some((k) => !RUN_KEYS.includes(k))) return 'The body has an unknown key.';
  const missing = RUN_KEYS.find((k) => !Object.hasOwn(b, k));
  if (missing) return `${missing} is missing.`;
  if (typeof b.requestId !== 'string' || !UUID.test(b.requestId)) return 'requestId must be a UUID.';
  if (typeof b.harness !== 'string' || !Object.hasOwn(HARNESSES, b.harness)) return 'harness must be claude or codex.';
  if (!JOBS.includes(b.job)) return 'job is not one the helper runs.';
  if (typeof b.model !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(b.model) || !b.model.startsWith(MODEL_PREFIX[b.harness])) {
    return 'model is not valid for this program.';
  }
  if (!EFFORTS.includes(b.effort)) return 'effort is not valid.';
  if (typeof b.system !== 'string') return 'system must be text.';
  if (typeof b.input !== 'string' || !b.input) return 'input must be text and not empty.';
  if (b.schema !== null) {
    if (!isObject(b.schema)) return 'schema must be an object or null.';
    if (Buffer.byteLength(JSON.stringify(b.schema)) > MAX_SCHEMA_BYTES) return 'schema is larger than 64 KB.';
  }
  return null;
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const tooBig = () => new HelperError('bad-request', `The request is larger than the limit of ${max} bytes.`, { status: 413 });
    if (Number(req.headers['content-length']) > max) { reject(tooBig()); return; }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { chunks.length = 0; req.pause(); reject(tooBig()); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
    req.on('close', () => reject(new HelperError('cancelled', 'The caller went away.')));
  });
}

function serve() {
  const config = loadConfig();
  const { limits, programs, port, token } = config;
  const tokenHash = createHash('sha256').update(token).digest();
  const hosts = new Set([`host.docker.internal:${port}`, `127.0.0.1:${port}`]);
  const active = new Set();
  const queue = [];
  let stopping = false;
  let owner = false;
  // Monotonic, not the wall clock: waking the Mac from sleep must not look like ten idle minutes.
  let lastActivity = performance.now();
  const touch = () => { lastActivity = performance.now(); };

  const tokenOk = (header) => {
    const given = /^Bearer (\S{1,200})$/.exec(header ?? '')?.[1] ?? '';
    return timingSafeEqual(createHash('sha256').update(given).digest(), tokenHash);
  };

  // --- status ---
  let cached = null;
  let cachedAt = 0;
  let probing = null;
  const probe = () => {
    probing ??= Promise.all(Object.keys(HARNESSES).map(async (h) => [h, await probeHarness(h, programs[h])]))
      .then((entries) => { cached = Object.fromEntries(entries); cachedAt = performance.now(); })
      .finally(() => { probing = null; });
    return probing;
  };
  async function harnessStatus() {
    if (cached && performance.now() - cachedAt < limits.statusCacheMs) return cached;
    const fresh = probe();
    await (cached ? Promise.race([fresh, sleep(PROBE_WAIT_MS)]) : fresh);
    return cached;
  }

  // --- replies ---
  const reply = (res, status, body) => {
    if (res.headersSent || res.destroyed) return;
    // Closing also drops the unread rest of a refused body.
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
    res.end(`${JSON.stringify(body)}\n`);
  };
  const refuse = (res, status, code, message) => reply(res, status, { type: 'error', code, message });

  // --- runs ---
  async function execute(job) {
    const { run } = job;
    const startedAt = performance.now();
    const send = (o) => { if (!job.res.destroyed && !job.res.writableEnded) job.res.write(`${JSON.stringify(o)}\n`); };
    let code = 'ok';
    try {
      const result = await runProgram(job, programs[run.harness], limits, (kind, text) => send({ type: 'progress', kind, text }));
      send({ type: 'result', ...result, durationMs: Math.round(performance.now() - startedAt) });
    } catch (err) {
      let e = err instanceof HelperError ? err : new HelperError('cli-error', 'The helper could not start the run.');
      // Neither program names a sign-out reliably, so an unexplained failure is checked against its status command.
      if (e.code === 'cli-error' && !stopping) {
        const s = await probeHarness(run.harness, programs[run.harness]);
        if (s.installed && s.signedIn === false) e = new HelperError('signed-out', '');
      }
      if (e.code === 'signed-out') {
        cachedAt = -Infinity;
        e = new HelperError('signed-out', `${HARNESSES[run.harness]} is signed out. Run \`${run.harness}\` in Terminal and sign in.`);
      }
      code = e.code;
      send({ type: 'error', code, message: safeMessage(e.message, token), ...e.extra });
    }
    clearInterval(job.ping);
    if (!job.res.destroyed) job.res.end();
    log({ harness: run.harness, job: run.job, model: run.model, code, durationMs: Math.round(performance.now() - startedAt) });
  }

  function next() {
    while (!stopping && active.size < limits.maxConcurrent && queue.length) {
      const job = queue.shift();
      active.add(job);
      execute(job).catch(() => {}).finally(() => { active.delete(job); touch(); next(); });
    }
  }

  async function handleRun(req, res) {
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) { refuse(res, 415, 'bad-request', 'Send application/json.'); return; }
    let body;
    const text = await readBody(req, limits.maxBodyBytes);
    try { body = JSON.parse(text); } catch { refuse(res, 400, 'bad-request', 'The body is not valid JSON.'); return; }
    const problem = requestProblem(body);
    if (problem) { refuse(res, 400, 'bad-request', problem); return; }
    const run = { ...body, requestId: body.requestId.toLowerCase() };
    if ([...active, ...queue].some((j) => j.run.requestId === run.requestId)) { refuse(res, 409, 'bad-request', 'That requestId is already running.'); return; }
    if (stopping) { refuse(res, 503, 'cancelled', 'The helper is stopping.'); return; }
    if (!isInstalled(programs[run.harness])) { refuse(res, 503, 'not-installed', `${HARNESSES[run.harness]} isn't installed on this Mac.`); return; }
    if (active.size >= limits.maxConcurrent && queue.length >= limits.maxQueued) {
      refuse(res, 429, 'busy', `The helper is busy: ${limits.maxConcurrent} running and ${limits.maxQueued} waiting is the limit.`);
      return;
    }
    // Counted before it starts, and on disk, so neither a crash nor a restart gives runs back.
    try {
      const used = runsToday();
      if (used >= limits.maxRunsPerDay) { refuse(res, 429, 'daily-limit', `Today's limit of ${limits.maxRunsPerDay} runs is used up.`); return; }
      writePrivate(COUNT_PATH, `${JSON.stringify({ day: today(), count: used + 1 })}\n`);
    } catch {
      refuse(res, 500, 'cli-error', 'The helper cannot read or save its daily run count (runs.json), so it will not run anything.');
      return;
    }

    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    const job = { run, res, abort: null, ping: null };
    job.stop = (error) => { job.abort ??= error; };
    job.ping = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write('{"type":"ping"}\n'); }, limits.pingMs);
    res.on('close', () => {
      clearInterval(job.ping);
      if (res.writableFinished) return;
      const waiting = queue.indexOf(job);
      if (waiting !== -1) {
        queue.splice(waiting, 1);
        log({ harness: run.harness, job: run.job, model: run.model, code: 'cancelled', durationMs: 0 });
      } else job.stop(new HelperError('cancelled', 'The hub went away.'));
    });
    queue.push(job);
    next();
    if (queue.includes(job)) res.write(`${JSON.stringify({ type: 'progress', kind: 'status', text: 'Waiting for another run to finish' })}\n`);
  }

  async function handle(req, res) {
    // A browser page always sends Origin on such a call and cannot set Host, so both are refused before the token is looked at.
    if (!hosts.has(req.headers.host) || req.headers.origin !== undefined) { refuse(res, 403, 'forbidden', 'Refused.'); return; }
    if (!tokenOk(req.headers.authorization)) { refuse(res, 401, 'unauthorized', 'The helper token is missing or wrong.'); return; }
    touch();
    if (req.url === '/v1/status') {
      if (req.method !== 'GET') { refuse(res, 405, 'bad-request', 'Use GET.'); return; }
      const harnesses = await harnessStatus();
      let used = null;
      try { used = runsToday(); } catch { /* unknown; runs are refused until it is fixed */ }
      reply(res, 200, { version: VERSION, runsToday: used, maxRunsPerDay: limits.maxRunsPerDay, codexGlobalInstructions: codexGlobalInstructions(userInfo().homedir), harnesses });
    } else if (req.url === '/v1/run') {
      if (req.method !== 'POST') { refuse(res, 405, 'bad-request', 'Use POST.'); return; }
      await handleRun(req, res);
    } else refuse(res, 404, 'bad-request', 'Not found.');
  }

  const server = createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, (req, res) => {
    res.on('error', () => {});
    handle(req, res).catch((err) => {
      if (err instanceof HelperError) refuse(res, err.extra.status ?? 400, err.code, err.message);
      else refuse(res, 500, 'cli-error', 'The helper failed.');
    });
  });
  server.maxConnections = 64;

  const removePid = () => { try { if (readFileSync(PID_PATH, 'utf8').trim() === String(process.pid)) rmSync(PID_PATH); } catch { /* not ours */ } };

  async function shutdown(reason, exitCode = 0) {
    if (stopping) return;
    stopping = true;
    closing = true;
    server.close();
    const gone = new HelperError('cancelled', 'The helper was stopped.');
    for (const job of queue.splice(0)) {
      clearInterval(job.ping);
      job.res.end(`${JSON.stringify({ type: 'error', code: gone.code, message: gone.message })}\n`);
    }
    for (const job of active) job.stop(gone);
    for (const [pid, kind] of live) if (kind === 'probe') killGroup(pid, 'SIGKILL');
    let deadline = performance.now() + KILL_GRACE_MS + 1000;
    while ((active.size || live.size) && performance.now() < deadline) await sleep(20);
    for (const pid of live.keys()) killGroup(pid, 'SIGKILL');
    deadline = performance.now() + 1000;
    while (live.size && performance.now() < deadline) await sleep(20);
    if (owner) clearRuns();
    log({ event: 'stop', reason });
    removePid();
    process.exit(exitCode);
  }
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => { shutdown(s); });
  // The name only: a message or stack could quote a prompt.
  const crashed = (err) => { log({ event: 'crash', error: String(err?.code ?? err?.name ?? 'unknown') }); shutdown('crash', 1); };
  process.on('uncaughtException', crashed);
  process.on('unhandledRejection', crashed);

  server.on('error', (err) => {
    log({ event: 'listen-failed', error: String(err.code) });
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    // Only the process that owns the port may touch the shared files: a second start ends above.
    mkdirSync(RUNS_DIR, { recursive: true, mode: 0o700 });
    chmodSync(RUNS_DIR, 0o700);
    owner = true;
    clearRuns();
    writePrivate(PID_PATH, `${process.pid}\n`);
    log({ event: 'start', version: VERSION });
    probe().catch(() => {});
    setInterval(() => {
      if (active.size || queue.length) touch();
      else if (performance.now() - lastActivity >= limits.idleExitMs) shutdown('idle');
    }, Math.min(10_000, Math.max(50, limits.idleExitMs / 10)));
  });
}

// ---------------------------------------------------------------------------------------------
// Control: what helperctl calls
// ---------------------------------------------------------------------------------------------

/** Running helpers, by pid. The pid file alone proves nothing: after a crash its number can belong to
 *  any other program, and it can be missing while a helper still listens. So this looks for processes
 *  of this user running this very file. Throws when the list cannot be read. */
function helperPids() {
  const list = systemTool('/bin/ps', ['-ww', '-axo', 'pid=,uid=,command=']);
  if (list === null) throw new Error('the list of processes could not be read');
  const tail = ` ${SCRIPT} serve`;
  return list.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m) => m && Number(m[2]) === process.getuid() && m[3].endsWith(tail) && /^\/(?:.*\/)?node[^/]*$/.test(m[3].slice(0, -tail.length)))
    .map((m) => Number(m[1]));
}

/** The helper that holds the port, or null. Only this one is ever sent the token: a helper that is
 *  still starting may be about to find another program there. */
function listeningPid(port) {
  const pids = helperPids();
  let saved = NaN;
  // Written once the port is held.
  try { saved = Number(readFileSync(PID_PATH, 'utf8').trim()); } catch { /* missing: ask the system below */ }
  if (pids.includes(saved)) return saved;
  return pids.find((pid) => systemTool('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN', '-t']) !== null) ?? null;
}

function fetchStatus({ port, token }, timeoutMs) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: HOST, port, path: '/v1/status', agent: false, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('error', () => resolve(null));
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); } catch { resolve(null); } });
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on('error', () => resolve(null));
    req.on('close', () => resolve(null));
    req.end();
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function start() {
  const config = loadConfig();
  let child = null;
  let exitedAt = Infinity;
  if (!helperPids().length) {
    try { if (statSync(LOG_PATH).size > MAX_LOG_BYTES) renameSync(LOG_PATH, `${LOG_PATH}.1`); } catch { /* no log yet */ }
    const out = openSync(LOG_PATH, 'a', 0o600);
    // Detached, so closing the terminal or pressing Ctrl-C in it does not end the helper.
    child = spawn(process.execPath, [SCRIPT, 'serve'], { cwd: DIR, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, detached: true, stdio: ['ignore', out, out] });
    closeSync(out);
    child.on('error', () => { exitedAt = performance.now(); });
    child.on('exit', () => { exitedAt = performance.now(); });
    child.unref();
  }
  const deadline = performance.now() + 25_000;
  while (performance.now() < deadline) {
    const pid = listeningPid(config.port);
    if (pid && await fetchStatus(config, PROBE_TIMEOUT_MS + 2000)) {
      console.log(child && pid === child.pid ? `helper started (pid ${pid})` : `helper already running (pid ${pid})`);
      return 0;
    }
    // A second start at the same moment loses the port and ends; give the winner time to appear.
    if (performance.now() > exitedAt + 1000 && !helperPids().length) break;
    await sleep(50);
  }
  if (child && exitedAt === Infinity) child.kill('SIGTERM');
  console.error(`the helper did not start or does not answer on ${HOST}:${config.port}. Another program may be using that port. See ${LOG_PATH}`);
  return 1;
}

async function stop() {
  const pids = helperPids();
  const signal = (name) => { for (const pid of pids) try { process.kill(pid, name); } catch { /* it just ended */ } };
  const ended = async (ms) => {
    const deadline = performance.now() + ms;
    while (pids.some(alive) && performance.now() < deadline) await sleep(50);
    return !pids.some(alive);
  };
  signal('SIGTERM');
  // Longer than the helper's own wait for its programs.
  if (!await ended(KILL_GRACE_MS + 6000)) {
    const still = helperPids();
    pids.splice(0, pids.length, ...pids.filter((pid) => still.includes(pid)));
    signal('SIGKILL');
    if (!await ended(2000)) { console.error(`the helper (pid ${pids.join(', ')}) did not stop`); return 1; }
  }
  rmSync(PID_PATH, { force: true });
  clearRuns(); // what a helper that was killed could not clear itself
  console.log(pids.length ? 'helper stopped' : 'helper is not running: no process of yours runs it');
  return 0;
}

async function status() {
  const config = loadConfig();
  const pid = listeningPid(config.port);
  if (!pid) {
    const [other] = helperPids();
    console.log(other ? `helper is running (pid ${other}) but does not listen on port ${config.port}` : 'helper is not running');
    return other ? 1 : 3;
  }
  const s = await fetchStatus(config, PROBE_TIMEOUT_MS + 2000);
  if (!s) { console.log(`helper is running (pid ${pid}) but does not answer`); return 1; }
  console.log(`helper is running (pid ${pid}, version ${s.version}), ${s.runsToday ?? 'unknown'} of ${s.maxRunsPerDay} runs used today`);
  for (const [h, name] of Object.entries(HARNESSES)) {
    const x = s.harnesses[h];
    const signIn = x.signedIn === null ? 'sign-in unknown' : (x.signedIn ? 'signed in' : 'signed out');
    console.log(`  ${name}: ${x.installed ? `${x.version ?? 'version unknown'}, ${signIn}` : 'not installed'}`);
  }
  if (s.codexGlobalInstructions) console.log('  note: Codex adds your ~/.codex/AGENTS.md to every run');
  return 0;
}

async function rotateToken() {
  const config = loadConfig();
  const wasRunning = helperPids().length > 0;
  if (wasRunning) {
    const code = await stop();
    if (code) return code;
  }
  saveConfig({ ...config, token: newToken() });
  console.log('new token saved. Run docker/metaskills.sh up so the hub gets it.');
  return wasRunning ? start() : 0;
}

async function main() {
  const verbs = { serve, start, stop, status, 'rotate-token': rotateToken, configure: () => configure(process.argv.slice(3)) };
  const verb = process.argv[2] ?? '';
  if (!Object.hasOwn(verbs, verb)) {
    console.error('usage: helperctl start|stop|status|rotate-token');
    process.exitCode = 2;
    return;
  }
  try {
    process.exitCode = (await verbs[verb]()) ?? 0;
  } catch (err) {
    if (verb === 'serve') log({ event: 'start-failed', error: err.message });
    console.error(`helper: ${err.message}`);
    process.exitCode = 1;
  }
}

// Not when the tests import it.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === SCRIPT) await main();
