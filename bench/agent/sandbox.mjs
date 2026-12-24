/**
 * sandbox.mjs — run ONE agent shell command with the least ambient authority (spec 3e, "always" tier).
 *
 * What it does for every command, in every mode:
 *   - the env is an ALLOWLIST built from scratch: PATH, LANG, TERM, a per-trial HOME, and the eval
 *     safety/stand-in vars the harness already sets (git push-block, gh config, integration stubs).
 *     Every *_API_KEY / *_TOKEN / *_SECRET and every other METASKILLS_* variable is dropped;
 *   - cwd is the worktree;
 *   - the command gets its own process group, SIGKILLed whole on timeout (default 120 s, max 600 s)
 *     and once more after it exits, so a backgrounded child cannot outlive its command;
 *   - combined stdout/stderr is capped (head + tail).
 *
 * Modes (spec 3e): 'basic' (the above) and 'uid' (additionally switch to an unprivileged uid with
 * `setpriv`, so files the app uid owns, such as `.env` mode 0600, the app dir and the server's
 * /proc/<pid>/environ are unreadable). uid mode is the container default (lib/config.mjs) and FAILS
 * CLOSED: when the switch is unavailable (setpriv missing, EPERM, uid unusable) commands return an
 * error and `check()` reports the cause; there is no fallback to 'basic'. The same goes for a mount
 * that ignores file owners (a Mac folder in OrbStack): `check()` proves on a real 0600 file in the state
 * dir, and on the env files that hold the keys, that the agent uid is kept out, and refuses otherwise.
 * The agent uid shares the
 * server's gid and runs with umask 002; the per-trial dirs it needs are made group-shared by
 * shareForAgent().
 *
 * The files the agent can reach through Bash are NOT confined by this module in 'basic' mode;
 * that residual risk is why the mode is recorded on every trial.
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { APP_ROOT, STATE_DIR } from '../../lib/paths.mjs';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
export const OUTPUT_CAP_BYTES = 30 * 1024;
const DEFAULT_AGENT_ID = 2000;
const UNSAFE_MOUNT = 'this folder mount ignores file owners, so the agent could read your keys; refusing to run';
const notMade = (why) => `${UNSAFE_MOUNT} (the check could not be made: ${why})`;

/** The files that hold provider keys: the env file (same rule as ENV_PATH in lib/secrets.mjs) and the checkout's .env. */
function defaultKeyFiles(parentEnv) {
  const own = join(APP_ROOT, '.env');
  return [...new Set([parentEnv.METASKILLS_ENV_FILE ? resolve(parentEnv.METASKILLS_ENV_FILE) : own, own])];
}

/** The variables the eval harness sets on purpose (evalSafetyEnv, standInEnv); they pass through. */
const SAFETY_PASSTHROUGH = /^(?:GH_CONFIG_DIR|GIT_CONFIG_COUNT|GIT_CONFIG_(?:KEY|VALUE)_\d+|GIT_SSH_COMMAND|METASKILLS_INTEGRATIONS_(?:OFFLINE|STUB|STUB_FAIL)|METASKILLS_STANDIN_(?:RESPONSES|CALLS))$/;
/** Blanked, never inherited: evalSafetyEnv sets them to '' so `gh` stays unauthenticated. */
const BLANKED = ['GH_TOKEN', 'GITHUB_TOKEN'];
const SECRET_NAME = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD)$|^METASKILLS_/i;

/** The env a tool process gets. Never contains a secret, even when the parent has many. */
export function buildSandboxEnv(parentEnv = process.env, { home } = {}) {
  const env = {
    PATH: parentEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: parentEnv.LANG || 'C.UTF-8',
    TERM: parentEnv.TERM || 'dumb',
  };
  const h = home ?? parentEnv.HOME;
  if (h) env.HOME = h;
  for (const [k, v] of Object.entries(parentEnv)) {
    if (typeof v !== 'string') continue;
    if (SAFETY_PASSTHROUGH.test(k)) env[k] = v;
  }
  for (const k of BLANKED) env[k] = '';
  // Belt and braces: nothing secret-shaped survives, whatever the allowlist let through.
  for (const k of Object.keys(env)) if (SECRET_NAME.test(k) && !BLANKED.includes(k) && !SAFETY_PASSTHROUGH.test(k)) delete env[k];
  return env;
}

