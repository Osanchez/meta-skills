/**
 * ensure-built.mjs — make the frontend current before the server serves it.
 *
 * The React app builds to web/dist (a gitignored artifact). serve.sh already builds it on a fresh
 * checkout when dist is ABSENT, but a `git pull` that changes app source leaves dist PRESENT yet
 * STALE — the old behavior served an outdated UI until someone remembered `npm run ms:ui:build`.
 * This runs on every `serve` (all entry points funnel through cmdServe) and rebuilds only when a
 * source file is newer than the built index, so starting the service is the only step needed.
 *
 * It drives vite with the node binary already running (process.execPath) rather than `npm`, because
 * under systemd npm is usually not on PATH (the same nvm gotcha serve.sh documents). Everything is
 * best-effort: any failure logs and returns, so the server still starts — worst case it serves the
 * stale build or server.mjs's build-me page, never a crash.
 */

import { existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(__dirname, 'app');
const SRC_DIR = join(APP_DIR, 'src');
const DIST_INDEX = join(__dirname, 'dist', 'index.html');
const NODE_MODULES = join(APP_DIR, 'node_modules');
const ROOT_DIR = join(__dirname, '..');
const ROOT_NODE_MODULES = join(ROOT_DIR, 'node_modules');
const ROOT_LOCK = join(ROOT_DIR, 'package-lock.json');
const ROOT_INSTALLED_LOCK = join(ROOT_NODE_MODULES, '.package-lock.json'); // npm writes this on every install
const VITE_BIN = join(NODE_MODULES, 'vite', 'bin', 'vite.js');

// Files whose change should trigger a rebuild, beyond everything under src/.
const CONFIG_FILES = ['package.json', 'index.html', 'vite.config.js', 'tailwind.config.js', 'postcss.config.js']
  .map((f) => join(APP_DIR, f));

function newestMtimeMs() {
  let newest = 0;
  const consider = (p) => { try { const m = statSync(p).mtimeMs; if (m > newest) newest = m; } catch { /* gone */ } };
  for (const f of CONFIG_FILES) consider(f);
  try {
    for (const rel of readdirSync(SRC_DIR, { recursive: true })) consider(join(SRC_DIR, rel));
  } catch { /* no src dir — nothing to compare */ }
  return newest;
}

/** npm shipped alongside the running node, so we don't depend on npm being on PATH. */
function npmCliPath() {
  const candidate = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return existsSync(candidate) ? candidate : null;
}

/** Root deps (e.g. @anthropic-ai/sdk) are missing, or package-lock.json is newer than the last install. */
function rootDepsStale() {
  if (!existsSync(ROOT_NODE_MODULES) || !existsSync(ROOT_INSTALLED_LOCK)) return true;
  try { return statSync(ROOT_LOCK).mtimeMs > statSync(ROOT_INSTALLED_LOCK).mtimeMs; } catch { return false; }
}

export function ensureFrontendBuilt({ log = (m) => console.error(`  ${m}`) } = {}) {
  // 0. Root dependencies, so a bind-mounted checkout gets deps built for THIS platform (the container's
  // Linux), not the host's. Same pattern as step 1; skipped when there is no root lockfile.
  if (existsSync(ROOT_LOCK) && rootDepsStale()) {
    const npm = npmCliPath();
    if (!npm) { log('root deps missing and npm not found next to node — run `npm ci`'); }
    else {
      try {
        log('installing root deps (npm ci)…');
        execFileSync(process.execPath, [npm, 'ci'], { cwd: ROOT_DIR, stdio: 'inherit' });
      } catch { log('root dep install failed — API-backed features may be unavailable'); }
    }
  }

  // 1. Dependencies. Only the fresh-checkout case; a no-op once installed.
  if (!existsSync(NODE_MODULES)) {
    const npm = npmCliPath();
    if (!npm) { log('frontend deps missing and npm not found next to node — run `npm run ms:ui:install`'); return; }
    try {
      log('installing frontend deps (first run)…');
      execFileSync(process.execPath, [npm, 'install'], { cwd: APP_DIR, stdio: 'inherit' });
    } catch { log('frontend dep install failed — the server will show a build-me page'); return; }
  }

  // 2. Freshness. Rebuild if the bundle is missing or older than any source file.
  const builtAt = existsSync(DIST_INDEX) ? statSync(DIST_INDEX).mtimeMs : 0;
  if (builtAt && newestMtimeMs() <= builtAt) return; // already current

  if (!existsSync(VITE_BIN)) { log('vite not installed — run `npm run ms:ui:install`'); return; }
  try {
    log(builtAt ? 'frontend source changed — rebuilding…' : 'frontend not built — building…');
    execFileSync(process.execPath, [VITE_BIN, 'build'], { cwd: APP_DIR, stdio: 'inherit' });
    log('frontend build complete.');
  } catch {
    log('frontend build failed — serving the previous build (or the build-me page). Fix with `npm run ms:ui:build`.');
  }
}
