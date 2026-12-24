#!/usr/bin/env node
/**
 * repo-path.mjs — the one place that answers "where is <repo> checked out on THIS machine?".
 *
 * Every tool that needs a repo's location asks here, so they all get the same answer. Candidates,
 * best first:
 *
 *   1. METASKILLS_REPO_ROOT_<NAME> in the environment
 *   2. the same variable in `.ai-shared/personal/repo-roots.env`
 *   3. `repos.local.conf`   (gitignored; this machine's paths)
 *   4. repos added on the Settings page (`.ai-shared/personal/repos.added.json`, read directly here
 *      because repo-settings.mjs imports this file)
 *   5. `repos.conf`         (checked in; default paths)
 *   6. `root:` in `.ai-shared/context/repos.yaml`
 *   7. the convention `<home folder>/<name>`
 *
 *   node scripts/repo-path.mjs web-app          -> /home/you/web-app   (exit 1 if not found)
 *   node scripts/repo-path.mjs --all             -> every repo, resolved
 *   node scripts/repo-path.mjs --explain web-app-> every candidate and why it won or lost
 *
 * Two kinds of source, treated differently on purpose — this mirrors repo_cascade.py exactly, so
 * the daemon and the CLI cannot answer differently:
 *
 *   EXPLICIT  METASKILLS_REPO_ROOT_*, the personal env file, repos.local.conf — someone stated where
 *             this repo is. If it is not there, STOP and say so. Quietly using a different path
 *             would hide their typo, and they would debug the symptom instead of the line they wrote.
 *   DEFAULT   repos.conf, repos.yaml, the folder convention — a conventional layout, not a claim
 *             about this machine. A missing default falls through, so it cannot shadow a checkout
 *             that really is there under a different layout.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceRoot } from './workspace-root.mjs';

import { REPO_ROOT, SUPPORT_ROOT } from '../lib/roots.mjs';

/** Aliases differ per registry (`golang` vs `go-services`, `WEB_APP` vs `web-app`). */
// Alternate names a repo may be checked out under, e.g. { 'my-app': ['my-app', 'myapp'] }.
// Empty by default: a repo resolves by its own name, and anything else is set in Settings.
export const ALIASES = {};

/** Canonical name for any alias. Unknown names pass through so a new repo still resolves by path. */
export function canonical(name) {
  const n = String(name || '').trim().toLowerCase();
  for (const [canon, list] of Object.entries(ALIASES)) {
    if (list.includes(n) || canon.toLowerCase() === n) return canon;
  }
  return n;
}

const envKey = (name) => `METASKILLS_REPO_ROOT_${name.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;

function expand(p) {
  if (!p) return null;
  const t = p.trim().replace(/^~(?=\/|$)/, homedir());
  return isAbsolute(t) ? t : resolve(REPO_ROOT, t);
}

/** Parse `key=value` lines, ignoring blanks and `#` comments. Shared by both .conf and .env files. */
function parseKeyValue(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/\s+#.*$/, '');
  }
  return out;
}

/** `{ key: path }` for repos added on the Settings page (same shape repo-settings.mjs writes). */
function readAddedMap(root) {
  try {
    const v = JSON.parse(readFileSync(join(root, '.ai-shared/personal/repos.added.json'), 'utf8'));
    const out = {};
    for (const r of Array.isArray(v.repos) ? v.repos : []) {
      if (r && typeof r.key === 'string' && typeof r.path === 'string') out[r.key.toLowerCase()] = r.path;
    }
    return out;
  } catch { return {}; }
}

/** The `root:` values out of repos.yaml, without taking a YAML dependency. */
function parseReposYaml(path) {
  const out = {};
  if (!existsSync(path)) return out;
  let current = null;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const repo = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (repo) { current = repo[1]; continue; }
    const root = line.match(/^ {4}root:\s*(.+?)\s*$/);
    if (root && current) out[current] = root[1];
  }
  return out;
}

/**
 * Every candidate path for a repo, best first, each labelled with where it came from.
 * `.ai-shared/personal/repo-roots.env` is read from disk as well as from the environment:
 * it is the file CLAUDE.md calls canonical and the daemon loads, but an agent's own shell never
 * has those variables exported, which is precisely how the two drifted apart.
 */
export function candidates(name, { root = SUPPORT_ROOT, env = process.env } = {}) {
  const canon = canonical(name);
  const personalEnv = parseKeyValue(join(root, '.ai-shared/personal/repo-roots.env'));
  const localConf = parseKeyValue(join(root, 'repos.local.conf'));
  const added = readAddedMap(root);
  const conf = parseKeyValue(join(root, 'repos.conf'));
  const yaml = parseReposYaml(join(root, '.ai-shared/context/repos.yaml'));

  const fromMap = (map, source) => {
    for (const alias of [canon, ...(ALIASES[canon] || [])]) {
      if (map[alias]) return { path: expand(map[alias]), source, alias };
    }
    return null;
  };

  const explicit = (c) => (c ? { ...c, explicit: true } : null);
  // An env override may be keyed by any alias: the MCP and repos.yaml name a repo `worker-python`, so
  // its variable is METASKILLS_REPO_ROOT_WORKER_PYTHON, while the canonical name here is `worker-python`.
  const fromEnv = (map, source) => {
    for (const alias of [canon, ...(ALIASES[canon] || [])]) {
      const k = envKey(alias);
      if (map[k]) return { path: expand(map[k]), source: source ?? `env ${k}`, alias, explicit: true };
    }
    return null;
  };
  return [
    fromEnv(env),
    fromEnv(personalEnv, '.ai-shared/personal/repo-roots.env'),
    explicit(fromMap(localConf, 'repos.local.conf')),
    fromMap(added, '.ai-shared/personal/repos.added.json'),
    fromMap(conf, 'repos.conf'),
    fromMap(yaml, '.ai-shared/context/repos.yaml'),
    { path: join(workspaceRoot({ root, env }), canon), source: 'convention <home folder>/<name>', alias: canon },
  ].filter(Boolean);
}

