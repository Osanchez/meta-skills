/**
 * roots.mjs — the two roots everything else is derived from, resolved once at import time.
 *
 *   APP_ROOT      this checkout: the hub's code, bench runners, tooling and integration clients.
 *   LIBRARY_ROOT  the git repo that holds the skill library the hub works on. Its library lives
 *                 under `<LIBRARY_ROOT>/.ai-shared/` (skills/, probes/, context/, guides/, mods/,
 *                 workflows/, mcp/, generated/, personal/). Approved skills are committed there.
 *
 * The library root is chosen, in order, by:
 *   1. METASKILLS_LIBRARY_ROOT (env)
 *   2. state/library.json  { "root": "~/some/repo" }  — written by the Settings page
 *   3. <APP_ROOT>/library  — the empty library `npm run setup` creates
 *
 * Any existing repo with a `.ai-shared/` folder can be pointed at, so the hub can run against a
 * library it did not create. A change takes effect on the next start, because every path below is
 * a constant.
 *
 * Nothing here has side effects beyond reading one small file, so tooling modules can import it.
 */

import { readFileSync, statSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export const APP_ROOT = resolve(here, '..');

export const STATE_DIR = process.env.METASKILLS_STATE_DIR
  ? resolve(process.env.METASKILLS_STATE_DIR)
  : join(APP_ROOT, 'state');

export const LIBRARY_SETTINGS_PATH = join(STATE_DIR, 'library.json');
export const DEFAULT_LIBRARY_ROOT = join(APP_ROOT, 'library');

const expand = (p) => String(p).trim().replace(/^~(?=\/|$)/, homedir());

/** The stored library root, unexpanded, or null when none has been saved. */
export function storedLibraryRoot(path = LIBRARY_SETTINGS_PATH) {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')).root;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch { return null; }
}

function pickLibraryRoot() {
  if (process.env.METASKILLS_LIBRARY_ROOT) return { path: resolve(expand(process.env.METASKILLS_LIBRARY_ROOT)), source: 'env METASKILLS_LIBRARY_ROOT' };
  const stored = storedLibraryRoot();
  if (stored) {
    const p = resolve(expand(stored));
    try { if (statSync(p).isDirectory()) return { path: p, source: 'settings' }; } catch { /* gone: fall back */ }
    return { path: DEFAULT_LIBRARY_ROOT, source: 'default (saved root is missing)', missing: p };
  }
  return { path: DEFAULT_LIBRARY_ROOT, source: 'default' };
}

const picked = pickLibraryRoot();

/** How the library root was chosen, for the Settings page. */
export const LIBRARY_ROOT_SOURCE = picked;

/** The library repo. Named REPO_ROOT because most modules use it as "the repo the hub works in". */
export const LIBRARY_ROOT = picked.path;
export const REPO_ROOT = LIBRARY_ROOT;

export const AI_SHARED_DIR = join(LIBRARY_ROOT, '.ai-shared');

/** App-owned locations. */
export const BENCH_DIR = join(APP_ROOT, 'bench');
export const TOOLING_DIR = join(APP_ROOT, 'tooling');
export const INTEGRATIONS_DIR = join(APP_ROOT, 'integrations');

/** Tier-3 results are data: they live in the state dir, not beside the runner code. */
export const BENCH_RESULTS_DIR = join(STATE_DIR, 'bench-results');
