#!/usr/bin/env node
// Installs skills from external GitHub repos into the library and keeps them current.
//
// An external skill is an ordinary canonical skill directory (so validate, projection and
// distribution treat it like any other) plus one entry in .ai-shared/external-skills.json (a domain library's is in
// its private support folder) — a
// lockfile recording where it came from, which upstream commit it was taken at, and a fingerprint
// of the upstream files. "Is there a newer version" compares upstream blob SHAs from one git-tree
// listing, so an unrelated upstream commit (README, CI) never reads as an update.
//
// The credit travels inside the skill: when its author wrote no `metadata.credits`, one naming the
// GitHub owner, repo and licence is added, and the upstream LICENSE file is kept beside SKILL.md.
//
// Nothing here runs unattended: install and update are explicit commands (or the Update button on
// the meta-skills skill page), and ai:sync only reports what is available.
//
//   node scripts/ai/external-skills.mjs install <github-url|owner/repo[/subpath][#ref]> [--name n] [--domain d] [--force]
//   (--domain is needed for a library that keeps skills in <domain>/skills/)
//   node scripts/ai/external-skills.mjs list
//   node scripts/ai/external-skills.mjs check [name]
//   node scripts/ai/external-skills.mjs update [name | --all] [--force]
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdtempSync, renameSync, cpSync } from 'fs';
import { join, resolve, dirname, posix } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { extractFrontmatter } from './judge-skills.mjs';
import { parseCredits } from './skill-requires.mjs';
import { validateSkillPackage, VALID_NAME_RE } from './validate.mjs';
import { hashSkillDir } from './generate-skills.mjs';
import { isExcludedFromPackage } from './skill-package.mjs';

import {
  REPO_ROOT, LIBRARY_ROOT, LIBRARY_LAYOUT, AI_SHARED_DIR, LIVE_SKILLS_DIR, DOMAIN_RE, domainSkills,
} from '../lib/roots.mjs';
import { skillDir, skillRelDir, builtinSkillDir, assertNoClash, SkillClashError } from '../lib/skill-locator.mjs';
import { ensureSupport } from '../lib/library-support.mjs';
export { REPO_ROOT };
export const SKILLS_DIR = LIVE_SKILLS_DIR;
export const REGISTRY_PATH = join(AI_SHARED_DIR, 'external-skills.json');

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 200;
// A skill that sits at a repo root cannot say which of the repo's files belong to the package, so
// only the conventional skill entries are taken. A skill in a subdirectory takes the whole directory.
const ROOT_SKILL_ENTRIES = [/^SKILL\.md$/, /^LICENSE[^/]*$/i, /^(references|assets)\//];

const LICENCE_FILE_RE = /^(?:licen[cs]e|copying)(?:[.-][\w.-]*)?$/i;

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

/**
 * The licence files that cover the package but are outside it: the ones in the nearest folder above.
 * Empty when the package has its own.
 */
function licencesAbove(tree, source, files) {
  if (files.some(f => LICENCE_FILE_RE.test(f.path))) return [];
  const parts = source.path ? source.path.split('/') : [];
  for (let n = parts.length; n >= 0; n--) {
    const prefix = parts.slice(0, n).map(p => `${p}/`).join('');
    const found = tree.filter(e => e.type === 'blob' && e.mode !== '120000' && e.path.startsWith(prefix) && LICENCE_FILE_RE.test(e.path.slice(prefix.length)));
    if (!found.length) continue;
    for (const e of found) if (e.size > MAX_FILE_BYTES) throw new ExternalSkillError(`${e.path} exceeds ${MAX_FILE_BYTES} bytes`, 'too-large');
    return found.map(e => ({ path: e.path.slice(prefix.length), repoPath: e.path }));
  }
  return [];
}

/**
 * The files of the package at a ref: resolved commit plus [{ path (package-relative), repoPath, sha }].
 * `licences` are extra files to copy; they are not part of the fingerprint.
 */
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
  return { commit: commit.sha, committedAt: commit.commit?.committer?.date ?? null, files, licences: licencesAbove(tree.tree, source, files), fingerprint: fingerprintOf(files) };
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
  for (const f of [...upstream.files, ...upstream.licences]) {
    const dest = join(dir, f.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, await getRaw(source.repo, upstream.commit, f.repoPath, fetchFn));
  }
  return dir;
}

