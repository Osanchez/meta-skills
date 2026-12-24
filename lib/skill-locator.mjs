/**
 * skill-locator.mjs — the one answer to "where is skill X", for both library layouts (see roots.mjs).
 *
 * A skill has two folders. The PACKAGE (SKILL.md, references, scripts) is what ships. The EVALS
 * (eval-contract.md, tests/) are the grader's answer key. In an ai-shared library, a staged draft and a
 * starter they are the same folder; in a domain library the evals are kept in the private support folder.
 *
 * The domain folders are scanned only when `skillsDir` is the live library and its layout is `domain`.
 * Any other `skillsDir` (a staged run, a test's fixture) is a flat folder of skills. Nothing is cached,
 * so a skill added on disk appears on the next read.
 */

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep, posix } from 'node:path';
import {
  APP_ROOT, LIBRARY_ROOT, LIBRARY_LAYOUT, LIVE_SKILLS_DIR, DOMAIN_RE, domainSkills, resolveSkillsDir,
} from './roots.mjs';

const ACTIVE = resolveSkillsDir();
const BUILTIN_DIR = join(APP_ROOT, 'templates', 'library', '.ai-shared', 'skills');

/** One skill name in two domains of the live library. */
export class SkillClashError extends Error {
  constructor(name, dirs) {
    super(`"${name}" exists in more than one domain: ${dirs.join(' and ')}. Rename or remove one of them first.`);
    this.name = 'SkillClashError';
    this.status = 409;
    this.dirs = dirs;
  }
}

const isDomain = (skillsDir) => LIBRARY_LAYOUT === 'domain' && resolve(skillsDir) === LIVE_SKILLS_DIR;
const isSegment = (name) => typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function listFlat(skillsDir) {
  if (!existsSync(skillsDir)) return [];
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillsDir, e.name, 'SKILL.md')))
    .map((e) => ({ name: e.name, dir: join(skillsDir, e.name), domain: null, clash: null }))
    .sort(byName);
}

/** Every skill as [{ name, dir, domain|null, clash: [domains]|null }], by name. A clash lists once, from its first domain. */
export function listSkills(skillsDir = ACTIVE) {
  if (!isDomain(skillsDir)) return listFlat(skillsDir);
  const found = new Map();
  for (const { name, dir, domain } of domainSkills(LIBRARY_ROOT)) {
    const first = found.get(name);
    if (first) first.clash = [...(first.clash ?? [first.domain]), domain];
    else found.set(name, { name, dir, domain, clash: null });
  }
  return [...found.values()].sort(byName);
}

/** The package folder, or null when there is no such skill. */
export function skillDir(name, skillsDir = ACTIVE) {
  if (!isSegment(name)) return null;
  if (isDomain(skillsDir)) return listSkills(skillsDir).find((s) => s.name === name)?.dir ?? null;
  const dir = join(skillsDir, name);
  return existsSync(join(dir, 'SKILL.md')) ? dir : null;
}

/** Where the evals of the skill whose package is `dir` are. */
export function evalDirFor(dir) {
  if (LIBRARY_LAYOUT !== 'domain') return dir;
  const roots = [LIBRARY_ROOT];
  try { roots.push(realpathSync(LIBRARY_ROOT)); } catch { /* gone: compare the plain path only */ }
  for (const root of roots) {
    const [domain, skills, name, ...rest] = relative(root, resolve(dir)).split(sep);
    if (DOMAIN_RE.test(domain) && skills === 'skills' && isSegment(name) && !rest.length) return join(LIVE_SKILLS_DIR, name);
  }
  return dir;
}

/** The evals folder by name. It may not exist yet. */
export function evalDir(name, skillsDir = ACTIVE) {
  return join(skillsDir, name);
}

/** The folder a package-relative path is under: evals for `tests/` and `eval-contract.md`, else the package (or null). */
export function packageFileBase(name, relPath) {
  const [first, ...rest] = posix.normalize(String(relPath).replaceAll('\\', '/')).split('/');
  const isEval = first === 'tests' || (first === 'eval-contract.md' && !rest.length);
  return isEval ? evalDir(name) : skillDir(name);
}

/**
 * The live skill's folder relative to the library repo, with forward slashes, for git and for text.
 * In the domain layout a skill that is not there has no folder, so the answer is null.
 */
export function skillRelDir(name) {
  const dir = LIBRARY_LAYOUT === 'domain' ? skillDir(name, LIVE_SKILLS_DIR) : join(LIVE_SKILLS_DIR, name);
  return dir && relative(LIBRARY_ROOT, dir).split(sep).join('/');
}

/** The hub's own starter skills, for a library that does not hold them. An ai-shared library has its own copies. */
export function listBuiltins() {
  return LIBRARY_LAYOUT === 'domain' ? listFlat(BUILTIN_DIR) : [];
}

export function builtinSkillDir(name) {
  return listBuiltins().find((s) => s.name === name)?.dir ?? null;
}

/** Refuse to act on a live skill whose name does not say which folder is meant. */
export function assertNoClash(name) {
  const skill = listSkills(LIVE_SKILLS_DIR).find((s) => s.name === name);
  if (skill?.clash) throw new SkillClashError(name, skill.clash.map((d) => join(LIBRARY_ROOT, d, 'skills', name)));
}
