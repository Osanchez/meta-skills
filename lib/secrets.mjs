/**
 * secrets.mjs — read/write the credentials the pipeline needs, in the repo-root .env (ENV_PATH).
 *
 * .env is the sanctioned home for these (the systemd unit, launchd plist and the container's
 * env_file load it, and `*.env` is gitignored). They are deliberately NOT in state/config.json:
 * that file is small, JSON, and read by several tools, whereas .env is already the file every
 * install path treats as secret-bearing.
 *
 * Three properties this module guarantees, because a settings UI that gets either wrong is worse
 * than no settings UI:
 *
 *  1. A write takes effect IMMEDIATELY. Tokens reach config through applyEnvOverrides, which
 *     reads process.env — so persisting to .env alone would leave the running process on the old
 *     value until someone restarted it. We update process.env and drop the config cache too.
 *  2. A value NEVER round-trips to the client. describeSecrets() returns presence, a last-4
 *     fingerprint and (for a JWT) its expiry — never the secret itself. Callers must not add it.
 *  3. A saved value SURVIVES A RESTART. loadManagedSecrets() reads the file back when the server
 *     starts; Docker applies env_file only when it creates a container, not when it restarts one.
 */

import { existsSync, readFileSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { METASKILLS_ROOT } from './paths.mjs';
import { join, resolve } from 'node:path';
import { resetConfigCache } from './config.mjs';

/**
 * `METASKILLS_ENV_FILE` relocates this for the test suite. .env lives beside the code rather than
 * under state/, so the STATE_DIR override does not cover it — and without this the secrets tests
 * had to back up and restore the developer's real credentials file to run at all.
 */
export const ENV_PATH = process.env.METASKILLS_ENV_FILE
  ? resolve(process.env.METASKILLS_ENV_FILE)
  : join(METASKILLS_ROOT, '.env');

/** The only keys this module will touch. Anything else in .env is preserved untouched. */
export const MANAGED_SECRETS = {
  GH_TOKEN: {
    label: 'GitHub token',
    help: 'Used to push an approved skill\'s branch and open its pull request. It needs repo scope on this '
      + 'repository.',
  },
  ANTHROPIC_API_KEY: {
    label: 'Anthropic API key',
    help: 'Used for skill drafting and other model calls, and by Tier-3 test runs. It is billed to a Claude '
      + 'Console organization, not a claude.ai plan. A Claude Code login token is not an API key.',
  },
  GEMINI_API_KEY: {
    label: 'Gemini API key',
    help: 'Used for jobs set to the Gemini provider. Create one in Google AI Studio (aistudio.google.com).',
  },
  OPENROUTER_API_KEY: {
    label: 'OpenRouter API key',
    help: 'Used for jobs set to the OpenRouter provider. Create one in your OpenRouter account settings.',
  },
};

/**
 * Light shape check, a WARNING only (never a refusal, never an API call). Gemini keys usually start
 * with "AIza", OpenRouter keys with "sk-or-". Returns text for the UI, or null.
 */
const KEY_PREFIX = {
  GEMINI_API_KEY: ['AIza', 'Gemini keys usually start with "AIza".'],
  OPENROUTER_API_KEY: ['sk-or-', 'OpenRouter keys usually start with "sk-or-".'],
};
export function shapeWarning(key, value) {
  const hit = KEY_PREFIX[key];
  if (!hit || !value || value.startsWith(hit[0])) return null;
  return `This does not look like a ${MANAGED_SECRETS[key].label} (${hit[1]}) It was saved anyway; check you pasted the right key.`;
}

export class SecretWriteError extends Error {}

/**
 * A value must be a single line with no whitespace, quote, backslash, `#` or control character. This
 * is not cosmetic: .env is parsed line by line, so a newline inside a value would inject arbitrary
 * additional environment variables into every process that sources this file, and the others are
 * syntax to its readers, so the key read back after a restart would not be the key that was saved.
 */
function validate(key, value) {
  if (!(key in MANAGED_SECRETS)) throw new SecretWriteError(`"${key}" is not a managed secret`);
  if (value === null || value === '') return null; // an explicit clear
  if (typeof value !== 'string') throw new SecretWriteError(`"${key}" must be a string`);
  if (/[\r\n]/.test(value)) throw new SecretWriteError(`"${key}" must not contain a line break`);
  if (value !== value.trim()) throw new SecretWriteError(`"${key}" must not have leading or trailing whitespace`);
  if (/[\s"'`\\#\x00-\x1f\x7f]/.test(value)) {
    throw new SecretWriteError(`"${key}" must not contain spaces, quotes, backslashes, "#" or control characters`);
  }
  if (key === 'ANTHROPIC_API_KEY' && value.startsWith('sk-ant-oat')) {
    throw new SecretWriteError('That is a Claude Code login token, not an API key. Create an API key in the Claude Console (keys start with sk-ant-api).');
  }
  return value;
}

function readEnvLines() {
  if (!existsSync(ENV_PATH)) return [];
  return readFileSync(ENV_PATH, 'utf8').split('\n');
}

/** Rewrite .env in place, preserving comments, ordering and unmanaged keys. Written atomically
 *  and mode 0600 — it holds credentials, and a half-written .env would break every restart. */
function writeEnv(lines) {
  const text = lines.join('\n').replace(/\n{3,}$/, '\n\n').replace(/\n*$/, '\n');
  const tmp = `${ENV_PATH}.tmp-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, ENV_PATH);
}

function isKeyLine(line, key) {
  return new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(line);
}

/** The value of one .env line: surrounding quotes, or an unquoted ` # comment`, removed. */
function lineValue(line) {
  const raw = line.slice(line.indexOf('=') + 1).trim();
  const quoted = /^(["'])(.*?)\1\s*(#.*)?$/.exec(raw);
  return quoted ? quoted[2] : raw.replace(/(^|\s+)#.*$/, '');
}

/** METASKILLS_IN_CONTAINER, same parse as lib/config.mjs and lib/scheduler.mjs. */
function inContainer(env) {
  const v = String(env.METASKILLS_IN_CONTAINER ?? '').trim().toLowerCase();
  return Boolean(v) && v !== '0' && v !== 'false';
}

/**
 * Copy the managed keys saved in ENV_PATH into `env`, at server start. In a container the file wins:
 * the container's own environment is a snapshot from when it was created, so it may hold an older key.
 * There, a blank `KEY=` line means the key was cleared in Settings, so the variable is removed; a key
 * with no line at all is left alone. Elsewhere the file only fills blanks, so a key exported in the
 * shell still decides. A value patchSecrets would refuse is ignored.
 *
 * Never throws, and returns key NAMES and an error code only, so the result is safe to log.
 */
export function loadManagedSecrets({ env = process.env } = {}) {
  const result = { loaded: [], ignored: [], error: null };
  let lines;
  try { lines = readEnvLines(); } catch (err) { return { ...result, error: err.code ?? 'unreadable' }; }

  const fileWins = inContainer(env);
  let changed = false;
  for (const key of Object.keys(MANAGED_SECRETS)) {
    // The last line wins, as it does for a shell and for Docker's env_file.
    const line = lines.findLast((l) => isKeyLine(l, key));
    if (line === undefined) continue;
    const value = lineValue(line);
    if (value.trim() === '') {
      if (fileWins && key in env) { delete env[key]; changed = true; }
      continue;
    }
    if (!fileWins && (env[key] ?? '').trim() !== '') continue;
    try { validate(key, value); } catch { result.ignored.push(key); continue; }
    env[key] = value;
    result.loaded.push(key);
    changed = true;
  }
  if (changed) resetConfigCache();
  return result;
}

/** Presence and shape only — never the value. Safe to serialize to the client. */
export function describeSecrets() {
  const out = {};
  for (const [key, spec] of Object.entries(MANAGED_SECRETS)) {
    const value = process.env[key] || '';
    out[key] = {
      label: spec.label,
      help: spec.help,
      configured: Boolean(value),
      // Enough to tell two tokens apart when pasting a new one, not enough to use.
      last4: value ? value.slice(-4) : null,
      length: value ? value.length : 0,
      // Text for the UI when the stored value has an unexpected shape; never the value itself.
      warning: shapeWarning(key, value),
    };
  }
  return out;
}

/**
 * Set or clear managed secrets. `patch` is {KEY: "value"} to set, or {KEY: null} to clear.
 * Validates every key before writing any, so a bad patch changes nothing.
 */
export function patchSecrets(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length === 0) {
    throw new SecretWriteError('expected a non-empty object of secret keys');
  }
  const validated = Object.entries(patch).map(([key, value]) => [key, validate(key, value)]);

  // In a container a cleared key leaves a blank line behind: the environment the container was created
  // with may still hold the key, and loadManagedSecrets needs to know not to use it.
  const keepBlank = inContainer(process.env);
  let lines = readEnvLines();
  for (const [key, value] of validated) {
    const text = value === null && !keepBlank ? null : `${key}=${value ?? ''}`;
    const idx = lines.findIndex((l) => isKeyLine(l, key));
    // Drop any repeated line too: the last one wins on load, so a leftover would bring back an old
    // value, or a cleared one, at the next restart.
    lines = lines.filter((l, i) => !isKeyLine(l, key) || (text !== null && i === idx));
    if (text === null) continue;
    if (idx !== -1) {
      lines[idx] = text;
    } else {
      lines.push(text);
    }
  }
  writeEnv(lines);

  // Make it live in THIS process, so the change applies without a restart.
  for (const [key, value] of validated) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();

  return describeSecrets();
}