const LICENCE_TEXTS = [
  [/SPDX-License-Identifier:\s*([\w.+-]+)/i, null],
  [/^\s*GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/i, 'AGPL-3.0'],
  [/^\s*GNU LESSER GENERAL PUBLIC LICENSE\s+Version 3/i, 'LGPL-3.0'],
  [/^\s*GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1/i, 'LGPL-2.1'],
  [/^\s*GNU GENERAL PUBLIC LICENSE\s+Version 3/i, 'GPL-3.0'],
  [/^\s*GNU GENERAL PUBLIC LICENSE\s+Version 2/i, 'GPL-2.0'],
  [/^\s*Mozilla Public License,? Version 2\.0/i, 'MPL-2.0'],
  [/^\s*Apache License\s+Version 2\.0/i, 'Apache-2.0'],
  [/^\s*Boost Software License/i, 'BSL-1.0'],
  [/^\s*MIT No Attribution/i, 'MIT-0'],
  [/This is free and unencumbered software released into the public domain/i, 'Unlicense'],
  [/^\s*(?:Creative Commons Legal Code\s+)?CC0 1\.0 Universal/i, 'CC0-1.0'],
  [/^\s*(?:The )?MIT License|Permission is hereby granted, free of charge[\s\S]*this permission notice shall be included/i, 'MIT'],
  [/Redistribution and use in source and binary forms[\s\S]*Neither the name/i, 'BSD-3-Clause'],
  [/Redistribution and use in source and binary forms/i, 'BSD-2-Clause'],
  [/Permission to use, copy, modify, and\/or distribute this software for any purpose[\s\S]*above copyright notice/i, 'ISC'],
];

