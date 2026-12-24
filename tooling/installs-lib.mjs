// installs-lib.mjs — per-user installs of this repo's skills and Kiro workflows.
//
// A skill reaches a harness by being copied into that harness's home skill directory; a workflow by being
// copied into a registered repo's .kiro/workflows/. Each install is a choice one person makes, so nothing here
// installs everywhere by default. The CLI (installs.mjs), ai:setup, ai:sync and the meta-skills hub
// all go through these functions, so they cannot disagree about what is installed where.
//
// Ownership: an installed skill carries INSTALL_MARKER, whose `source` is the skill's folder in its
// library (or the legacy OpenSkills marker pointing at .ai-shared/skills); a workflow file is listed
// in its directory's provenance marker. Only owned copies are ever updated or removed. A same-named
// skill or recipe from another source is reported as `foreign` and left alone.
//
// Updating is content-based: a copy whose hash differs from the canonical source is `outdated`, and
// updateInstalls() refreshes every owned copy, so whatever is installed follows the source. A copy that
// came from another library is left alone until a person installs over it.
import { readdir, readFile, writeFile, mkdir, rm, cp, copyFile } from 'fs/promises';
import { existsSync, readFileSync, realpathSync, accessSync, constants } from 'fs';
import { join, resolve, relative, dirname, sep } from 'path';
import { homedir } from 'os';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { packageCopyFilter, isExcludedFromPackage } from './skill-package.mjs';
import { parseSimpleYaml } from './config.mjs';
import {
  WORKFLOWS_SRC, KIRO_WORKFLOWS_DIR, WORKFLOW_PROVENANCE, listWorkflowFiles, readProvenance, workflowStem,
} from './workflows-lib.mjs';
import { REPO_ROOT, AI_SHARED_DIR, LIVE_SKILLS_DIR, DOMAIN_RE } from '../lib/roots.mjs';
import {
  listSkills, skillDir, skillRelDir, listBuiltins, builtinSkillDir, assertNoClash, SkillClashError,
} from '../lib/skill-locator.mjs';
import { extractFrontmatter } from './judge-skills.mjs';
import { parseRequires, requiresText } from './skill-requires.mjs';
import { workspaceRoot } from './workspace-root.mjs';
import { mcpStatus, installMcp, uninstallMcp, updateMcps, McpError } from './mcps-lib.mjs';

export const SKILLS_SRC = LIVE_SKILLS_DIR;
export const INSTALL_MARKER = '.ai-shared-install.json';
const OPENSKILLS_MARKER = '.openskills.json';
// The repo-projection marker (generate-skills.mjs). Never written here, but excluded from the hash
// so a copy made by either path compares equal to the source.
const PROJECTION_MARKER = '.ai-shared-source.json';
const MARKERS = new Set([INSTALL_MARKER, OPENSKILLS_MARKER, PROJECTION_MARKER]);

/**
 * Every harness a skill can be installed into. `dir` is the folder under the user's home it reads
 * personal skills from; `projectDir` is the folder inside a repo it reads that project's skills
 * from. Adding a harness is one row.
 */
export const SKILL_HARNESSES = [
  { id: 'claude-code', label: 'Claude Code', dir: '.claude/skills', projectDir: '.claude/skills' },
  { id: 'kiro', label: 'Kiro', dir: '.kiro/skills', projectDir: '.kiro/skills' },
  { id: 'cursor', label: 'Cursor', dir: '.cursor/skills', projectDir: '.cursor/skills' },
  { id: 'copilot', label: 'Copilot CLI', dir: '.copilot/skills', projectDir: '.github/skills' },
  // Codex reads personal skills from $HOME/.agents/skills (the cross-agent location), not ~/.codex,
  // and a repo's from <repo>/.agents/skills.
  { id: 'codex', label: 'Codex', dir: '.agents/skills', projectDir: '.agents/skills' },
];

/** Every repo-level skill folder any harness reads — what an eval checkout must be free of. */
export const PROJECT_SKILL_DIRS = [...new Set(SKILL_HARNESSES.map((h) => h.projectDir))];

export const INSTALL_KINDS = ['skill', 'workflow', 'mcp'];
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class InstallError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/**
 * The folder "every project" skill installs go under: the home folder (see
 * workspace-root.mjs). METASKILLS_INSTALL_HOME overrides it (tests, sandboxes).
 */
