#!/usr/bin/env node
// Installs skills from external GitHub repos into .ai-shared/skills/ and keeps them current.
//
// An external skill is an ordinary canonical skill directory (so validate, projection and
// distribution treat it like any other) plus one entry in .ai-shared/external-skills.json — a
// lockfile recording where it came from, which upstream commit it was taken at, and a fingerprint
// of the upstream files. "Is there a newer version" compares upstream blob SHAs from one git-tree
// listing, so an unrelated upstream commit (README, CI) never reads as an update.
//
// Nothing here runs unattended: install and update are explicit commands (or the Update button on
// the meta-skills skill page), and ai:sync only reports what is available.
//
//   node scripts/ai/external-skills.mjs install <github-url|owner/repo[/subpath][#ref]> [--name n] [--force]
//   node scripts/ai/external-skills.mjs list
//   node scripts/ai/external-skills.mjs check [name]
//   node scripts/ai/external-skills.mjs update [name | --all] [--force]
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdtempSync, renameSync, cpSync } from 'fs';
import { join, resolve, dirname, posix } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { validateSkillPackage, VALID_NAME_RE } from './validate.mjs';
import { hashSkillDir } from './generate-skills.mjs';
import { isExcludedFromPackage } from './skill-package.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
import { REPO_ROOT } from '../lib/roots.mjs';
export { REPO_ROOT };
export const SKILLS_DIR = join(REPO_ROOT, '.ai-shared/skills');
export const REGISTRY_PATH = join(REPO_ROOT, '.ai-shared/external-skills.json');

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 200;
// A skill that sits at a repo root cannot say which of the repo's files belong to the package, so
// only the conventional skill entries are taken. A skill in a subdirectory takes the whole directory.
const ROOT_SKILL_ENTRIES = [/^SKILL\.md$/, /^LICENSE[^/]*$/i, /^(references|assets)\//];

export class ExternalSkillError extends Error {
  constructor(message, code = 'external-skill') { super(message); this.code = code; }
}

// ── registry ────────────────────────────────────────────────────────────────

export function readRegistry(path = REGISTRY_PATH) {
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, 'utf8')).skills ?? {}; }
  catch (e) { throw new ExternalSkillError(`${path} is not valid JSON: ${e.message}`, 'bad-registry'); }
}

export function writeRegistry(skills, path = REGISTRY_PATH) {
  const sorted = Object.fromEntries(Object.keys(skills).sort().map(k => [k, skills[k]]));
  writeFileSync(path, JSON.stringify({ skills: sorted }, null, 2) + '\n');
}

export const isExternal = (name, registry = readRegistry()) => Object.hasOwn(registry, name);

// ── source parsing ──────────────────────────────────────────────────────────

