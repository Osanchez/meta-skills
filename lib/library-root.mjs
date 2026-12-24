/**
 * library-root.mjs — read and change which skill library the hub works on (Settings).
 *
 * The active root is fixed for the life of the process (roots.mjs resolves it once at import), so
 * saving a new one records it in state/library.json and reports `restartRequired` until the hub
 * restarts. That is deliberate: every path in the hub derives from the root, and switching it under
 * a running scheduler would split one job across two libraries.
 */

import { accessSync, constants, existsSync, statSync, readdirSync, realpathSync, mkdirSync, writeFileSync, cpSync } from 'node:fs';
import { join, resolve, dirname, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  APP_ROOT, LIBRARY_ROOT, LIBRARY_ROOT_SOURCE, LIBRARY_SETTINGS_PATH, DEFAULT_LIBRARY_ROOT, DOMAIN_RE,
  storedLibraryRoot, storedLastDomain, detectLayout, domainSkills, supportRootFor,
} from './roots.mjs';
import { ensureSupport, gitOrigin } from './library-support.mjs';
import { listSkills } from './skill-locator.mjs';

export class LibraryRootError extends Error {
  /** `canCreate`: the refused folder is one a new library may be created in. */
  constructor(message, status = 400, code = null, { canCreate = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.canCreate = canCreate;
  }
}

const TEMPLATE = join(APP_ROOT, 'templates', 'library');
const expand = (p, home) => String(p).trim().replace(/^~(?=\/|$)/, home);
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

const NO_GIT_STATE = { branch: null, dirty: null, ahead: null, behind: null };

/** Branch, uncommitted changes and distance from upstream as last fetched. Reads only: no fetch, no index refresh. */
function gitState(dir) {
  try {
    const out = execFileSync('git', ['-C', dir, '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '--branch'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 16 * 1024 * 1024,
    });
    const branch = out.match(/^# branch\.head (.+)$/m)?.[1] ?? null;
    const ab = out.match(/^# branch\.ab \+(\d+) -(\d+)$/m);
    return {
      branch: branch === '(detached)' ? null : branch,
      dirty: out.split('\n').some((l) => l && !l.startsWith('#')),
      ahead: ab ? Number(ab[1]) : null,
      behind: ab ? Number(ab[2]) : null,
    };
  } catch { return { ...NO_GIT_STATE }; }
}

/** Skills by domain, and the names that are in more than one. */
function domainSummary(dir) {
  const byDomain = new Map();
  const byName = new Map();
  for (const { domain, name } of domainSkills(dir)) {
    byDomain.set(domain, (byDomain.get(domain) ?? 0) + 1);
    byName.set(name, [...(byName.get(name) ?? []), domain]);
  }
  return {
    skills: byName.size,
    domains: [...byDomain].map(([name, skills]) => ({ name, skills })),
    clashes: [...byName].filter(([, domains]) => domains.length > 1).map(([name, domains]) => ({ name, domains })),
  };
}

/** What a folder looks like as a library: is it there, a git repo, which layout, and what does it hold? */
export function inspectLibrary(dir) {
  const exists = isDir(dir);
  const layout = detectLayout(dir);
  const isDomain = layout === 'domain';
  const aiShared = join(dir, '.ai-shared');
  const git = exists && existsSync(join(dir, '.git'));
  return {
    path: dir,
    exists,
    git,
    hasLibrary: isDomain || isDir(aiShared),
    layout,
    // Whether "create an empty library here" would be accepted.
    canCreate: !layout && !createProblem(dir),
    ...(isDomain ? domainSummary(dir) : { skills: listSkills(join(aiShared, 'skills')).length, domains: [], clashes: [] }),
    // Only a domain library has one: an ai-shared library keeps its support files itself.
    supportDir: isDomain ? supportRootFor(dir, layout) : null,
    origin: exists ? gitOrigin(dir) : null,
    gitState: git ? gitState(dir) : { ...NO_GIT_STATE },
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
    // The saved folder is gone (a mount that is not there, a rename), so the hub fell back to the default.
    missingRoot: !env.METASKILLS_LIBRARY_ROOT && stored && !isDir(wanted) ? wanted : null,
  };
}

/** The folder itself, or the nearest parent that is there. */
function nearestExisting(dir) {
  let at = dir;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  return at;
}

/** The nearest parent folder of `dir` that is a library, up to the filesystem root, or null. */
function enclosingLibrary(dir) {
  const start = realpathSync(nearestExisting(dir));
  for (let at = existsSync(dir) ? dirname(start) : start; ; at = dirname(at)) {
    if (detectLayout(at)) return at;
    if (dirname(at) === at) return null;
  }
}

const notWritable = (dir) => new LibraryRootError(`The hub can't write to ${dir}. Make it writable, or pick another folder.`, 403, 'not-writable');

/** What a new repo has before anything is put in it. Only `.git` may be a folder. */
const isBoilerplate = (e) => e.name === '.git' || (!e.isDirectory() && /^(\.DS_Store|\.gitignore|README.*|LICENSE.*)$/.test(e.name));

/** Why no library may be created in `dir`, a folder without a layout, as the error to throw; null when it may. */
function createProblem(dir) {
  const top = enclosingLibrary(dir);
  if (top) return new LibraryRootError(`${dir} is inside a library. Pick the repository root: ${top}`, 422, 'inside-repo');
  if (existsSync(dir)) {
    if (!isDir(dir)) return new LibraryRootError(`not a folder on this machine: ${dir}`, 404, 'missing');
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return notWritable(dir); }
    if (!entries.every(isBoilerplate)) return new LibraryRootError(`${dir} is not empty and holds no skills. Pick an empty folder, or one that already holds skills.`, 422, 'not-empty');
  }
  try { accessSync(nearestExisting(dir), constants.W_OK | constants.X_OK); } catch { return notWritable(dir); }
  return null;
}

/**
 * Copy the empty library skeleton into `dir` and git-init it if needed. Only a new or empty folder
 * outside every library qualifies.
 */
export function initLibrary(dir) {
  const layout = detectLayout(dir);
  if (layout === 'ai-shared') throw new LibraryRootError(`${dir} already has a .ai-shared folder`, 409, 'has-library');
  if (layout === 'domain') throw new LibraryRootError(`${dir} already holds skills, by domain. Pick it as it is; nothing needs to be created there.`, 409, 'has-skills');
  const problem = createProblem(dir);
  if (problem) throw problem;
  try {
    mkdirSync(dir, { recursive: true });
    cpSync(join(TEMPLATE, '.ai-shared'), join(dir, '.ai-shared'), { recursive: true });
    for (const f of ['.gitignore', 'README.md']) {
      if (!existsSync(join(dir, f))) cpSync(join(TEMPLATE, f), join(dir, f));
    }
  } catch (err) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(err.code)) throw notWritable(dir);
    throw err;
  }
  if (!existsSync(join(dir, '.git'))) execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { stdio: 'ignore' });
  return inspectLibrary(dir);
}

