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
 * `setpriv`, so files the app uid owns, such as `.env` mode 0600, are unreadable). uid mode needs
 * CAP_SETUID/CAP_SETGID; when it is unavailable (EPERM, setpriv missing, uid unusable) the command
 * runs in 'basic' mode and a warning is recorded. `sandbox.mode` always reports what actually ran.
 *
 * The files the agent can reach through Bash are NOT confined by this module in 'basic' mode;
 * that residual risk is why the mode is recorded on every trial.
 */

import { spawn, spawnSync } from 'node:child_process';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
export const OUTPUT_CAP_BYTES = 30 * 1024;
const DEFAULT_AGENT_ID = 2000;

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

/**
 * @param {object} o
 * @param {object} [o.config]     reads config.evaluation?.sandbox defensively ('uid' | anything else = basic)
 * @param {object} [o.parentEnv]  the env to filter (default process.env)
 * @param {string} [o.home]       per-trial HOME
 * @param {string} [o.cwd]        default working directory (the worktree)
 */
export function createSandbox({ config = {}, parentEnv = process.env, home, cwd } = {}) {
  const requested = config?.evaluation?.sandbox === 'uid' ? 'uid' : 'basic';
  const env = buildSandboxEnv(parentEnv, { home });
  const uid = numericId(parentEnv.METASKILLS_AGENT_UID);
  const gid = numericId(parentEnv.METASKILLS_AGENT_GID);
  const warnings = [];
  let uidUsable = null; // null = not probed yet

  function probeUid() {
    if (uidUsable !== null) return uidUsable;
    const r = spawnSync('setpriv', [`--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', 'true'], { env, encoding: 'utf8', timeout: 10_000 });
    if (r.error || r.status !== 0) {
      uidUsable = false;
      const why = r.error ? (r.error.code === 'ENOENT' ? 'setpriv is not installed' : r.error.message) : String(r.stderr || '').trim().split('\n')[0];
      warnings.push(`sandbox 'uid' unavailable (${why || `exit ${r.status}`}); fell back to 'basic'`);
    } else uidUsable = true;
    return uidUsable;
  }

  const sandbox = {
    requested,
    warnings,
    env,
    /** The mode that actually ran (or will run). */
    get mode() {
      if (requested === 'uid' && probeUid()) return 'uid';
      return 'basic';
    },
    /**
     * @returns {Promise<{output:string, exitCode:number|null, timedOut:boolean, mode:string, bytes:number}>}
     */
    run(command, { cwd: runCwd = cwd, timeoutMs = DEFAULT_TIMEOUT_MS, outputCap = OUTPUT_CAP_BYTES } = {}) {
      const timeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 1), MAX_TIMEOUT_MS);
      const mode = sandbox.mode;
      const [bin, args] = mode === 'uid'
        ? ['setpriv', [`--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', 'bash', '-c', command]]
        : ['bash', ['-c', command]];
      return new Promise((resolveRun) => {
        const cap = makeCapture(outputCap);
        let timedOut = false;
        let settled = false;
        const child = spawn(bin, args, { cwd: runCwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const timer = setTimeout(() => { timedOut = true; killGroup(child.pid); }, timeout);
        child.stdout.on('data', (c) => cap.push(c));
        child.stderr.on('data', (c) => cap.push(c));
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
    },
  };
  return sandbox;
}
