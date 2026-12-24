// repo-settings.mjs — where each repo lives on this machine, and the personal repos a person added.
//
// Resolution is scripts/repo-path.mjs's, unchanged: env, the personal MCP env file, repos.local.conf,
// repos.conf, repos.yaml, then ~/<name>. This module adds the two things a settings screen needs:
//
//   - setting a repo's location writes METASKILLS_REPO_ROOT_<KEY> into .ai-shared/personal/
//     repo-roots.env — the file CLAUDE.md names as the one home for repo roots, which the ai:*
//     tooling and the context MCP daemon both read — so the hub, the CLI and the MCP cannot disagree;
//   - repos that are not in repos.yaml can be added for this person only, in
//     .ai-shared/personal/repos.added.json. They are install targets; they are not part of the shared
//     registry, so ai:sync does not project into them and the MCP does not cascade over them.
//
// Both files are gitignored. Only METASKILLS_REPO_ROOT_* lines of the env file are ever read or written here;
// the daemon's other settings in that file are left byte for byte.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, realpathSync } from 'fs';
import { join, resolve, dirname, isAbsolute, basename, sep } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { candidates, resolveRepoPath, brokenOverride, ALIASES, canonical } from './repo-path.mjs';
import { workspaceRoot } from './workspace-root.mjs';

import { REPO_ROOT, SUPPORT_ROOT } from '../lib/roots.mjs';
export { REPO_ROOT };
const KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export class RepoSettingsError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const personalEnvPath = (root) => join(root, '.ai-shared/personal/repo-roots.env');
const addedPath = (root) => join(root, '.ai-shared/personal/repos.added.json');

/** The variable a repo's location is stored under — keyed by its repos.yaml name, as the MCP reads it. */
export function envKeyFor(key) {
  return 'METASKILLS_REPO_ROOT_' + String(key).toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/** repos.yaml keys with their declared `root:`, in file order. */
export function registryRepos(root = SUPPORT_ROOT) {
  const out = [];
  const path = join(root, '.ai-shared/context/repos.yaml');
  if (!existsSync(path)) return out;
  let current = null;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (m) { current = { key: m[1], declaredRoot: null }; out.push(current); continue; }
    const r = line.match(/^ {4}root:\s*(.+?)\s*$/);
    if (r && current) current.declaredRoot = r[1];
  }
  return out;
}

export function readAddedRepos(root = SUPPORT_ROOT) {
  try {
    const v = JSON.parse(readFileSync(addedPath(root), 'utf8'));
    return Array.isArray(v.repos) ? v.repos.filter((r) => r && KEY_RE.test(r.key) && typeof r.path === 'string') : [];
  } catch { return []; }
}