export function installHome() {
  // A test that reaches this without a sandbox would install into (and prune) the developer's real
  // ~/.claude/skills and ~/.kiro/skills from the fixture library. It has happened: the scheduler's
  // install-update job ran inside the suite and replaced the real installs. Refuse instead.
  if (process.env.NODE_TEST_CONTEXT && !process.env.METASKILLS_INSTALL_HOME) {
    throw new Error('refusing to install into the real home folder from a test: set METASKILLS_INSTALL_HOME '
      + '(tests/setup-isolated-state.mjs does)');
  }
  return process.env.METASKILLS_INSTALL_HOME || workspaceRoot();
}

/**
 * Whether ai:sync still copies skills / workflows into every registered repo. Off by default
 * once `distribution.repoProjection` says so; a missing block keeps the old behaviour.
 */
export function repoProjection(configPath = join(AI_SHARED_DIR, 'ai.config.yaml')) {
  let cfg = {};
  try { cfg = parseSimpleYaml(readFileSync(configPath, 'utf8')); } catch { /* defaults below */ }
  const p = cfg?.distribution?.repoProjection ?? {};
  return { skills: p.skills !== false, workflows: p.workflows !== false };
}

function within(root, target) {
  const r = resolve(root);
  const t = resolve(target);
  return t !== r && t.startsWith(r + sep);
}

/** METASKILLS_IN_CONTAINER, same parse as lib/config.mjs. */
function inContainer(env = process.env) {
  const v = String(env.METASKILLS_IN_CONTAINER ?? '').trim().toLowerCase();
  return Boolean(v) && v !== '0' && v !== 'false';
}

const CONTAINER_REASON = 'the hub runs in a container and cannot reach the harness folders in your home; copy the skill folder there yourself, or download it';

/** Why nothing can be written under `dir`, or null. A folder that does not exist yet is judged by its nearest parent. */
function notWritable(dir) {
  let p = resolve(dir);
  while (!existsSync(p) && dirname(p) !== p) p = dirname(p);
  try { accessSync(p, constants.W_OK); return null; } catch { return `the hub cannot write to ${p} (it is read-only)`; }
}

/** Why the hub can not install into `dir`, or null. In a container the home folder is the container's own. */
function unavailableReason(scope, dir) {
  return scope === 'user' && inContainer() ? CONTAINER_REASON : notWritable(dir);
}

const availability = (scope, dir) => {
  const reason = unavailableReason(scope, dir);
  return reason ? { unavailable: true, reason } : { unavailable: false };
};

/** Why no harness's home folder can be installed into, by harness id: { id: reason | null }. */
export function harnessAvailability({ home = installHome() } = {}) {
  return Object.fromEntries(SKILL_HARNESSES.map((h) => [h.id, unavailableReason('user', join(home, h.dir))]));
}

async function readJsonFile(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

// ─── Skills ─────────────────────────────────────────────────────────────────────────────────────

/** Every skill that can be installed: the library's, and the hub's starters a domain library does not hold. */
export async function canonicalSkills(skillsSrc = SKILLS_SRC) {
  const names = listSkills(skillsSrc).map((s) => s.name);
  if (skillsSrc === SKILLS_SRC) names.push(...listBuiltins().map((s) => s.name));
  return [...new Set(names)].sort();
}

/** The folder a skill is installed or exported from, or null. A library skill beats a starter of the same name. */
export function sourceDir(name, skillsSrc = SKILLS_SRC) {
  return skillDir(name, skillsSrc) ?? (skillsSrc === SKILLS_SRC ? builtinSkillDir(name) : null);
}

/** What a marker records as the skill's source: its folder in the library, never a machine path. */
export function sourceLabel(name, skillsSrc = SKILLS_SRC) {
  return (skillsSrc === SKILLS_SRC && skillRelDir(name)) || `.ai-shared/skills/${name}`;
}

/** `.ai-shared/skills/<name>` or `<domain>/skills/<name>`. */
function isSourceOf(source, name) {
  if (source === `.ai-shared/skills/${name}`) return true;
  const [domain, skills, last, ...rest] = String(source).split('/');
  return DOMAIN_RE.test(domain) && skills === 'skills' && last === name && !rest.length;
}

function refuseClash(name, skillsSrc) {
  if (skillsSrc !== SKILLS_SRC) return;
  try { assertNoClash(name); } catch (err) {
    if (err instanceof SkillClashError) throw new InstallError(err.message, err.status);
    throw err;
  }
}

async function packageFiles(dir, base = dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    const rel = relative(base, abs).split(sep).join('/');
    if (isExcludedFromPackage(rel)) continue;
    if (e.isDirectory()) out.push(...(await packageFiles(abs, base)));
    else if (!(dir === base && MARKERS.has(e.name))) out.push(rel);
  }
  return out.sort();
}

