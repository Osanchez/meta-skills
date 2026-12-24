/**
 * machine-env.mjs — load this machine's METASKILLS_REPO_ROOT_* overrides for the CLI tooling.
 *
 * Why this exists: the MCP daemon gets its repo roots from /etc/repo-roots.env (systemd
 * EnvironmentFile), but the ai:* scripts are ordinary processes that only see the shell
 * environment. Without this, one machine has TWO places to declare where its checkouts are, and
 * they drift — the daemon cascades from one set of paths while ai:sync projects into another.
 * Same file, one source of truth.
 *
 * Precedence, matching repo_cascade.resolve_repo_root: a variable already set in the real
 * environment always wins; the file only fills gaps. So an ad-hoc
 * `METASKILLS_REPO_ROOT_WEB_APP=... npm run ai:sync` still overrides the file, which is what makes the
 * bench harness's per-run overrides work.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

import { SUPPORT_ROOT } from '../lib/roots.mjs';

/**
 * First match wins. The repo's gitignored personal copy is the canonical location — the systemd
 * USER unit reads that exact file via `EnvironmentFile=%h/dev-tools/...`, so there is one file
 * and no /etc copy to drift out of sync.
 *
 * /etc is kept only as a fallback for a machine still on the older system unit, which could not
 * expand `%h` (it resolves to /root in a system unit) and therefore needed a copy there.
 */
export const MACHINE_ENV_CANDIDATES = [
  join(SUPPORT_ROOT, '.ai-shared', 'personal', 'repo-roots.env'),
];

/** Parse systemd EnvironmentFile syntax: KEY=VALUE per line, # comments, optional quotes.
 *  Deliberately minimal — systemd does not do shell expansion here and neither do we. */
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = value;
  }
  return out;
}

/**
 * Populate process.env from the first candidate file that exists, without overwriting anything
 * already set. Returns { file, applied[] } — or { file: null } when no file was found, which is
 * a normal state on a machine whose repos.yaml paths happen to be correct.
 */
export function loadMachineEnv({ env = process.env } = {}) {
  const file = MACHINE_ENV_CANDIDATES.find((p) => existsSync(p)) ?? null;
  if (!file) return { file: null, applied: [] };

  let parsed;
  try {
    parsed = parseEnvFile(readFileSync(file, 'utf8'));
  } catch {
    return { file, applied: [], error: 'unreadable' };
  }

  const applied = [];
  for (const [key, value] of Object.entries(parsed)) {
    // Only repo roots. The transport settings in that file belong to the daemon, and injecting
    // them into unrelated CLI processes would be a surprising side effect.
    if (!key.startsWith('METASKILLS_REPO_ROOT_')) continue;
    if (env[key]) continue;
    env[key] = value;
    applied.push(key);
  }
  return { file, applied };
}