function saveSettings(settings) {
  mkdirSync(dirname(LIBRARY_SETTINGS_PATH), { recursive: true });
  writeFileSync(LIBRARY_SETTINGS_PATH, JSON.stringify(settings, null, 2) + '\n');
}

/** Remember the domain a new skill was approved into; the next one is prefilled with it. */
export function saveLastDomain(domain) {
  if (!DOMAIN_RE.test(domain)) throw new LibraryRootError(`not a domain name: ${domain}`);
  saveSettings({ root: storedLibraryRoot(LIBRARY_SETTINGS_PATH), lastDomain: domain });
}

/**
 * Save the library root: "~/repo", an absolute path, or null/"" to go back to the default. Either
 * layout is accepted, and it is stored absolute: the container's home is not the host's, so a saved
 * "~" would name another folder there. Nothing is written into a library that already exists.
 * `init: true` creates the library skeleton in a new or empty folder.
 */
export function setLibraryRoot(value, { init = false, home = homedir() } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) {
    saveSettings({ root: null, lastDomain: null });
    return describeLibraryRoot({ home });
  }
  const abs = expand(raw, home);
  if (!isAbsolute(abs)) throw new LibraryRootError(`use ~, ~/folder or an absolute path: ${raw}`, 400, 'not-absolute');
  if (!init && !isDir(abs)) throw new LibraryRootError(`not a folder on this machine: ${abs}`, 404, 'missing');
  let layout = detectLayout(abs);
  if (!layout && !init) {
    throw createProblem(abs) ?? new LibraryRootError(`${abs} has no skill library: no .ai-shared folder, and no <domain>/skills/<name>/SKILL.md. Create an empty library there, or pick a folder that has one.`, 422, 'no-library', { canCreate: true });
  }
  if (!layout || (init && layout === 'domain')) {
    initLibrary(abs);
    layout = 'ai-shared';
  }
  const real = realpathSync(abs);
  ensureSupport({ root: real, layout });
  const before = storedLibraryRoot(LIBRARY_SETTINGS_PATH);
  const same = before !== null && resolve(expand(before, home)) === real;
  saveSettings({ root: real, lastDomain: same ? storedLastDomain(LIBRARY_SETTINGS_PATH) : null });
  return describeLibraryRoot({ home });
}
