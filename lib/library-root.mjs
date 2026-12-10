/**
 * library-root.mjs — read and change which skill library the hub works on (Settings).
 *
 * The active root is fixed for the life of the process (roots.mjs resolves it once at import), so
 * saving a new one records it in state/library.json and reports `restartRequired` until the hub
 * restarts. That is deliberate: every path in the hub derives from the root, and switching it under
 * a running scheduler would split one job across two libraries.
 */

import { existsSync, readdirSync, statSync, realpathSync, mkdirSync, writeFileSync, cpSync } from 'node:fs';
import { join, resolve, dirname, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  APP_ROOT, LIBRARY_ROOT, LIBRARY_ROOT_SOURCE, LIBRARY_SETTINGS_PATH, DEFAULT_LIBRARY_ROOT, storedLibraryRoot,
} from './roots.mjs';

export class LibraryRootError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const TEMPLATE = join(APP_ROOT, 'templates', 'library');
const expand = (p, home) => String(p).trim().replace(/^~(?=\/|$)/, home);
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

function gitOrigin(dir) {
  try { return execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

/** What a folder looks like as a library: is it there, a git repo, and does it hold .ai-shared/? */
export function inspectLibrary(dir) {
  const exists = isDir(dir);
  const aiShared = join(dir, '.ai-shared');
  const skillsDir = join(aiShared, 'skills');
  let skills = 0;
  if (isDir(skillsDir)) {
    for (const e of readdirSync(skillsDir, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(skillsDir, e.name, 'SKILL.md'))) skills++;
    }
  }
  return {
    path: dir,
    exists,
    git: exists && existsSync(join(dir, '.git')),
    hasLibrary: isDir(aiShared),
    skills,
    origin: exists ? gitOrigin(dir) : null,
  };
}

/** Everything the Settings card shows. */
export function describeLibraryRoot({ home = homedir(), env = process.env } = {}) {
  const stored = storedLibraryRoot(LIBRARY_SETTINGS_PATH);
  const wanted = env.METASKILLS_LIBRARY_ROOT
    ? resolve(expand(env.METASKILLS_LIBRARY_ROOT, home))
    : stored ? resolve(expand(stored, home)) : DEFAULT_LIBRARY_ROOT;
  return {
    active: inspectLibrary(LIBRARY_ROOT),
    source: LIBRARY_ROOT_SOURCE.source,
    stored,
    default: DEFAULT_LIBRARY_ROOT,
    envOverride: Boolean(env.METASKILLS_LIBRARY_ROOT),
    next: wanted === LIBRARY_ROOT ? null : inspectLibrary(wanted),
    restartRequired: wanted !== LIBRARY_ROOT,
  };
}

/** Copy the empty library skeleton into `dir` (never over an existing .ai-shared/) and git-init it if needed. */
export function initLibrary(dir) {
  if (existsSync(join(dir, '.ai-shared'))) throw new LibraryRootError(`${dir} already has a .ai-shared folder`, 409);
  mkdirSync(dir, { recursive: true });
  cpSync(join(TEMPLATE, '.ai-shared'), join(dir, '.ai-shared'), { recursive: true });
  for (const f of ['.gitignore', 'README.md']) {
    if (!existsSync(join(dir, f))) cpSync(join(TEMPLATE, f), join(dir, f));
  }
  if (!existsSync(join(dir, '.git'))) execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { stdio: 'ignore' });
  return inspectLibrary(dir);
}

/**
 * Save the library root: "~/repo", an absolute path, or null/"" to go back to the default.
 * `init: true` creates the library skeleton in a folder that has none.
 */
export function setLibraryRoot(value, { init = false, home = homedir() } = {}) {
  const raw = String(value ?? '').trim();
  mkdirSync(dirname(LIBRARY_SETTINGS_PATH), { recursive: true });
  if (!raw) {
    writeFileSync(LIBRARY_SETTINGS_PATH, JSON.stringify({ root: null }, null, 2) + '\n');
    return describeLibraryRoot({ home });
  }
  const abs = expand(raw, home);
  if (!isAbsolute(abs)) throw new LibraryRootError(`use ~, ~/folder or an absolute path: ${raw}`);
  if (init && !isDir(abs)) mkdirSync(abs, { recursive: true });
  if (!isDir(abs)) throw new LibraryRootError(`not a folder on this machine: ${abs}`, 404);
  const real = realpathSync(abs);
  if (!existsSync(join(real, '.ai-shared'))) {
    if (!init) throw new LibraryRootError(`${real} has no .ai-shared folder. Create an empty library there, or pick a folder that has one.`, 422);
    initLibrary(real);
  }
  const stored = real === home ? '~' : real.startsWith(home + '/') ? `~${real.slice(home.length)}` : real;
  writeFileSync(LIBRARY_SETTINGS_PATH, JSON.stringify({ root: stored }, null, 2) + '\n');
  return describeLibraryRoot({ home });
}
