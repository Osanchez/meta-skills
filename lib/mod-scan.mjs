/**
 * mod-scan.mjs — read the canonical Claude Code mods (`.ai-shared/mods/<name>/`) for the hub.
 *
 * A mod is a plugin folder of function hooks: `.claude-plugin/plugin.json`, `hooks/hooks.json`
 * naming one hooks module, the module and the files it imports, an optional type contract, tests
 * and a README. What a mod HOOKS and REGISTERS is read by a static scan of its source, the same
 * literals `claude plugin validate` reads: `on('<event>'`, `$.command.register({ name: '<x>' })`,
 * `$.tool.register(...)`, `$.agent.register(...)`, `$.ui.open({ id: '<pane>' })`. A name built at
 * run time is invisible to it — the scan reports what is written, never a guess at what runs.
 *
 * Install state comes from `claude plugin list --json`. When the CLI is absent or fails the state is
 * `unknown`, with the reason, rather than "not installed": the hub often runs under systemd with a
 * PATH that cannot see the CLI, and a confident "not installed" there would be wrong.
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, relative, sep } from 'node:path';
import { REPO_ROOT } from './paths.mjs';
import { resolveWithin } from './safe-path.mjs';
import { resolveClaudeBinary } from './claude-code.mjs';
// Package reading, validation and the source scan are the sync pipeline's, so the hub and
// `npm run ai:sync` cannot disagree about what a mod is.
import {
  MODS_SRC, MARKETPLACE_NAME, MARKETPLACE_REPO, canonicalModNames, listModFiles, scanModuleSource, validateModPackage,
} from '../tooling/mods-lib.mjs';

export { MARKETPLACE_NAME, MARKETPLACE_REPO };
export const MODS_DIR = MODS_SRC;
const SOURCE_EXT = /\.(tsx?|jsx?|mjs|cjs|mts|cts)$/;
const TEST_FILE = /\.test\.(tsx?|jsx?|mjs|mts)$/;
const MAX_SOURCE_BYTES = 512 * 1024;

function readJson(abs) {
  try { return JSON.parse(readFileSync(abs, 'utf8')); } catch { return null; }
}

/** Literals a hooks source declares, plus how many `test(` cases a test file holds. Exported for tests. */
export function scanSource(text) {
  const { hooks, ...rest } = scanModuleSource(text);
  return { events: hooks, ...rest, tests: (text.match(/\btest\(\s*['"`]/g) || []).length };
}

function mergeScans(scans) {
  const out = { events: new Set(), commands: new Set(), tools: new Set(), agents: new Set(), panes: new Set() };
  for (const s of scans) for (const k of Object.keys(out)) s[k].forEach((v) => out[k].add(v));
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].sort()]));
}

/** The names of mods under `dir`: folders holding a `.claude-plugin/plugin.json`. */
export async function listModNames(dir = MODS_DIR) {
  return (await canonicalModNames(dir)).filter((n) => existsSync(join(dir, n, '.claude-plugin', 'plugin.json')));
}

/**
 * One mod, read from disk. `problems` are the sync pipeline's own validation errors; `warnings` its
 * advisories. `claude plugin validate` remains the authority on what the engine will load.
 */
export async function readMod(name, dir = MODS_DIR) {
  const root = resolveWithin(dir, name);
  if (!root || !existsSync(join(root, '.claude-plugin', 'plugin.json'))) return null;
  const m = readJson(join(root, '.claude-plugin', 'plugin.json')) || {};
  const hooksJson = readJson(join(root, 'hooks', 'hooks.json'));
  const modules = Array.isArray(hooksJson?.modules) ? hooksJson.modules : [];
  const prefix = `mod ${name}: `;
  const strip = (msg) => (msg.startsWith(prefix) ? msg.slice(prefix.length) : msg);
  const { errors, warnings } = await validateModPackage(root, name);

  // Engine-written `.claude-plugin/types/` and links are left out by the shared listing.
  const files = await listModFiles(root);
  const sources = files.filter((f) => SOURCE_EXT.test(f) && !TEST_FILE.test(f) && !f.endsWith('.d.ts'));
  const testFiles = files.filter((f) => TEST_FILE.test(f));
  const read = (rel) => {
    const abs = resolveWithin(root, rel);
    if (!abs) return '';
    try { return statSync(abs).size > MAX_SOURCE_BYTES ? '' : readFileSync(abs, 'utf8'); } catch { return ''; }
  };
  const scan = mergeScans(sources.map((f) => scanSource(read(f))));
  const testCases = testFiles.reduce((n, f) => n + scanSource(read(f)).tests, 0);
  const meta = readJson(join(root, 'mod.meta.json')) || {};

  return {
    name,
    version: m.version ?? null,
    description: m.description ?? null,
    hasTypes: Boolean(m.types) && files.includes(String(m.types).replace(/^\.\//, '')),
    modules,
    ...scan,
    testFiles: testFiles.length,
    testCases,
    companionSkill: typeof meta.companionSkill === 'string' ? meta.companionSkill : null,
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    declaredOwner: typeof meta.owner === 'string' ? meta.owner : null,
    readme: files.includes('README.md') ? read('README.md') : null,
    files,
    relDir: relative(REPO_ROOT, root).split(sep).join('/'),
    root,
    problems: errors.map(strip),
    warnings: warnings.map(strip),
  };
}

/** The install line a person types at a terminal prompt. */
export function installCommand(name) {
  return `/plugin install ${name} --marketplace ${MARKETPLACE_REPO}`;
}

/** Repo-root `.claude-plugin/marketplace.json`, when the sync pipeline has written it. */
export function readMarketplace(repoRoot = REPO_ROOT) {
  const abs = join(repoRoot, '.claude-plugin', 'marketplace.json');
  if (!existsSync(abs)) return { present: false, name: null, plugins: [] };
  const value = readJson(abs);
  return { present: Boolean(value), name: value?.name ?? null, plugins: Array.isArray(value?.plugins) ? value.plugins.map((p) => p?.name).filter(Boolean) : [] };
}

/** Normalise `claude plugin list --json` rows to { name, marketplace, version, scope, enabled }. */
export function parsePluginList(json) {
  const rows = Array.isArray(json) ? json : Array.isArray(json?.plugins) ? json.plugins : [];
  return rows.map((r) => {
    const id = String(r.id ?? r.name ?? '');
    const [name, marketplace] = id.includes('@') ? id.split('@') : [id, r.marketplace ?? null];
    return {
      name: r.name && !String(r.name).includes('@') ? r.name : name,
      marketplace: r.marketplace ?? marketplace ?? null,
      version: r.version ?? null,
      scope: r.scope ?? null,
      enabled: typeof r.enabled === 'boolean' ? r.enabled : null,
    };
  }).filter((r) => r.name);
}

let installCache = { at: 0, value: null };
const INSTALL_TTL_MS = 30_000;

/**
 * What the local CLI says is installed. Cached for 30 s: the list view asks on every load and the
 * CLI takes a second or two to start. `{ available: false, reason }` when it cannot be asked.
 */
export function installedPlugins({ binary = resolveClaudeBinary(), now = Date.now(), runner = execFile } = {}) {
  if (installCache.value && now - installCache.at < INSTALL_TTL_MS) return Promise.resolve(installCache.value);
  return new Promise((resolve) => {
    runner(binary, ['plugin', 'list', '--json'], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      let value;
      if (err) {
        value = { available: false, reason: err.code === 'ENOENT' ? `the claude CLI was not found (${binary})` : `claude plugin list failed: ${err.message.split('\n')[0]}`, plugins: [] };
      } else {
        try { value = { available: true, reason: null, plugins: parsePluginList(JSON.parse(stdout || '[]')) }; } catch {
          value = { available: false, reason: 'claude plugin list did not return JSON', plugins: [] };
        }
      }
      installCache = { at: now, value };
      resolve(value);
    });
  });
}

/** Test seam: forget the cached CLI answer. */
export function resetInstallCache() { installCache = { at: 0, value: null }; }

/** `installed` | `not-installed` | `unknown`, with what the CLI reported. */
export function installState(name, installed) {
  if (!installed?.available) return { state: 'unknown', reason: installed?.reason ?? 'not checked' };
  const hit = installed.plugins.find((p) => p.name === name && (!p.marketplace || p.marketplace === MARKETPLACE_NAME))
    ?? installed.plugins.find((p) => p.name === name);
  if (!hit) return { state: 'not-installed', reason: null };
  return { state: 'installed', reason: null, scope: hit.scope, enabled: hit.enabled, version: hit.version, marketplace: hit.marketplace };
}