/**
 * First usable candidate, or null. `skipped` lists defaults that were tried and missed.
 * A missing EXPLICIT override stops the search and returns `{ broken }` so the caller can name the
 * file to fix, instead of reporting "not cloned" about a path nobody configured.
 */
/** Reserved repo key: the skill library itself, wherever it is configured. */
export const LIBRARY_REPO_KEY = 'library';

export function resolveRepoPath(name, opts = {}) {
  if (String(name || '').trim().toLowerCase() === LIBRARY_REPO_KEY && !opts.root) {
    return { path: REPO_ROOT, source: 'the skill library', explicit: true, canonical: LIBRARY_REPO_KEY, skipped: [], broken: null };
  }
  const skipped = [];
  for (const c of candidates(name, opts)) {
    if (c.path && existsSync(c.path)) return { ...c, canonical: canonical(name), skipped, broken: null };
    if (c.explicit) return null;
    skipped.push(c);
  }
  return null;
}

/** The explicit override that pointed nowhere, if that is why resolution failed. */
export function brokenOverride(name, opts = {}) {
  for (const c of candidates(name, opts)) {
    if (c.path && existsSync(c.path)) return null;
    if (c.explicit) return c;
  }
  return null;
}

/** The repo NAMES configured in repos.yaml — the set the user means by "the configured repos". */
export function configuredRepoNames(opts = {}) {
  const root = opts.root ?? SUPPORT_ROOT;
  return Object.keys(parseReposYaml(join(root, '.ai-shared/context/repos.yaml')));
}

/**
 * Resolve EVERY configured repo to an on-disk location, and — the point of this function — say which
 * ones could NOT be found and why. A consumer that hands these paths to a tool (skill authoring
 * reading source) must be able to tell "this repo moved" from "this repo isn't cloned", because the
 * first is a broken EXPLICIT override that names a file to fix and the second is just absence.
 *
 *   available: [{ name, path, source }]         resolved and exists
 *   missing:   [{ name, reason: 'moved',        someone stated a path (env / personal env /
 *                 configuredPath, source }]      repos.local.conf) and it is not there — surface it
 *              [{ name, reason: 'not-checked-out' }]  only defaults, none present — ordinary absence
 */
export function resolveConfiguredRepos(opts = {}) {
  const names = opts.names ?? configuredRepoNames(opts);
  const available = [];
  const missing = [];
  for (const name of names) {
    const hit = resolveRepoPath(name, opts);
    if (hit) { available.push({ name: hit.canonical, path: hit.path, source: hit.source }); continue; }
    const bad = brokenOverride(name, opts);
    if (bad) missing.push({ name: canonical(name), reason: 'moved', configuredPath: bad.path, source: bad.source });
    else missing.push({ name: canonical(name), reason: 'not-checked-out' });
  }
  return { available, missing };
}

function main() {
  const args = process.argv.slice(2);
  const explain = args.includes('--explain');
  const all = args.includes('--all');
  const names = args.filter((a) => !a.startsWith('--'));

  if (all) {
    for (const canon of Object.keys(ALIASES)) {
      const hit = resolveRepoPath(canon);
      console.log(`${canon.padEnd(20)} ${hit ? hit.path : '(not checked out)'}${hit && explain ? `   [${hit.source}]` : ''}`);
    }
    return;
  }
  if (names.length !== 1) {
    console.error('usage: repo-path.mjs <repo> [--explain]   |   repo-path.mjs --all [--explain]');
    process.exit(2);
  }

  const hit = resolveRepoPath(names[0]);
  if (explain) {
    // Exactly one candidate is USED. Marking every candidate that happens to agree with the winner
    // would hide which source actually decided, which is the only thing --explain is for.
    let used = false;
    for (const c of candidates(names[0])) {
      const ok = c.path && existsSync(c.path);
      const mark = ok && !used ? 'USED   ' : ok ? 'ok     ' : 'missing';
      if (ok) used = true;
      console.error(`  ${mark} ${c.path}   [${c.source}]`);
    }
  }
  if (!hit) {
    // Never print a path that is not there: a nonexistent path passed to a tool fails deep inside
    // some later call, where it reads as "the repo has no such file" rather than "wrong path".
    const bad = brokenOverride(names[0]);
    if (bad) {
      console.error(`${names[0]}: configured path does not exist — ${bad.path}\n`
        + `  fix or remove the entry in ${bad.source}. Not falling back: you told us where this is, `
        + 'and silently using somewhere else would hide the typo.');
    } else {
      console.error(`repo not checked out anywhere known: ${names[0]}\n`
        + '  add it to repos.local.conf (gitignored, overrides the repos.conf defaults)');
    }
    process.exit(1);
  }
  console.log(hit.path);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
