/**
 * roots.mjs — the two roots everything else is derived from, resolved once at import time.
 *
 *   APP_ROOT      this checkout: the hub's code, bench runners, tooling and integration clients.
 *   LIBRARY_ROOT  the git repo that holds the skill library the hub works on. Approved skills are
 *                 committed there.
 *
 * A library has one of two layouts (LIBRARY_LAYOUT):
 *   ai-shared  everything lives under `<LIBRARY_ROOT>/.ai-shared/` (skills/, probes/, context/,
 *              guides/, mods/, workflows/, mcp/, generated/, personal/).
 *   domain     skills live in `<LIBRARY_ROOT>/<domain>/skills/<name>/`. Everything else is kept out of
 *              that repo, in a private support folder under STATE_DIR (SUPPORT_ROOT).
 * Ask lib/skill-locator.mjs where a skill is, rather than joining a path.
 *
 * The library root is chosen, in order, by:
 *   1. METASKILLS_LIBRARY_ROOT (env)
 *   2. state/library.json  { "root": "~/some/repo" }  — written by the Settings page
 *   3. <APP_ROOT>/library  — the empty library `npm run setup` creates
 *
 * Any existing repo with either layout can be pointed at, so the hub can run against a
 * library it did not create. A change takes effect on the next start, because every path below is
 * a constant.
 *
 * Nothing here has side effects beyond reading one small file, so tooling modules can import it.
 */

import { readFileSync, statSync, lstatSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { resolve, join, dirname, basename, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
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

function storedSetting(key, path) {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'))[key];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch { return null; }
}

/** The stored library root, unexpanded, or null when none has been saved. */
export function storedLibraryRoot(path = LIBRARY_SETTINGS_PATH) {
  return storedSetting('root', path);
}

/** The domain the last new skill was approved into, or null. */
export function storedLastDomain(path = LIBRARY_SETTINGS_PATH) {
  return storedSetting('lastDomain', path);
}

/** A domain folder's name. Never a dot folder, so `.ai-shared/skills/` can not read as a domain. */
export const DOMAIN_RE = /^[a-z0-9][a-z0-9-]*$/;

const isRealDir = (p) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
const subfolders = (dir) => {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return []; }
};

/** Every `<root>/<domain>/skills/<name>/SKILL.md`, as [{ domain, name, dir }] sorted by domain, then name. */
export function domainSkills(root) {
  const out = [];
  for (const domain of subfolders(root)) {
    if (!DOMAIN_RE.test(domain) || domain === 'node_modules') continue;
    const skills = join(root, domain, 'skills');
    if (!isRealDir(skills)) continue; // a symlinked folder is ignored
    for (const name of subfolders(skills)) {
      const dir = join(skills, name);
      if (!name.startsWith('.') && existsSync(join(dir, 'SKILL.md'))) out.push({ domain, name, dir });
    }
  }
  return out;
}

/** 'ai-shared', 'domain', or null when the folder holds no library. `.ai-shared` wins when both exist. */
export function detectLayout(root) {
  if (existsSync(join(root, '.ai-shared'))) return 'ai-shared';
  return domainSkills(root).length ? 'domain' : null;
}

/** The folder whose `.ai-shared/` holds a library's support files: the library itself, or a private one. */
export function supportRootFor(root, layout) {
  if (layout !== 'domain') return root;
  let real = root;
  try { real = realpathSync(root); } catch { /* not there: name it by the path given */ }
  return join(STATE_DIR, 'libraries', `${basename(real)}-${createHash('sha256').update(real).digest('hex').slice(0, 8)}`);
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

export const LIBRARY_LAYOUT = detectLayout(LIBRARY_ROOT) ?? 'ai-shared';

/** LIBRARY_ROOT, or in the domain layout the private folder that keeps what must not be committed. */
export const SUPPORT_ROOT = supportRootFor(LIBRARY_ROOT, LIBRARY_LAYOUT);
export const AI_SHARED_DIR = join(SUPPORT_ROOT, '.ai-shared');

/**
 * The live skills. In the domain layout this is the private EVALS folder: `<name>/` holds that
 * skill's contract and tests, never a SKILL.md, so code that joins a name onto it instead of asking
 * the locator finds no skill, or writes privately. It can not write into the public repo.
 */
export const LIVE_SKILLS_DIR = join(AI_SHARED_DIR, 'skills');

/**
 * Where skills are read from. `METASKILLS_SKILLS_DIR` (an absolute path) overrides the library's
 * `.ai-shared/skills`. It exists so a Tier-3 run can measure a STAGED candidate before approval:
 * the web server sets it, for that one child process only, to `<state>/staging/<candidateId>`, and
 * every runner then reads and installs `<dir>/<skill>` from there. Results still go under the skill
 * name. A relative value is refused rather than resolved against some cwd.
 */
export function resolveSkillsDir(env = process.env, base = AI_SHARED_DIR) {
  const o = env.METASKILLS_SKILLS_DIR;
  if (o === undefined || o === '') return join(base, 'skills');
  if (!isAbsolute(o)) throw new Error(`METASKILLS_SKILLS_DIR must be an absolute path, got "${o}"`);
  return resolve(o);
}

/** App-owned locations. */
export const BENCH_DIR = join(APP_ROOT, 'bench');
export const TOOLING_DIR = join(APP_ROOT, 'tooling');
export const INTEGRATIONS_DIR = join(APP_ROOT, 'integrations');

/** Tier-3 results are data: they live in the state dir, not beside the runner code. */
export const BENCH_RESULTS_DIR = join(STATE_DIR, 'bench-results');
