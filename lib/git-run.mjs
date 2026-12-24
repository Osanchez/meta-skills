/**
 * git-run.mjs — run one git command for a delivery, with a limit.
 *
 * Deliveries run git synchronously, so a command that never answers (a hook that waits, a push that asks
 * for a password) would stop the whole hub. Every call gets a time limit and is never allowed to prompt.
 */

import { execFileSync } from 'node:child_process';

/** An object so a test can lower the limit. */
export const GIT_LIMIT = { ms: 120_000 };

/** execFileSync for git: `opts` as there, `env` is added to the hub's own. Returns the raw output as text. */
export function runGit(args, { env = {}, ...opts } = {}) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8', timeout: GIT_LIMIT.ms, ...opts, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    });
  } catch (err) {
    if (err.code === 'ETIMEDOUT') throw new Error(`git ${args.find((a) => /^[a-z]/.test(a))} gave no answer within ${GIT_LIMIT.ms / 1000} seconds`);
    throw err;
  }
}
