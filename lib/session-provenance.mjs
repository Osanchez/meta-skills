/**
 * session-provenance.mjs — is a captured session REAL DEVELOPER WORK, or the pipeline watching
 * itself?
 *
 * Tier-3 evaluation runs a real agent inside a throwaway git worktree
 * (`bench/lib/worktree.mjs` puts it under the system temp dir as
 * `skilltest-XXXX` + `<repo>-<condition>-<n>`; other runners use `mktemp -d` the same way). The capture hooks are installed globally, so those agents are captured exactly like
 * a developer's session — and `repoName` is only `basename(cwd)`, so they entered the corpus as
 * repos named `web-app-noskill-1`, `web-app-skill-3`, `shared-lib-noskill-1`.
 *
 * Measured when this was written: 43 of 71 captured sessions were eval worktrees, and 8 of the 16
 * skill gaps on the dashboard sat on `*-noskill-*` repos. The benchmark was the single largest
 * contributor to the pipeline's own new-skill signal — a feedback loop in which measuring the
 * library is evidence for growing it.
 *
 * Excluded from DETECTION, never deleted and never hidden: the sessions stay in the store and on
 * the Sessions tab with a badge, and every detector that drops them reports how many. A corpus that
 * silently shrank would be indistinguishable from a capture that stopped working.
 */

import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

/** `<repo>-<condition>-<n>`, the label bench/run-skill-test.mjs gives each worktree. */
const EVAL_WORKTREE_NAME = /-(?:skill|noskill)-\d+$/;

/** Session ids minted by the test suite (see tests/corpus.mjs). */
const TEST_FIXTURE_ID = /^test-sess-/;

/**
 * Is this cwd a throwaway eval worktree? Path-based rather than name-based, so it holds whatever
 * the worktree is labelled: a real checkout is never under the system temp directory.
 * Called at CAPTURE time, where the cwd still exists — the finalized record keeps only its basename.
 */
export function syntheticCwdReason(cwd, env = process.env) {
  if (env?.METASKILLS_EVAL_RUN) return 'eval-run';           // explicit, set by the bench
  if (!cwd) return null;
  const root = resolve(tmpdir());
  const path = resolve(cwd);
  return path === root || path.startsWith(`${root}/`) ? 'temp-worktree' : null;
}

/**
 * Why this session is not real developer work, or null.
 *
 * `inferred: true` marks a verdict reached from the record's SHAPE rather than a stamp made at
 * capture — the only thing available for sessions captured before the stamp existed. It is reported
 * as an inference wherever it is shown, because a developer who genuinely has a directory called
 * `foo-skill-1` would be misclassified by it and has to be able to see why.
 */
export function evalRunReason(session) {
  if (!session) return null;
  if (session.synthetic) return { reason: session.synthetic, inferred: false };
  if (TEST_FIXTURE_ID.test(session.sessionId || '')) return { reason: 'test-fixture', inferred: true };
  if (EVAL_WORKTREE_NAME.test(session.repoName || '')) return { reason: 'eval-worktree-name', inferred: true };
  return null;
}

export function isEvalRun(session) {
  return evalRunReason(session) !== null;
}

/**
 * Split a corpus into the sessions detection may learn from and the ones it may not.
 * Returns both halves so a caller can report the exclusion instead of quietly shrinking.
 */
export function partitionRealSessions(sessions = []) {
  const real = [];
  const excluded = [];
  for (const s of sessions) (isEvalRun(s) ? excluded : real).push(s);
  return { real, excluded };
}

/** One line a UI or log can print verbatim. */
export function describeExclusion(excluded = []) {
  if (!excluded.length) return null;
  const byReason = {};
  for (const s of excluded) {
    const r = evalRunReason(s).reason;
    byReason[r] = (byReason[r] || 0) + 1;
  }
  const parts = Object.entries(byReason).map(([r, n]) => `${n} ${r}`);
  return `${excluded.length} session${excluded.length === 1 ? '' : 's'} excluded from detection (${parts.join(', ')})`;
}

export { EVAL_WORKTREE_NAME, TEST_FIXTURE_ID };