/** The licence of a staged package, or null when upstream states none. A text we can not name is not guessed. */
function detectLicence(dir) {
  const files = readdirSync(dir).filter(f => LICENCE_FILE_RE.test(f)).sort();
  const names = files.map((f) => {
    const text = readFileSync(join(dir, f), 'utf8');
    for (const [re, id] of LICENCE_TEXTS) { const m = text.match(re); if (m) return id ?? m[1]; }
    return null;
  }).filter(Boolean);
  if (names.length) return [...new Set(names)].join(', ');
  const stated = extractFrontmatter(readFileSync(join(dir, 'SKILL.md'), 'utf8')).license;
  const clean = typeof stated === 'string' ? stated.replace(/[()";\\\s]+/g, ' ').trim().slice(0, 80).trim() : '';
  return clean || (files.length ? 'see the licence file' : null);
}

/** One `credits` item for where a skill came from. The separators of the credits grammar are escaped in the URL. */
function creditFor(source, licence) {
  const [owner, repo] = source.repo.split('/');
  const segment = (s) => encodeURIComponent(s).replace(/[()']/g, c => `%${c.charCodeAt(0).toString(16)}`);
  const sub = source.path ? `/tree/${segment(source.ref ?? 'HEAD')}/${source.path.split('/').map(segment).join('/')}` : '';
  return `${owner}, ${repo} (${licence ?? 'no licence stated'}), https://github.com/${owner}/${repo}${sub}`;
}

/**
 * SKILL.md with `metadata.credits` added, or null when its frontmatter can not take it safely.
 * `metadata` children that are not indented two spaces are re-indented, because a block's keys must
 * line up and the credit is only read at two.
 */
export function withCredit(content, credit) {
  const m = content.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!m) return null;
  const eol = m[1].endsWith('\r\n') ? '\r\n' : '\n';
  const line = `  credits: "${credit}"`;
  const lines = m[2].split(/\r?\n/);
  const at = lines.findIndex(l => /^metadata\s*:/.test(l));
  if (at < 0) lines.push('metadata:', line);
  else {
    if (!/^metadata:\s*(?:#.*)?$/.test(lines[at])) return null; // an inline map
    let end = at + 1;
    while (end < lines.length && (lines[end].trim() === '' || /^\s/.test(lines[end]))) end++;
    const block = lines.slice(at + 1, end);
    const first = block.find(l => l.trim() !== '' && !l.trim().startsWith('#'));
    const shift = first ? 2 - first.match(/^ */)[0].length : 0;
    const moved = block.map(l => (shift > 0 && l.trim() ? ' '.repeat(shift) + l : l.replace(new RegExp(`^ {0,${Math.max(0, -shift)}}`), '')));
    lines.splice(at + 1, block.length, line, ...moved);
  }
  const out = m[1] + lines.join(eol) + m[3] + content.slice(m[0].length);
  const { credits, errors } = parseCredits(out);
  return credits.length === 1 && !errors.length ? out : null;
}

/** Credit the staged package's source inside it. Returns the warnings a person should see. */
function creditStaged(staged, source) {
  const warnings = [];
  const licence = detectLicence(staged);
  if (!licence) warnings.push(`${source.repo} states no licence, so by default nobody else may copy or share this skill. Ask its author before you publish it`);
  const path = join(staged, 'SKILL.md');
  const content = readFileSync(path, 'utf8');
  if (parseCredits(content).declared) return warnings;
  const credit = creditFor(source, licence);
  const credited = withCredit(content, credit);
  if (credited) writeFileSync(path, credited);
  else warnings.push(`could not add the credit to the frontmatter; add this under metadata: credits: "${credit}"`);
  return warnings;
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

const isDomainLibrary = (skillsDir) => LIBRARY_LAYOUT === 'domain' && skillsDir === SKILLS_DIR;

function refuseClash(name, skillsDir) {
  if (skillsDir !== SKILLS_DIR) return;
  try { assertNoClash(name); } catch (err) {
    if (err instanceof SkillClashError) throw new ExternalSkillError(err.message, 'clash');
    throw err;
  }
}

/** Where an installed skill is, or null. */
const installedDir = (name, skillsDir) => (isDomainLibrary(skillsDir) ? skillDir(name, skillsDir) : join(skillsDir, name));

/** The folder to install into. A domain library needs to be told which domain a new skill belongs to. */
function installDir(name, skillsDir, domain) {
  if (!isDomainLibrary(skillsDir)) {
    if (domain) throw new ExternalSkillError('--domain is only for a library that keeps skills in <domain>/skills/', 'domain');
    return join(skillsDir, name);
  }
  refuseClash(name, skillsDir);
  const existing = skillDir(name, skillsDir);
  if (existing) {
    if (domain && existing !== join(LIBRARY_ROOT, domain, 'skills', name)) throw new ExternalSkillError(`${name} already exists in ${skillRelDir(name)}; it can not be installed into another domain`, 'domain');
    return existing;
  }
  if (builtinSkillDir(name)) throw new ExternalSkillError(`${name} is the name of a skill the hub ships; refusing to shadow it`, 'collision');
  if (!domain || !DOMAIN_RE.test(domain) || domain === 'node_modules') {
    const known = [...new Set(domainSkills(LIBRARY_ROOT).map(s => s.domain))].join(', ');
    throw new ExternalSkillError(`${domain ? `'${domain}' is not a domain folder name` : 'say which domain the skill belongs to'}: pass --domain <name> (this library has: ${known})`, 'domain');
  }
  // The locator ignores symlinked folders, and writing through one would leave the library.
  for (const p of [join(LIBRARY_ROOT, domain), join(LIBRARY_ROOT, domain, 'skills')]) {
    if (existsSync(p) && !lstatSync(p).isDirectory()) throw new ExternalSkillError(`${p} is not a plain folder`, 'domain');
  }
  return join(LIBRARY_ROOT, domain, 'skills', name);
}

export async function installSkill(input, { name: nameOverride, domain, force = false, fetch: fetchFn = globalThis.fetch, registryPath = REGISTRY_PATH, skillsDir = SKILLS_DIR } = {}) {
  const source = parseSource(input);
  const upstream = await resolveUpstream(source, { fetch: fetchFn });
  const staged = await stage(upstream, source, fetchFn);
  try {
    const declared = frontmatterName(readFileSync(join(staged, 'SKILL.md')));
    const name = nameOverride ?? declared;
    if (!name || !VALID_NAME_RE.test(name)) throw new ExternalSkillError(`cannot derive a valid skill name (frontmatter: ${declared ?? 'none'}); pass --name`, 'bad-name');
    if (declared !== name) throw new ExternalSkillError(`SKILL.md declares name '${declared}'; the directory must match it`, 'bad-name');

    const registry = readRegistry(registryPath);
    const dest = installDir(name, skillsDir, domain);
    if (existsSync(dest) && !isExternal(name, registry)) {
      throw new ExternalSkillError(`${name} already exists as a local skill; refusing to overwrite it`, 'collision');
    }
    if (isExternal(name, registry) && !force) throw new ExternalSkillError(`${name} is already installed; use update`, 'installed');

    // Same safety scan every canonical skill gets. An external skill is third-party instructions an
    // agent will follow, so this is the one gate that must not be skipped.
    const credit = creditStaged(staged, source);
    const { errors, warnings } = await validateSkillPackage(staged, name, { external: true });
    if (errors.length) throw new ExternalSkillError(`rejected by skill validation:\n  ${errors.join('\n  ')}`, 'invalid');

    swapIn(staged, dest);
    const entry = entryFor(source, upstream, name);
    entry.contentHash = await hashSkillDir(dest);
    registry[name] = entry;
    writeRegistry(registry, registryPath);
    return { name, ...entry, warnings: [...credit, ...warnings] };
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

/** Installed vs upstream for one skill. Never throws on a network failure — reports it as `error`. */
export async function checkSkill(name, { fetch: fetchFn = globalThis.fetch, registryPath = REGISTRY_PATH, skillsDir = SKILLS_DIR } = {}) {
  const registry = readRegistry(registryPath);
  const entry = registry[name];
  if (!entry) throw new ExternalSkillError(`${name} is not an external skill`, 'not-external');
  const dir = installedDir(name, skillsDir);
  const modified = dir && existsSync(dir) ? (await hashSkillDir(dir)) !== entry.contentHash : true;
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
  refuseClash(name, skillsDir);
  const dest = installedDir(name, skillsDir);
  if (!dest) throw new ExternalSkillError(`${name} is no longer in the library; install it again with --force and --domain`, 'missing');
  if (existsSync(dest) && (await hashSkillDir(dest)) !== entry.contentHash && !force) {
    throw new ExternalSkillError(`${name} has local edits that an update would overwrite; re-run with force to discard them`, 'modified');
  }
  const upstream = await resolveUpstream(entry.source, { fetch: fetchFn });
  // A skill installed before credits were written gets its credit here, though upstream did not change.
  const skillMd = join(dest, 'SKILL.md');
  const credited = !existsSync(skillMd) || parseCredits(readFileSync(skillMd, 'utf8')).declared;
  if (upstream.fingerprint === entry.fingerprint && credited) return { name, updated: false, commit: entry.commit, warnings: [] };

  const staged = await stage(upstream, entry.source, fetchFn);
  let warnings;
  try {
    const credit = creditStaged(staged, entry.source);
    const { errors, warnings: found } = await validateSkillPackage(staged, name, { external: true });
    if (errors.length) throw new ExternalSkillError(`new version rejected by skill validation:\n  ${errors.join('\n  ')}`, 'invalid');
    warnings = [...credit, ...found];
    swapIn(staged, dest);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  const contentHash = await hashSkillDir(dest);
  registry[name] = { ...entry, commit: upstream.commit, fingerprint: upstream.fingerprint, contentHash, updatedAt: new Date().toISOString() };
  writeRegistry(registry, registryPath);
  const updated = upstream.fingerprint !== entry.fingerprint || contentHash !== entry.contentHash;
  return { name, updated, from: entry.commit, commit: upstream.commit, warnings };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const short = (c) => (c ? c.slice(0, 7) : '—');

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (f) => rest.includes(f);
  const opt = (f) => (rest.includes(f) ? rest[rest.indexOf(f) + 1] : undefined);
  const positional = rest.filter((a, i) => !a.startsWith('--') && !['--name', '--domain'].includes(rest[i - 1]));
  const warn = (r) => { for (const w of r.warnings) console.warn(`  ⚠ ${w}`); };
  ensureSupport();
  const registry = readRegistry();

  if (cmd === 'install') {
    const r = await installSkill(positional[0], { name: opt('--name'), domain: opt('--domain'), force: flag('--force') });
    console.log(`✓ installed ${r.name} @ ${short(r.commit)} from ${r.source.repo}`);
    warn(r);
    console.log(LIBRARY_LAYOUT === 'domain'
      ? `  Add ${skillRelDir(r.name)} to the library's README and commit both.`
      : '  Run `npm run ai:sync && npm run ai:setup` to distribute it.');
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
      warn(r);
    }
    if (LIBRARY_LAYOUT !== 'domain') console.log('Run `npm run ai:sync && npm run ai:setup` to distribute.');
  } else {
    console.error('Usage: external-skills.mjs install <source> [--name n] [--domain d] [--force] | list | check [name] | update [name|--all] [--force]');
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