/** Head + tail capture: bounded memory however much a command prints. */
function makeCapture(cap) {
  const half = Math.floor(cap / 2);
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let total = 0;
  return {
    push(chunk) {
      total += chunk.length;
      if (head.length < half) {
        const room = half - head.length;
        head = Buffer.concat([head, chunk.subarray(0, room)]);
        chunk = chunk.subarray(room);
      }
      if (chunk.length) tail = Buffer.concat([tail, chunk]).subarray(-half);
    },
    text() {
      const dropped = total - head.length - tail.length;
      const mid = dropped > 0 ? `\n... [${dropped} bytes truncated] ...\n` : '';
      return head.toString('utf8') + mid + tail.toString('utf8');
    },
    total: () => total,
  };
}

function killGroup(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
}

function numericId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_AGENT_ID;
}

/** True when the config asks for the uid sandbox (the one place the mode name is compared). */
export function isUidSandbox(config) {
  return config?.evaluation?.sandbox === 'uid';
}

/**
 * The argv of one agent command in uid mode. Exact flags per the decision: no groups, no inheritable or
 * ambient capabilities, no-new-privs; umask 002 so what the agent writes stays group-readable by the
 * server. The command is a positional argument of the wrapper, never interpolated into it.
 */
export function uidCommand(command, { uid = DEFAULT_AGENT_ID, gid } = {}) {
  return ['setpriv', [...uidFlags({ uid, gid }), 'sh', '-c', 'umask 002; exec bash -c "$1"', 'sh', command]];
}