/** `https://github.com/o/r[/tree/ref/sub]`, `github:o/r/sub#ref` or `o/r/sub#ref` → { repo, ref, path }. */
export function parseSource(input) {
  let s = String(input ?? '').trim();
  if (!s) throw new ExternalSkillError('a source is required', 'bad-source');
  let ref = null;
  let sub = '';
  const url = s.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:\/tree\/([^/#?]+)(?:\/([^#?]*))?)?\/?(?:[#?].*)?$/);
  if (url) {
    s = `${url[1]}/${url[2]}`;
    ref = url[3] ?? null;
    sub = url[4] ?? '';
  } else {
    s = s.replace(/^github:/, '');
    const hash = s.indexOf('#');
    if (hash >= 0) { ref = s.slice(hash + 1) || null; s = s.slice(0, hash); }
    const [owner, repo, ...rest] = s.split('/');
    if (!owner || !repo) throw new ExternalSkillError(`not a GitHub source: ${input}`, 'bad-source');
    s = `${owner}/${repo}`;
    sub = rest.join('/');
  }
  const path = posix.normalize(sub || '.').replace(/^\.$/, '').replace(/\/+$/, '');
  if (path.startsWith('..') || path.startsWith('/')) throw new ExternalSkillError(`path escapes the repo: ${input}`, 'bad-source');
  if (!/^[\w.-]+\/[\w.-]+$/.test(s)) throw new ExternalSkillError(`not a GitHub source: ${input}`, 'bad-source');
  return { type: 'github', repo: s, ref, path };
}

// ── GitHub access ───────────────────────────────────────────────────────────

function headers(accept) {
  const h = { Accept: accept, 'User-Agent': 'meta-skills-external-skills' };
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function getJson(url, fetchFn) {
  const res = await fetchFn(url, { headers: headers('application/vnd.github+json') });
  if (res.status === 404) throw new ExternalSkillError(`not found on GitHub: ${url}`, 'not-found');
  if (res.status === 403 || res.status === 429) {
    throw new ExternalSkillError('GitHub rate limit reached — set GH_TOKEN to raise it', 'rate-limit');
  }
  if (!res.ok) throw new ExternalSkillError(`GitHub returned HTTP ${res.status} for ${url}`, 'http');
  return res.json();
}

async function getRaw(repo, commit, path, fetchFn) {
  const res = await fetchFn(`https://raw.githubusercontent.com/${repo}/${commit}/${path}`, { headers: headers('*/*') });
  if (!res.ok) throw new ExternalSkillError(`could not download ${path} (HTTP ${res.status})`, 'http');
  return Buffer.from(await res.arrayBuffer());
}

/** The files of the package at a ref: resolved commit plus [{ path (package-relative), repoPath, sha }]. */
export async function resolveUpstream(source, { fetch: fetchFn = globalThis.fetch } = {}) {
  const ref = source.ref ?? 'HEAD';
  const commit = await getJson(`https://api.github.com/repos/${source.repo}/commits/${encodeURIComponent(ref)}`, fetchFn);
  const tree = await getJson(`https://api.github.com/repos/${source.repo}/git/trees/${commit.sha}?recursive=1`, fetchFn);
  if (tree.truncated) throw new ExternalSkillError(`${source.repo} is too large to list; point at a subdirectory`, 'too-large');
  const prefix = source.path ? `${source.path}/` : '';
  const files = [];
  for (const e of tree.tree) {
    if (e.type !== 'blob' || e.mode === '120000') continue; // no symlinks, no submodules
    if (!e.path.startsWith(prefix)) continue;
    const rel = e.path.slice(prefix.length);
    if (!source.path && !ROOT_SKILL_ENTRIES.some(re => re.test(rel))) continue;
    if (isExcludedFromPackage(rel)) continue;
    if (e.size > MAX_FILE_BYTES) throw new ExternalSkillError(`${e.path} exceeds ${MAX_FILE_BYTES} bytes`, 'too-large');
    files.push({ path: rel, repoPath: e.path, sha: e.sha });
  }
  if (!files.some(f => f.path === 'SKILL.md')) throw new ExternalSkillError(`no SKILL.md at ${source.repo}/${source.path || ''}`, 'no-skill');
  if (files.length > MAX_FILES) throw new ExternalSkillError(`package has ${files.length} files (limit ${MAX_FILES})`, 'too-large');
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { commit: commit.sha, committedAt: commit.commit?.committer?.date ?? null, files, fingerprint: fingerprintOf(files) };
}

export function fingerprintOf(files) {
  const h = createHash('sha256');
  for (const f of files) h.update(f.path).update('\0').update(f.sha).update('\n');
  return h.digest('hex');
}

// ── install / update ────────────────────────────────────────────────────────

function frontmatterName(buf) {
  const fm = buf.toString('utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const m = fm && fm[1].match(/^name:\s*["']?([^"'\n]+?)["']?\s*$/m);
  return m ? m[1] : null;
}

async function stage(upstream, source, fetchFn) {
  const dir = mkdtempSync(join(tmpdir(), 'external-skill-'));
  for (const f of upstream.files) {
    const dest = join(dir, f.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, await getRaw(source.repo, upstream.commit, f.repoPath, fetchFn));
  }
  return dir;
}

// Replaces the skill's distributed files with the staged ones. Source-only entries (tests/,
// eval-contract.md) are local eval artifacts, not upstream's, so an update leaves them alone.
function swapIn(staged, dest) {
  mkdirSync(dest, { recursive: true });
  for (const e of readdirSync(dest)) if (!isExcludedFromPackage(e)) rmSync(join(dest, e), { recursive: true, force: true });
  for (const e of readdirSync(staged)) renameOrCopy(join(staged, e), join(dest, e));
}
function renameOrCopy(from, to) {
  try { renameSync(from, to); } catch { // cross-device (tmpdir on another mount)
    cpSync(from, to, { recursive: true });
  }
}

function entryFor(source, upstream, name) {
  return {
    source: { type: 'github', repo: source.repo, ref: source.ref, path: source.path },
    commit: upstream.commit,
    fingerprint: upstream.fingerprint,
    contentHash: null, // filled after the copy, so local edits can be told apart from upstream's
    installedAt: new Date().toISOString(),
    name,
  };
}

export async function installSkill(input, { name: nameOverride, force = false, fetch: fetchFn = globalThis.fetch, registryPath = REGISTRY_PATH, skillsDir = SKILLS_DIR } = {}) {
  const source = parseSource(input);
  const upstream = await resolveUpstream(source, { fetch: fetchFn });
  const staged = await stage(upstream, source, fetchFn);
  try {
    const declared = frontmatterName(readFileSync(join(staged, 'SKILL.md')));
    const name = nameOverride ?? declared;
    if (!name || !VALID_NAME_RE.test(name)) throw new ExternalSkillError(`cannot derive a valid skill name (frontmatter: ${declared ?? 'none'}); pass --name`, 'bad-name');
    if (declared !== name) throw new ExternalSkillError(`SKILL.md declares name '${declared}'; the directory must match it`, 'bad-name');

    const registry = readRegistry(registryPath);
    const dest = join(skillsDir, name);
    if (existsSync(dest) && !isExternal(name, registry)) {
      throw new ExternalSkillError(`${name} already exists as a local skill; refusing to overwrite it`, 'collision');
    }
    if (isExternal(name, registry) && !force) throw new ExternalSkillError(`${name} is already installed; use update`, 'installed');

    // Same safety scan every canonical skill gets. An external skill is third-party instructions an
    // agent will follow, so this is the one gate that must not be skipped.
    const { errors } = await validateSkillPackage(staged, name, { external: true });
    if (errors.length) throw new ExternalSkillError(`rejected by skill validation:\n  ${errors.join('\n  ')}`, 'invalid');

    swapIn(staged, dest);
    const entry = entryFor(source, upstream, name);
    entry.contentHash = await hashSkillDir(dest);
    registry[name] = entry;
    writeRegistry(registry, registryPath);
    return { name, ...entry };
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

/** Installed vs upstream for one skill. Never throws on a network failure — reports it as `error`. */
export async function checkSkill(name, { fetch: fetchFn = globalThis.fetch, registryPath = REGISTRY_PATH, skillsDir = SKILLS_DIR } = {}) {
  const registry = readRegistry(registryPath);
  const entry = registry[name];
  if (!entry) throw new ExternalSkillError(`${name} is not an external skill`, 'not-external');
  const dir = join(skillsDir, name);
  const modified = existsSync(dir) ? (await hashSkillDir(dir)) !== entry.contentHash : true;
  const base = { name, source: entry.source, installed: { commit: entry.commit, at: entry.installedAt }, modified };
  try {
    const latest = await resolveUpstream(entry.source, { fetch: fetchFn });
    return { ...base, latest: { commit: latest.commit, at: latest.committedAt }, updateAvailable: latest.fingerprint !== entry.fingerprint, error: null };
  } catch (e) {
    return { ...base, latest: null, updateAvailable: false, error: e.message };
  }
}

export async function updateSkill(name, { force = false, fetch: fetchFn = globalThis.fetch, registryPath = REGISTRY_PATH, skillsDir = SKILLS_DIR } = {}) {
  const registry = readRegistry(registryPath);
  const entry = registry[name];
  if (!entry) throw new ExternalSkillError(`${name} is not an external skill`, 'not-external');
  const dest = join(skillsDir, name);
  if (existsSync(dest) && (await hashSkillDir(dest)) !== entry.contentHash && !force) {
    throw new ExternalSkillError(`${name} has local edits that an update would overwrite; re-run with force to discard them`, 'modified');
  }
  const upstream = await resolveUpstream(entry.source, { fetch: fetchFn });
  if (upstream.fingerprint === entry.fingerprint) return { name, updated: false, commit: entry.commit };

  const staged = await stage(upstream, entry.source, fetchFn);
  try {
    const { errors } = await validateSkillPackage(staged, name, { external: true });
    if (errors.length) throw new ExternalSkillError(`new version rejected by skill validation:\n  ${errors.join('\n  ')}`, 'invalid');
    swapIn(staged, dest);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  registry[name] = { ...entry, commit: upstream.commit, fingerprint: upstream.fingerprint, contentHash: await hashSkillDir(dest), updatedAt: new Date().toISOString() };
  writeRegistry(registry, registryPath);
  return { name, updated: true, from: entry.commit, commit: upstream.commit };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const short = (c) => (c ? c.slice(0, 7) : '—');

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (f) => rest.includes(f);
  const opt = (f) => (rest.includes(f) ? rest[rest.indexOf(f) + 1] : undefined);
  const positional = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--name');
  const registry = readRegistry();

  if (cmd === 'install') {
    const r = await installSkill(positional[0], { name: opt('--name'), force: flag('--force') });
    console.log(`✓ installed ${r.name} @ ${short(r.commit)} from ${r.source.repo}`);
    console.log('  Run `npm run ai:sync && npm run ai:setup` to distribute it.');
  } else if (cmd === 'list') {
    const names = Object.keys(registry);
    if (!names.length) console.log('(no external skills installed)');
    for (const n of names) console.log(`${n}  ${registry[n].source.repo}${registry[n].source.path ? '/' + registry[n].source.path : ''}  @ ${short(registry[n].commit)}`);
  } else if (cmd === 'check') {
    const names = positional.length ? positional : Object.keys(registry);
    let available = 0;
    for (const n of names) {
      const c = await checkSkill(n);
      if (c.error) console.log(`? ${n}: could not check (${c.error})`);
      else if (c.updateAvailable) { available++; console.log(`↑ ${n}: ${short(c.installed.commit)} → ${short(c.latest.commit)}${c.modified ? '  (local edits would be overwritten)' : ''}`); }
      else console.log(`✓ ${n}: up to date @ ${short(c.installed.commit)}`);
    }
    if (available) console.log(`\n${available} update(s) available: npm run ai:skills:external -- update <name>`);
  } else if (cmd === 'update') {
    const names = flag('--all') ? Object.keys(registry) : positional;
    if (!names.length) throw new ExternalSkillError('name a skill or pass --all', 'usage');
    for (const n of names) {
      const r = await updateSkill(n, { force: flag('--force') });
      console.log(r.updated ? `✓ ${n}: ${short(r.from)} → ${short(r.commit)}` : `✓ ${n}: already current`);
    }
    console.log('Run `npm run ai:sync && npm run ai:setup` to distribute.');
  } else {
    console.error('Usage: external-skills.mjs install <source> [--name n] [--force] | list | check [name] | update [name|--all] [--force]');
    process.exit(cmd ? 1 : 0);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof ExternalSkillError ? `✗ ${e.message}` : e);
    process.exit(1);
  });
}
