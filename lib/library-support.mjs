/**
 * library-support.mjs — the private support folder of a domain library.
 *
 * A domain library's repo holds only skills. What the hub also needs (context, guides, probes, scores,
 * personal/, contracts, tests) lives in `<SUPPORT_ROOT>/.ai-shared/`, inside the state dir, so none of
 * it can be committed to that repo. An ai-shared library keeps all of it itself, and nothing here
 * touches one.
 */

import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { APP_ROOT, LIBRARY_ROOT, LIBRARY_LAYOUT, LIVE_SKILLS_DIR, supportRootFor } from './roots.mjs';

const TEMPLATE = join(APP_ROOT, 'templates', 'library', '.ai-shared');

export function gitOrigin(dir) {
  try { return execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

/** An https remote can carry a token; the record of where a library came from must not. */
const withoutCredentials = (url) => url && url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1');

/**
 * Create the support folder of a domain library when it has none. Returns true when it did.
 * Built beside its final name and renamed, so an interrupted run never leaves half a folder that
 * the next one would take for a finished one.
 */
export function ensureSupport({ root = LIBRARY_ROOT, layout = LIBRARY_LAYOUT } = {}) {
  if (layout !== 'domain') return false;
  const supportRoot = supportRootFor(root, layout);
  const shared = join(supportRoot, '.ai-shared');
  if (existsSync(shared)) return false;
  mkdirSync(supportRoot, { recursive: true });
  const tmp = mkdtempSync(join(supportRoot, '.new-'));
  try {
    const starters = join(TEMPLATE, 'skills');
    cpSync(TEMPLATE, tmp, { recursive: true, filter: (src) => src !== starters });
    mkdirSync(join(tmp, 'skills'));
    const catalogPath = join(tmp, 'metaskills', 'skill-classification.json');
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
    writeFileSync(catalogPath, `${JSON.stringify({ ...catalog, skills: {} }, null, 2)}\n`);
    const record = join(supportRoot, 'library.json');
    if (!existsSync(record)) {
      writeFileSync(record, `${JSON.stringify({ root, origin: withoutCredentials(gitOrigin(root)), createdAt: new Date().toISOString() }, null, 2)}\n`);
    }
    renameSync(tmp, shared);
    return true;
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    if (existsSync(shared)) return false; // another process made it first
    throw err;
  }
}

/**
 * Keep a delivered draft's contract and tests in the support folder, moving the ones they replace to
 * `.history/<name>/<time>/`. Returns the evals folder, or null when there was nothing to save: an
 * ai-shared library (its evals are committed beside the skill), or a draft that brings no evals, which
 * leaves the current ones in place.
 */
export function saveEvals(name, stagedDir) {
  if (LIBRARY_LAYOUT !== 'domain') return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`not a skill name: ${name}`);
  const items = ['eval-contract.md', 'tests'].filter((f) => existsSync(join(stagedDir, f)));
  if (!items.length) return null;

  const history = join(LIVE_SKILLS_DIR, '.history', name);
  mkdirSync(history, { recursive: true });
  const tmp = mkdtempSync(join(history, '.new-'));
  const dest = join(LIVE_SKILLS_DIR, name);
  let moved = null;
  try {
    for (const f of items) {
      cpSync(join(stagedDir, f), join(tmp, f), { recursive: true, filter: (src) => !lstatSync(src).isSymbolicLink() });
    }
    if (existsSync(dest)) {
      if (readdirSync(dest).length) {
        const stamp = new Date().toISOString().replaceAll(':', '-'); // no colons: not a file name on Windows
        let to = join(history, stamp);
        for (let i = 2; existsSync(to); i++) to = join(history, `${stamp}-${i}`);
        renameSync(dest, to);
        moved = to;
      } else rmSync(dest, { recursive: true });
    }
    renameSync(tmp, dest);
    return dest;
  } catch (err) {
    if (moved && !existsSync(dest)) renameSync(moved, dest);
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}