function uidFlags({ uid, gid }) {
  return [`--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs'];
}

/**
 * The argv of one program in uid mode, with NO shell anywhere: `bin` and every argument stay literal
 * (same setpriv flags as uidCommand). Used by runArgv and by the read-only tool host.
 */
export function uidArgv(bin, args = [], { uid = DEFAULT_AGENT_ID, gid } = {}) {
  return ['setpriv', [...uidFlags({ uid, gid }), bin, ...args.map(String)]];
}

/**
 * Make trial dirs usable by the agent uid, which shares the server's gid: dirs 2770 (setgid), files
 * g+rw (g+x where the owner has x), other bits cleared, symlinks left alone. Path components above each
 * root, up to (not including) the temp root, get group execute so the agent can traverse but not list
 * (0710), only where the server owns them. Throws on a chmod failure: uid mode must not run half-shared.
 */
export function shareForAgent(roots, { tmpRoot = tmpdir() } = {}) {
  const uid = process.getuid?.();
  const stop = resolve(tmpRoot);
  const chmod = (p, mode) => {
    try { chmodSync(p, mode); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`could not share ${p} with the agent user: ${e.message}`); }
  };
  const walk = (p) => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      chmod(p, 0o2770);
      for (const n of readdirSync(p)) walk(join(p, n));
    } else if (st.isFile()) {
      chmod(p, ((st.mode & 0o777) | 0o060 | ((st.mode & 0o100) ? 0o010 : 0)) & ~0o007);
    }
  };
  for (const root of new Set(roots.filter(Boolean).map((r) => resolve(r)))) {
    walk(root);
    for (let d = dirname(root); d !== stop && d !== dirname(d) && d.startsWith(stop + sep); d = dirname(d)) {
      let st;
      try { st = lstatSync(d); } catch { break; }
      if (uid !== undefined && st.uid !== uid) break; // not ours: leave it
      if ((st.mode & 0o710) !== 0o710) chmod(d, (st.mode & 0o777 & ~0o007) | 0o710);
    }
  }
}

/**
 * @param {object} o
 * @param {object} [o.config]     reads config.evaluation?.sandbox defensively ('uid' | anything else = basic)
 * @param {object} [o.parentEnv]  the env to filter (default process.env)
 * @param {string} [o.home]       per-trial HOME
 * @param {string} [o.cwd]        default working directory (the worktree)
 * @param {number} [o.serverGid]  the server's gid, which the agent shares (default process.getgid())
 * @param {string} [o.stateDir]   where the file-owner probe is written (default STATE_DIR)
 * @param {string[]} [o.keyFiles] files the agent must not be able to open (default: the env files)
 * @param {Function} [o.spawnFn] [o.spawnSyncFn]  injected for tests
 */
export function createSandbox({ config = {}, parentEnv = process.env, home, cwd, serverGid = process.getgid?.(), stateDir = STATE_DIR, keyFiles = defaultKeyFiles(parentEnv), spawnFn = spawn, spawnSyncFn = spawnSync } = {}) {
  const requested = isUidSandbox(config) ? 'uid' : 'basic';
  const env = buildSandboxEnv(parentEnv, { home });
  const uid = numericId(parentEnv.METASKILLS_AGENT_UID);
  const gid = serverGid;
  const warnings = [];
  let checked = null; // null = not probed yet

  /**
   * Do file owners count in the state dir? Writes a random 0600 file there and tries to read it as the
   * agent uid. Only an explicit "Permission denied" from `cat` passes; anything else, including a probe
   * that could not be made, is refused. The file is removed on every path. Returns null or the error.
   */
  function probeFileOwners() {
    const file = join(stateDir, `.sandbox-probe-${randomBytes(12).toString('hex')}`);
    let error = null;
    try {
      writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
      const [bin, args] = uidArgv('cat', [file], { uid, gid });
      const r = spawnSyncFn(bin, args, { cwd: '/', env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 10_000 });
      if (r.error) error = notMade(r.error.code || 'cat did not start');
      else if (r.status === 0) error = UNSAFE_MOUNT;
      else if (r.status !== 1 || !/^cat: .*: Permission denied$/m.test(String(r.stderr || ''))) error = notMade(`cat exited with status ${r.status}`);
    } catch (e) {
      error = notMade(e.code || 'unexpected error');
    } finally {
      try { rmSync(file, { force: true }); } catch (e) { error ??= notMade(`the test file was not deleted, ${e.code}`); }
    }
    return error;
  }

  /**
   * Can the agent uid open a real key file? They may sit on another mount than the state dir. `head -c 0`
   * opens the file and reads nothing. A file that does not exist is skipped; only an explicit
   * "Permission denied" passes. Returns null or the error, which names the path and never the content.
   */
  function probeKeyFiles() {
    for (const file of keyFiles) {
      try {
        try { statSync(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        const [bin, args] = uidArgv('head', ['-c', '0', file], { uid, gid });
        const r = spawnSyncFn(bin, args, { cwd: '/', env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'ignore', 'pipe'] });
        if (r.error) return notMade(`${file}: ${r.error.code || 'head did not start'}`);
        if (r.status === 0) return `${UNSAFE_MOUNT} (it can open ${file})`;
        if (r.status !== 1 || !/^head: .*: Permission denied$/m.test(String(r.stderr || ''))) return notMade(`${file}: head exited with status ${r.status}`);
      } catch (e) {
        return notMade(`${file}: ${e.code || 'unexpected error'}`);
      }
    }
    return null;
  }

  /** uid mode only: can the switch be made (the exact wrapper on `true`), and are the keys out of reach? Once. */
  function check() {
    if (requested !== 'uid') return { ok: true, error: null };
    if (checked) return checked;
    let error = null;
    if (!Number.isInteger(gid)) error = 'the server gid is unknown';
    else if (uid === process.getuid?.()) error = `the agent uid ${uid} is the server's own uid`;
    else {
      const [bin, args] = uidCommand('true', { uid, gid });
      const r = spawnSyncFn(bin, args, { env, encoding: 'utf8', timeout: 10_000 });
      if (r.error) error = r.error.code === 'ENOENT' ? 'setpriv is not installed' : r.error.message;
      else if (r.status !== 0) error = String(r.stderr || '').trim().split('\n')[0] || `setpriv exited with status ${r.status}`;
    }
    if (!error) {
      const unsafe = probeFileOwners() ?? probeKeyFiles();
      if (unsafe) return (checked = { ok: false, error: `sandbox 'uid' unavailable: ${unsafe}` });
    }
    checked = error ? { ok: false, error: `sandbox 'uid' unavailable (${error}); refusing to run agent commands without it` } : { ok: true, error: null };
    return checked;
  }

  const refused = (c, mode) => {
    const output = `[${c.error}]`;
    return { output, exitCode: null, timedOut: false, mode, bytes: output.length, sandboxError: c.error };
  };

  function execute(bin, args, { cwd: runCwd, timeoutMs, outputCap, mode, env: runEnv = env }) {
    const timeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 1), MAX_TIMEOUT_MS);
    return new Promise((resolveRun) => {
      const cap = makeCapture(outputCap);
      let timedOut = false;
      let settled = false;
      const child = spawnFn(bin, args, { cwd: runCwd, env: runEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => { timedOut = true; killGroup(child.pid); }, timeout);
      child.stdout.on('data', (chunk) => cap.push(chunk));
      child.stderr.on('data', (chunk) => cap.push(chunk));
      const finish = (exitCode, extra = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killGroup(child.pid); // leftovers of a backgrounded command
        resolveRun({ output: cap.text() + extra, exitCode, timedOut, mode, bytes: cap.total() });
      };
      child.on('error', (e) => finish(null, `\n[could not start command: ${e.message}]`));
      child.on('close', (code, signal) => finish(code ?? (signal ? 128 : null)));
    });
  }

  const sandbox = {
    requested,
    warnings,
    env,
    check,
    /** The mode that runs. 'uid' never degrades to 'basic'. */
    get mode() { return requested; },
    /**
     * @returns {Promise<{output:string, exitCode:number|null, timedOut:boolean, mode:string, bytes:number, sandboxError?:string}>}
     */
    run(command, { cwd: runCwd = cwd, timeoutMs = DEFAULT_TIMEOUT_MS, outputCap = OUTPUT_CAP_BYTES } = {}) {
      const mode = sandbox.mode;
      const c = check();
      if (!c.ok) return Promise.resolve(refused(c, mode));
      const [bin, args] = mode === 'uid' ? uidCommand(command, { uid, gid }) : ['bash', ['-c', command]];
      return execute(bin, args, { cwd: runCwd, timeoutMs, outputCap, mode });
    },
    /**
     * Run one program with a literal argv: no shell, so `;`, `$()` and quotes in an argument are plain
     * text. Same env allowlist, process group, timeout and output cap as run(); uid mode wraps it in
     * the same setpriv. `env` entries are added on top of the allowlist (the caller's own, safe values).
     */
    runArgv(bin, args = [], { cwd: runCwd = cwd, timeoutMs = DEFAULT_TIMEOUT_MS, outputCap = OUTPUT_CAP_BYTES, env: extraEnv = {} } = {}) {
      const mode = sandbox.mode;
      const c = check();
      if (!c.ok) return Promise.resolve(refused(c, mode));
      const [b, a] = mode === 'uid' ? uidArgv(bin, args, { uid, gid }) : [bin, args.map(String)];
      return execute(b, a, { cwd: runCwd, timeoutMs, outputCap, mode, env: { ...env, ...extraEnv } });
    },
    /**
     * Start a long-lived program (the tool host) with the same wrapper, env allowlist and no shell.
     * Throws when uid mode is unavailable. The caller owns the child (own process group, pipes on stdio).
     */
    spawnArgv(bin, args = [], { cwd: runCwd = cwd, env: extraEnv = {} } = {}) {
      const c = check();
      if (!c.ok) throw new Error(c.error);
      const [b, a] = sandbox.mode === 'uid' ? uidArgv(bin, args, { uid, gid }) : [bin, args.map(String)];
      return spawnFn(b, a, { cwd: runCwd, env: { ...env, ...extraEnv }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    },
  };
  return sandbox;
}