function writeAddedRepos(repos, root) {
  mkdirSync(dirname(addedPath(root)), { recursive: true });
  writeFileSync(addedPath(root), JSON.stringify({ repos }, null, 2) + '\n');
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isGit = (p) => existsSync(join(p, '.git'));

/** Directories directly under the root folder that could be this repo: its aliases, its declared folder name. */
function homeSuggestions(key, declaredRoot, home) {
  const names = new Set([key, canonical(key), ...(ALIASES[canonical(key)] || [])]);
  if (declaredRoot) names.add(basename(declaredRoot));
  const out = [];
  for (const n of names) {
    const p = join(home, n);
    if (isDir(p) && isGit(p)) out.push(p);
  }
  return [...new Set(out)];
}

/**
 * Every repo this person can install into, and whether it was found:
 * `status` found | missing (no checkout anywhere it looked) | moved (an explicit path is gone).
 * `source` names the file or rule the path came from; `override` is the path stored in the personal
 * env file for a registry repo, when there is one.
 */
export function repoLocations({ root = SUPPORT_ROOT, home = homedir(), env = process.env } = {}) {
  const personal = readEnvFile(personalEnvPath(root));
  const out = [];
  for (const { key, declaredRoot } of registryRepos(root)) {
    const hit = key === 'devtools' && !personal[envKeyFor(key)] && !env[envKeyFor(key)]
      // This checkout is dev-tools itself, whatever root repos.yaml declares.
      ? { path: root === SUPPORT_ROOT ? REPO_ROOT : root, source: 'this checkout' }
      : resolveRepoPath(key, { root, env });
    const base = { key, origin: 'registry', declaredRoot, override: personal[envKeyFor(key)] ?? null, envVar: envKeyFor(key) };
    // A path loaded into this process from the personal env file reads back as "env …"; name the file
    // instead, since that is where a person would go to change it.
    const source = hit && base.override && hit.source.startsWith('env ') && resolve(base.override) === hit.path
      ? '.ai-shared/personal/repo-roots.env' : hit?.source;
    if (hit) { out.push({ ...base, status: 'found', path: hit.path, source, git: isGit(hit.path), suggestions: [] }); continue; }
    const bad = brokenOverride(key, { root, env });
    const tried = candidates(key, { root, env }).map((c) => ({ path: c.path, source: c.source }));
    out.push({
      ...base,
      status: bad ? 'moved' : 'missing',
      path: bad?.path ?? null,
      source: bad?.source ?? null,
      git: false,
      tried,
      suggestions: homeSuggestions(key, declaredRoot, workspaceRoot({ root, env, home })),
    });
  }
  for (const r of readAddedRepos(root)) {
    const found = isDir(r.path);
    out.push({ key: r.key, origin: 'added', declaredRoot: null, override: null, envVar: null, status: found ? 'found' : 'moved', path: r.path, source: 'added in the hub', git: found && isGit(r.path), suggestions: [] });
  }
  return out;
}

/** The repos installs can target right now: every found repo, registry and added. */
export function installRepos(opts = {}) {
  return repoLocations(opts).filter((r) => r.status === 'found').map((r) => ({ key: r.key, root: r.path, origin: r.origin }));
}

function readEnvFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*(METASKILLS_REPO_ROOT_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Set or remove (value null) one METASKILLS_REPO_ROOT_* line, leaving every other line untouched. */
function writeEnvVar(path, name, value) {
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : ['# Personal settings for context-mcp and the ai:* tooling (gitignored).', ''];
  const re = new RegExp(`^\\s*${name}\\s*=`);
  const at = lines.findIndex((l) => re.test(l));
  if (value === null) { if (at !== -1) lines.splice(at, 1); }
  else if (at !== -1) lines[at] = `${name}=${value}`;
  else {
    // After the last existing repo root, so the block stays together; else at the end.
    let last = -1;
    lines.forEach((l, i) => { if (/^\s*METASKILLS_REPO_ROOT_/.test(l)) last = i; });
    if (last === -1) { while (lines.length && lines[lines.length - 1] === '') lines.pop(); lines.push(`${name}=${value}`, ''); }
    else lines.splice(last + 1, 0, `${name}=${value}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join('\n'));
}

/** An existing directory, as an absolute real path. `~` is expanded. */
export function checkRepoDir(raw, home = homedir()) {
  const s = String(raw ?? '').trim().replace(/^~(?=\/|$)/, home);
  if (!s) throw new RepoSettingsError('a path is required');
  if (!isAbsolute(s)) throw new RepoSettingsError(`use an absolute path (or ~/…): ${raw}`);
  if (!isDir(s)) throw new RepoSettingsError(`not a directory on this machine: ${s}`, 404);
  return realpathSync(s);
}

/**
 * Point a repo at `path`. A registry repo's location goes into the personal env file (and into this
 * process's environment, which repo-path reads first); an added repo's into repos.added.json.
 */
export function setRepoPath(key, path, { root = SUPPORT_ROOT, home = homedir(), env = process.env } = {}) {
  const abs = checkRepoDir(path, home);
  if (registryRepos(root).some((r) => r.key === key)) {
    writeEnvVar(personalEnvPath(root), envKeyFor(key), abs);
    env[envKeyFor(key)] = abs;
    return { key, path: abs, git: isGit(abs) };
  }
  const added = readAddedRepos(root);
  const i = added.findIndex((r) => r.key === key);
  if (i === -1) throw new RepoSettingsError(`no such repo: ${key}`, 404);
  added[i] = { ...added[i], path: abs };
  writeAddedRepos(added, root);
  return { key, path: abs, git: isGit(abs) };
}

/** Drop a registry repo's personal override, so it resolves from the shared defaults again. */
export function clearRepoPath(key, { root = SUPPORT_ROOT, env = process.env } = {}) {
  if (!registryRepos(root).some((r) => r.key === key)) throw new RepoSettingsError(`no such registry repo: ${key}`, 404);
  writeEnvVar(personalEnvPath(root), envKeyFor(key), null);
  // Every alias's variable too: an override loaded under any of them would otherwise still win.
  for (const alias of [key, canonical(key), ...(ALIASES[canonical(key)] || [])]) delete env[envKeyFor(alias)];
  return { key };
}

export function addRepo({ key, path }, { root = SUPPORT_ROOT, home = homedir() } = {}) {
  const k = String(key ?? '').trim();
  if (!KEY_RE.test(k)) throw new RepoSettingsError('name: lowercase letters, digits, dot, dash or underscore, starting with a letter or digit');
  const taken = new Set(registryRepos(root).flatMap((r) => [r.key, canonical(r.key), ...(ALIASES[canonical(r.key)] || [])]));
  const added = readAddedRepos(root);
  if (taken.has(k) || added.some((r) => r.key === k)) throw new RepoSettingsError(`a repo named ${k} already exists`, 409);
  const abs = checkRepoDir(path, home);
  added.push({ key: k, path: abs, addedAt: new Date().toISOString() });
  writeAddedRepos(added, root);
  return { key: k, path: abs, git: isGit(abs) };
}

export function removeRepo(key, { root = SUPPORT_ROOT } = {}) {
  const added = readAddedRepos(root);
  if (!added.some((r) => r.key === key)) throw new RepoSettingsError(`${key} is not a repo you added (registry repos are reset, not removed)`, 404);
  writeAddedRepos(added.filter((r) => r.key !== key), root);
  return { key };
}

/** METASKILLS_REPOS_DIR as a real path, or null when it is unset or not a folder here. */
function reposDir(env, home) {
  try { return env.METASKILLS_REPOS_DIR ? checkRepoDir(env.METASKILLS_REPOS_DIR, home) : null; } catch { return null; }
}

/**
 * The folders inside `path`, for picking a folder. Confined to the home folder (or the sandbox base
 * folder) and METASKILLS_REPOS_DIR, the projects folder a container mounts: a picker has no reason to
 * list the rest of the filesystem. `roots` names those folders as absolute paths, without repeats.
 * Hidden folders are skipped. With no path it starts at the home folder.
 */
export function browseDirs(path, { home = homedir(), root = SUPPORT_ROOT, env = process.env } = {}) {
  const realHome = realpathSync(home);
  const start = workspaceRoot({ root, env, home });
  const realRoot = realpathSync(start);
  const target = realpathSync(checkRepoDir(path || start, home));
  const projects = reposDir(env, home);
  const roots = [...new Set([realHome, realRoot, projects].filter(Boolean))];
  const allowed = (dir) => roots.some((base) => dir === base || dir.startsWith(base + sep));
  if (!allowed(target)) throw new RepoSettingsError(`browsing is limited to your home folder${projects ? ' and the projects folder' : ''}`, 403);
  const up = dirname(target);
  const entries = [];
  for (const e of readdirSync(target, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const p = join(target, e.name);
    entries.push({ name: e.name, path: p, git: isGit(p) });
  }
  entries.sort((a, b) => Number(b.git) - Number(a.git) || a.name.localeCompare(b.name));
  return { path: target, parent: up !== target && allowed(up) ? up : null, home: realHome, root: realRoot, roots, git: isGit(target), entries };
}