/** Content hash of a skill package: the distributed files only, markers excluded. */
export async function hashSkillPackage(dir) {
  const hash = createHash('sha256');
  for (const rel of await packageFiles(dir)) {
    hash.update(rel).update('\0').update(await readFile(join(dir, rel))).update('\0');
  }
  return hash.digest('hex');
}

/** A frontmatter list value, whether written as a YAML block list or inline `[a, b]`. */
function asList(v) {
  if (Array.isArray(v)) return v.map(String).map((x) => x.trim()).filter(Boolean);
  if (typeof v !== 'string' || !v.trim()) return [];
  return v.trim().replace(/^\[|\]$/g, '').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

/** The `metadata.skillport.repos` value for a skill that is not tied to any one repo. */
export const ANY_REPO = 'all';

/**
 * The repos a skill says it supports: `metadata.skillport.repos`, as repos.yaml keys, or `all`.
 * `all` (or no tag, which only third-party skills may have) means any registered repo.
 */
export function declaredRepos(content) {
  return asList(extractFrontmatter(content)?.metadata?.skillport?.repos);
}

/** Whether a skill with these declared repos may be installed into `repoKey`. */
export function supportsRepo(declared, repoKey) {
  return declared.length === 0 || declared.includes(ANY_REPO) || declared.includes(repoKey);
}

export async function skillRepos(name, skillsSrc = SKILLS_SRC) {
  try { return declaredRepos(await readFile(join(sourceDir(name, skillsSrc), 'SKILL.md'), 'utf8')); } catch { return []; }
}

/**
 * Who wrote `dir`. `owned` — this repo's install path (either marker in a home folder, the install
 * marker in a repo). `legacy` — a copy the old repo projection left in a repo: ours to remove or
 * convert, but not refreshed automatically, because ai:sync removes it when projection is off.
 */
async function ownedSkillDir(dir, name, scope = 'user') {
  const mine = await readJsonFile(join(dir, INSTALL_MARKER));
  if (mine && isSourceOf(mine.source, name)) return { owned: true, legacy: false, installedAt: mine.installedAt ?? null, library: mine.repo ?? null, recorded: Boolean(mine.repo), source: mine.source };
  if (scope === 'user') {
    const legacy = await readJsonFile(join(dir, OPENSKILLS_MARKER));
    if (legacy && typeof legacy.source === 'string' && legacy.source.includes('.ai-shared/skills')) {
      const at = legacy.source.indexOf('/.ai-shared/skills');
      return { owned: true, legacy: false, installedAt: legacy.installedAt ?? null, library: at > 0 ? legacy.source.slice(0, at) : null };
    }
  } else {
    const projected = await readJsonFile(join(dir, PROJECTION_MARKER));
    if (projected && projected.source === `.ai-shared/skills/${name}`) return { owned: false, legacy: true, installedAt: null };
  }
  return { owned: false, legacy: false, installedAt: null };
}

function harnessById(id) {
  const h = SKILL_HARNESSES.find((x) => x.id === id);
  if (!h) throw new InstallError(`unknown harness: ${id}`);
  return h;
}

/** The folder a target's copy lives in: a harness's home folder, or its folder inside a repo. */
function targetRoot(target, { home, repos }) {
  const h = harnessById(target.harness);
  if (target.scope === 'user') return join(home, h.dir);
  const repo = repos.find((r) => r.key === target.repo);
  if (!repo) throw new InstallError(`unknown or unavailable repo: ${target.repo}`);
  return join(repo.root, h.projectDir);
}

/** `<repo>:<harness>` — a repo target's id. A bare harness id is the home-folder target. */
export function parseSkillTargetId(id) {
  const s = String(id);
  const i = s.lastIndexOf(':');
  if (i <= 0) return { scope: 'user', harness: harnessById(s).id };
  return { scope: 'repo', repo: s.slice(0, i), harness: harnessById(s.slice(i + 1)).id };
}

async function targetState(dir, name, scope, want) {
  if (!existsSync(dir)) return { state: 'absent' };
  const { owned, legacy, installedAt, ...from } = await ownedSkillDir(dir, name, scope);
  if (legacy) return { state: 'legacy' };
  if (!owned) return { state: 'foreign' };
  return { state: (await hashSkillPackage(dir)) === want ? 'installed' : 'outdated', installedAt, otherLibrary: recordsAnotherLibrary(from) };
}

/**
 * Where one skill is installed. One target per harness in the home folder, then one per harness in
 * each repo the skill supports (every registered repo when it declares none). A repo it does not
 * support still shows up when it already holds a copy, marked `supported: false`, so that copy can
 * be removed. `state`: installed | outdated | absent | foreign | legacy. `unavailable: true` with a
 * `reason` is a target the hub can not write to.
 */
export async function skillStatus(name, opts = {}) {
  return readStatus(name, opts);
}

/** `goneOk`: report on the copies of a skill the library does not hold, so they can be uninstalled. */
async function readStatus(name, { home = installHome(), skillsSrc = SKILLS_SRC, repos = [], sourceHash } = {}, goneOk = false) {
  if (!NAME_RE.test(String(name))) throw new InstallError(`invalid skill name: ${name}`);
  const src = sourceDir(name, skillsSrc);
  if (!src && !goneOk) throw new InstallError(`no such skill: ${name}`, 404);
  const want = sourceHash ?? (src ? await hashSkillPackage(src) : null);
  const content = src ? await readFile(join(src, 'SKILL.md'), 'utf8') : '';
  const declared = declaredRepos(content);
  const requires = parseRequires(content);
  const targets = [];
  for (const h of SKILL_HARNESSES) {
    const path = join(home, h.dir, name);
    targets.push({ id: h.id, scope: 'user', harness: h.id, label: h.label, path, supported: true, ...(await targetState(path, name, 'user', want)), ...availability('user', join(home, h.dir)) });
  }
  for (const repo of repos) {
    const supported = supportsRepo(declared, repo.key);
    for (const h of SKILL_HARNESSES) {
      const path = join(repo.root, h.projectDir, name);
      const st = await targetState(path, name, 'repo', want);
      if (!supported && !['installed', 'outdated', 'legacy'].includes(st.state)) continue;
      targets.push({ id: `${repo.key}:${h.id}`, scope: 'repo', repo: repo.key, harness: h.id, label: `${h.label} · ${repo.key}`, path, supported, ...st, ...availability('repo', join(repo.root, h.projectDir)) });
    }
  }
  const available = new Set(repos.map((r) => r.key));
  return { kind: 'skill', name, sourceHash: want, root: home, repos: declared, unavailableRepos: declared.filter((k) => k !== ANY_REPO && !available.has(k)), requires: { ...requires, text: requiresText(requires) }, targets };
}

async function copySkill(name, target, { home, skillsSrc, repos }) {
  const src = sourceDir(name, skillsSrc);
  const source = sourceLabel(name, skillsSrc);
  const root = targetRoot(target, { home, repos });
  const dest = join(root, name);
  if (!within(root, dest)) throw new InstallError(`refusing to write outside ${root}: ${name}`);
  await rm(dest, { recursive: true, force: true }); // a clean copy, so files deleted upstream go too
  await mkdir(dest, { recursive: true });
  await cp(src, dest, { recursive: true, filter: packageCopyFilter(src) });
  if (target.scope === 'repo') {
    // A repo copy is committed, so its marker carries nothing machine- or time-specific.
    await writeFile(join(dest, INSTALL_MARKER), JSON.stringify({ source }, null, 2) + '\n');
    return;
  }
  const installedAt = new Date().toISOString();
  await writeFile(join(dest, INSTALL_MARKER), JSON.stringify({ source, repo: REPO_ROOT, installedAt }, null, 2) + '\n');
  // `npx openskills read` and ai:setup's own ownership check read this marker from ~/.claude/skills.
  if (target.harness === 'claude-code') {
    await writeFile(join(dest, OPENSKILLS_MARKER), JSON.stringify({ source: src, sourceType: 'local', localPath: src, installedAt }, null, 2) + '\n');
  }
}

async function removeSkill(name, target, { home, repos }) {
  const root = targetRoot(target, { home, repos });
  const dest = join(root, name);
  if (!within(root, dest)) throw new InstallError(`refusing to remove outside ${root}: ${name}`);
  await rm(dest, { recursive: true, force: true });
}

/** Resolve requested ids against a status. Unknown or unoffered ids are refused, never guessed. */
function pickTargets(requested, status, fallback) {
  if (requested === 'all' || requested == null) return status.targets.filter(fallback);
  const ids = Array.isArray(requested) ? requested : [requested];
  for (const id of ids) parseSkillTargetId(id); // throws on an unknown harness
  const unknown = ids.filter((id) => !status.targets.some((t) => t.id === id));
  if (unknown.length) {
    const declared = status.repos.length ? ` (it supports: ${status.repos.join(', ')})` : '';
    throw new InstallError(`not an install target for ${status.name}: ${unknown.join(', ')}${declared}`);
  }
  return status.targets.filter((t) => ids.includes(t.id));
}

/**
 * Install (or refresh) one skill into the chosen targets. `'all'` means every harness in the home
 * folder — repo targets are always named, since each one is a change to that repo's tree. Foreign
 * copies are skipped, a repo the skill does not support or a folder the hub can not write to is
 * refused, and a legacy projected copy is replaced by a real install. A copy from another library is
 * replaced too, even when it is identical, so that updates follow this library from then on.
 */
export async function installSkill(name, targets = 'all', { home = installHome(), skillsSrc = SKILLS_SRC, repos = [] } = {}) {
  const before = await skillStatus(name, { home, skillsSrc, repos });
  refuseClash(name, skillsSrc);
  const results = [];
  for (const t of pickTargets(targets, before, (x) => x.scope === 'user')) {
    if (!t.supported) { results.push({ id: t.id, ok: false, action: 'skipped', reason: `${name} does not list ${t.repo} in metadata.skillport.repos` }); continue; }
    if (t.unavailable) { results.push({ id: t.id, ok: false, action: 'skipped', reason: t.reason }); continue; }
    if (t.state === 'foreign') { results.push({ id: t.id, ok: false, action: 'skipped', reason: `${t.path} exists and was not installed from this repo` }); continue; }
    if (t.state === 'installed' && !t.otherLibrary) { results.push({ id: t.id, ok: true, action: 'unchanged' }); continue; }
    await copySkill(name, t, { home, skillsSrc, repos });
    results.push({ id: t.id, ok: true, action: ['installed', 'outdated'].includes(t.state) ? 'updated' : 'installed' });
  }
  return { results, status: await skillStatus(name, { home, skillsSrc, repos }) };
}

/**
 * Remove one skill from the chosen targets; `'all'` means every copy this repo put anywhere. A copy
 * of a skill the library no longer holds can be removed too.
 */
export async function uninstallSkill(name, targets = 'all', { home = installHome(), skillsSrc = SKILLS_SRC, repos = [] } = {}) {
  const before = await readStatus(name, { home, skillsSrc, repos }, true);
  if (!sourceDir(name, skillsSrc) && !before.targets.some((t) => ['installed', 'outdated', 'legacy'].includes(t.state))) {
    throw new InstallError(`no such skill: ${name}`, 404);
  }
  const results = [];
  for (const t of pickTargets(targets, before, (x) => ['installed', 'outdated', 'legacy'].includes(x.state))) {
    if (t.state === 'absent') { results.push({ id: t.id, ok: true, action: 'unchanged' }); continue; }
    if (t.state === 'foreign') { results.push({ id: t.id, ok: false, action: 'skipped', reason: `${t.path} was not installed from this repo` }); continue; }
    const blocked = notWritable(targetRoot(t, { home, repos }));
    if (blocked) { results.push({ id: t.id, ok: false, action: 'skipped', reason: blocked }); continue; }
    await removeSkill(name, t, { home, repos });
    results.push({ id: t.id, ok: true, action: 'removed' });
  }
  return { results, status: await readStatus(name, { home, skillsSrc, repos }, true) };
}

/**
 * Every skill copy this repo installed — home folders and repo folders — including skills gone
 * from the source. Legacy projected copies are not included: the update never refreshes them.
 */
async function ownedSkillInstalls({ home, repos = [] }) {
  const roots = [
    ...SKILL_HARNESSES.map((h) => ({ target: { scope: 'user', harness: h.id, id: h.id }, root: join(home, h.dir) })),
    ...repos.flatMap((r) => SKILL_HARNESSES.map((h) => ({ target: { scope: 'repo', repo: r.key, harness: h.id, id: `${r.key}:${h.id}` }, root: join(r.root, h.projectDir) }))),
  ];
  const out = [];
  for (const { target, root } of roots) {
    if (!existsSync(root)) continue;
    for (const e of await readdir(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const { owned, library, recorded, source } = await ownedSkillDir(join(root, e.name), e.name, target.scope);
      if (owned) out.push({ target, name: e.name, library, recorded, source });
    }
  }
  return out;
}

const realOrSelf = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

/** Whether our marker names a library other than the current one, even one that is gone. */
function recordsAnotherLibrary({ library, recorded }) {
  return Boolean(recorded) && realOrSelf(library) !== realOrSelf(REPO_ROOT);
}

/**
 * Whether a copy of a skill this library does not hold came from another library, so it must stay when
 * the hub is pointed somewhere else. A home copy records its library, which counts even when its
 * folder is gone: it may only have been moved or not be mounted. An old OpenSkills marker
 * only implies one, so there the folder must exist. A repo copy is committed and records no machine
 * path, so it is ours only when this library's history has the skill.
 */
function fromAnotherLibrary(copy, skillsSrc) {
  const { target, library, recorded, source } = copy;
  if (recorded) return recordsAnotherLibrary(copy);
  if (target.scope === 'user') return Boolean(library) && existsSync(library) && realOrSelf(library) !== realOrSelf(REPO_ROOT);
  if (skillsSrc !== SKILLS_SRC) return false;
  try {
    return !execFileSync('git', ['-C', REPO_ROOT, 'log', '-1', '--format=%H', '--', source], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return true; }
}

// ─── Workflows ──────────────────────────────────────────────────────────────────────────────────

async function workflowFileFor(stem, workflowsSrc) {
  const { files } = await listWorkflowFiles(workflowsSrc);
  return files.find((f) => workflowStem(f) === stem) ?? null;
}

async function writeOwned(destDir, owned) {
  const marker = join(destDir, WORKFLOW_PROVENANCE);
  if (owned.length) {
    await mkdir(destDir, { recursive: true });
    await writeFile(marker, JSON.stringify({ source: '.ai-shared/workflows', files: [...new Set(owned)].sort() }, null, 2) + '\n');
  } else if (existsSync(marker)) {
    await rm(marker, { force: true });
  }
}

function pickRepos(targets, repos) {
  if (targets === 'all' || targets == null) return repos;
  const ids = Array.isArray(targets) ? targets : [targets];
  const unknown = ids.filter((id) => !repos.some((r) => r.key === id));
  if (unknown.length) throw new InstallError(`unknown or unavailable repo: ${unknown.join(', ')}`);
  return repos.filter((r) => ids.includes(r.key));
}

/** Where one Kiro workflow is installed: one target per registered repo with a local checkout. */
export async function workflowStatus(stem, { repos, workflowsSrc = WORKFLOWS_SRC } = {}) {
  const file = await workflowFileFor(stem, workflowsSrc);
  if (!file) throw new InstallError(`no such workflow: ${stem}`, 404);
  const source = await readFile(join(workflowsSrc, file));
  const targets = [];
  for (const repo of repos) {
    const destDir = join(repo.root, KIRO_WORKFLOWS_DIR);
    const dest = join(destDir, file);
    const base = { id: repo.key, label: `Kiro · ${repo.key}`, harness: 'kiro', path: dest, ...availability('repo', destDir) };
    if (!existsSync(dest)) { targets.push({ ...base, state: 'absent' }); continue; }
    const owned = (await readProvenance(destDir)) ?? [];
    if (!owned.includes(file)) { targets.push({ ...base, state: 'foreign' }); continue; }
    targets.push({ ...base, state: source.equals(await readFile(dest)) ? 'installed' : 'outdated' });
  }
  return { kind: 'workflow', name: stem, file, targets };
}

export async function installWorkflow(stem, targets = 'all', { repos, workflowsSrc = WORKFLOWS_SRC } = {}) {
  const before = await workflowStatus(stem, { repos, workflowsSrc });
  const results = [];
  for (const repo of pickRepos(targets, repos)) {
    const t = before.targets.find((x) => x.id === repo.key);
    if (t.unavailable) { results.push({ id: repo.key, ok: false, action: 'skipped', reason: t.reason }); continue; }
    if (t.state === 'foreign') { results.push({ id: repo.key, ok: false, action: 'skipped', reason: `${t.path} is the repo's own file` }); continue; }
    if (t.state === 'installed') { results.push({ id: repo.key, ok: true, action: 'unchanged' }); continue; }
    const destDir = join(repo.root, KIRO_WORKFLOWS_DIR);
    await mkdir(destDir, { recursive: true });
    await copyFile(join(workflowsSrc, before.file), join(destDir, before.file));
    await writeOwned(destDir, [...((await readProvenance(destDir)) ?? []), before.file]);
    results.push({ id: repo.key, ok: true, action: t.state === 'outdated' ? 'updated' : 'installed' });
  }
  return { results, status: await workflowStatus(stem, { repos, workflowsSrc }) };
}

export async function uninstallWorkflow(stem, targets = 'all', { repos, workflowsSrc = WORKFLOWS_SRC } = {}) {
  const before = await workflowStatus(stem, { repos, workflowsSrc });
  const results = [];
  for (const repo of pickRepos(targets, repos)) {
    const t = before.targets.find((x) => x.id === repo.key);
    if (t.state === 'absent') { results.push({ id: repo.key, ok: true, action: 'unchanged' }); continue; }
    if (t.state === 'foreign') { results.push({ id: repo.key, ok: false, action: 'skipped', reason: `${t.path} is the repo's own file` }); continue; }
    if (t.unavailable) { results.push({ id: repo.key, ok: false, action: 'skipped', reason: t.reason }); continue; }
    const destDir = join(repo.root, KIRO_WORKFLOWS_DIR);
    await rm(join(destDir, before.file), { force: true });
    await writeOwned(destDir, ((await readProvenance(destDir)) ?? []).filter((f) => f !== before.file));
    results.push({ id: repo.key, ok: true, action: 'removed' });
  }
  return { results, status: await workflowStatus(stem, { repos, workflowsSrc }) };
}

// ─── One entry point per action, and the auto-update ────────────────────────────────────────────

/** MCP errors carry their own status; surface them as install errors so callers handle one type. */
async function asInstallError(fn) {
  try { return await fn(); } catch (err) {
    if (err instanceof McpError) throw new InstallError(err.message, err.status);
    throw err;
  }
}

async function mcpTargets(name, home) {
  const status = await mcpStatus(name, { home });
  if (!inContainer()) return status;
  return { ...status, targets: status.targets.map((t) => ({ ...t, unavailable: true, reason: CONTAINER_REASON })) };
}

export async function statusOf(kind, name, opts = {}) {
  if (kind === 'mcp') return asInstallError(() => mcpTargets(name, opts.mcpHome ?? homedir()));
  if (kind === 'skill') return skillStatus(name, opts);
  if (kind === 'workflow') return workflowStatus(name, opts);
  throw new InstallError(`unknown kind: ${kind}`);
}

export async function applyInstall(kind, name, action, targets, opts = {}) {
  if (!['install', 'uninstall'].includes(action)) throw new InstallError(`unknown action: ${action}`);
  if (kind === 'mcp') {
    if (action === 'install' && inContainer()) throw new InstallError(CONTAINER_REASON, 409);
    const fn = action === 'install' ? installMcp : uninstallMcp;
    return asInstallError(() => fn(name, targets, { home: opts.mcpHome ?? homedir() }));
  }
  const fn = {
    skill: { install: installSkill, uninstall: uninstallSkill },
    workflow: { install: installWorkflow, uninstall: uninstallWorkflow },
  }[kind];
  if (!fn) throw new InstallError(`unknown kind: ${kind}`);
  return fn[action](name, targets, opts);
}

/**
 * Bring every owned install in line with the source: refresh outdated copies, and remove copies of
 * skills or recipes that left the source. Absent targets are never touched — an update follows
 * the installs a person chose and never adds one. A copy whose
 * marker names another library is never updated or removed here, only by an explicit install or uninstall; it is reported
 * as `skipped` when this library would have changed it.
 */
export async function updateInstalls({ home = installHome(), skillsSrc = SKILLS_SRC, repos = [], workflowsSrc = WORKFLOWS_SRC, dryRun = false, mcps = skillsSrc === SKILLS_SRC } = {}) {
  const changes = [];
  const errors = [];
  const names = new Set(await canonicalSkills(skillsSrc));
  const hashes = new Map();
  const skip = ({ name, target }) => changes.push({ kind: 'skill', name, target: target.id, action: 'skipped', why: 'installed from another library' });
  for (const copy of await ownedSkillInstalls({ home, repos })) {
    const { target, name } = copy;
    try {
      const root = targetRoot(target, { home, repos });
      if (!names.has(name)) {
        if (fromAnotherLibrary(copy, skillsSrc)) {
          if (copy.recorded) skip(copy);
          continue;
        }
        const blocked = notWritable(root);
        if (blocked) throw new InstallError(blocked);
        if (!dryRun) await removeSkill(name, target, { home, repos });
        changes.push({ kind: 'skill', name, target: target.id, action: 'removed', why: 'no longer in the library' });
        continue;
      }
      const other = recordsAnotherLibrary(copy);
      if (!other) refuseClash(name, skillsSrc);
      if (!hashes.has(name)) hashes.set(name, await hashSkillPackage(sourceDir(name, skillsSrc)));
      if ((await hashSkillPackage(join(root, name))) === hashes.get(name)) continue;
      if (other) { skip(copy); continue; }
      const blocked = unavailableReason(target.scope, root);
      if (blocked) throw new InstallError(blocked);
      if (!dryRun) await copySkill(name, target, { home, skillsSrc, repos });
      changes.push({ kind: 'skill', name, target: target.id, action: 'updated' });
    } catch (err) {
      errors.push({ kind: 'skill', name, target: target.id, error: err.message });
    }
  }

  const { files } = await listWorkflowFiles(workflowsSrc);
  for (const repo of repos) {
    const destDir = join(repo.root, KIRO_WORKFLOWS_DIR);
    const owned = await readProvenance(destDir);
    if (!owned) continue;
    const keep = [];
    for (const f of owned) {
      try {
        if (!files.includes(f)) {
          if (!dryRun) await rm(join(destDir, f), { force: true });
          changes.push({ kind: 'workflow', name: workflowStem(f) ?? f, target: repo.key, action: 'removed', why: 'no longer in .ai-shared/workflows' });
          continue;
        }
        keep.push(f);
        const dest = join(destDir, f);
        const same = existsSync(dest) && (await readFile(join(workflowsSrc, f))).equals(await readFile(dest));
        if (same) continue;
        if (!dryRun) await copyFile(join(workflowsSrc, f), dest);
        changes.push({ kind: 'workflow', name: workflowStem(f), target: repo.key, action: 'updated' });
      } catch (err) {
        errors.push({ kind: 'workflow', name: f, target: repo.key, error: err.message });
      }
    }
    if (!dryRun && keep.length !== owned.length) await writeOwned(destDir, keep);
  }

  // MCP registrations this repo wrote follow the manifest's url. Skipped in sandboxed calls (tests
  // pass their own skills source), so an update there never touches the real harness configs.
  if (mcps) {
    // MCP configs are read by each harness from the real home folder, whatever the root folder is.
    const m = await updateMcps({ home: homedir(), dryRun });
    changes.push(...m.changes);
    errors.push(...m.errors);
  }
  return { changes, errors };
}

/**
 * Where each skill is installed, for the list view: home-folder harnesses, and per repo the
 * harnesses that repo has it for. `declaredRepos` rides along so the list can filter on it.
 */
export async function skillInstallSummary({ home = installHome(), skillsSrc = SKILLS_SRC, repos = [] } = {}) {
  const out = {};
  const isIn = (t) => t.state === 'installed' || t.state === 'outdated';
  for (const name of await canonicalSkills(skillsSrc)) {
    const s = await skillStatus(name, { home, skillsSrc, repos });
    const user = s.targets.filter((t) => t.scope === 'user');
    const inRepos = {};
    for (const t of s.targets.filter((x) => x.scope === 'repo' && isIn(x))) (inRepos[t.repo] ??= []).push(t.harness);
    out[name] = {
      installed: user.filter(isIn).map((t) => t.harness),
      outdated: s.targets.filter((t) => t.state === 'outdated').map((t) => t.id),
      repos: inRepos,
      declaredRepos: s.repos,
    };
  }
  return out;
}

/** True when nothing from this repo is installed in any harness — a machine that was never set up. */
export async function noSkillsInstalled({ home = installHome() } = {}) {
  return (await ownedSkillInstalls({ home, repos: [] })).length === 0;
}
