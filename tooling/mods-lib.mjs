// mods-lib.mjs — pure helpers for Claude Code mods (plugins of function hooks) authored under
// .ai-shared/mods/<name>/. Validation, a static scan of the hooks module, the inventory entry and
// the marketplace file all live here so validate.mjs, generate-mods.mjs, check-generated.mjs and
// the meta-skills UI read a mod the same way.
//
// A mod folder is a complete plugin: .claude-plugin/plugin.json, hooks/hooks.json naming one
// module, the module itself, and optionally types/, tests/, README.md and mod.meta.json.
import { readdir, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join, relative, resolve, sep, posix } from 'path';
import { fileURLToPath } from 'url';

import { REPO_ROOT, SUPPORT_ROOT } from '../lib/roots.mjs';
export { REPO_ROOT };
export const MODS_SRC = join(SUPPORT_ROOT, '.ai-shared/mods');
export const MARKETPLACE_PATH = join(REPO_ROOT, '.claude-plugin/marketplace.json');
export const MOD_INVENTORY_PATH = join(SUPPORT_ROOT, '.ai-shared/generated/mod-inventory.json');
// The plugin marketplace the library publishes its mods through. Set these for your own GitHub
// repo; the defaults are neutral placeholders.
export const MARKETPLACE_NAME = process.env.METASKILLS_MARKETPLACE_NAME || 'skill-library-mods';
export const MARKETPLACE_OWNER = process.env.METASKILLS_MARKETPLACE_OWNER || '';
export const MARKETPLACE_REPO = process.env.METASKILLS_MARKETPLACE_REPO || '<owner>/<library-repo>';
export const MARKETPLACE_DESCRIPTION = process.env.METASKILLS_MARKETPLACE_DESCRIPTION || 'Claude Code mods';

export const MOD_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const MODULE_EXTS = new Set(['.ts', '.tsx', '.jsx', '.js', '.mjs', '.cjs', '.mts', '.cts']);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

// The engine lays its own declarations into .claude-plugin/types/ each time it loads a mod from a
// folder; they describe the running build, not the mod, so they are neither inventoried nor
// shipped as source.
const ENGINE_TYPES_DIR = posix.join('.claude-plugin', 'types');
const SKIP_DIRS = new Set(['node_modules', '.git']);

const toPosix = (p) => p.split(sep).join('/');
const extOf = (f) => (f.includes('.') ? f.slice(f.lastIndexOf('.')) : '');

async function readJson(path) {
  try { return { value: JSON.parse(await readFile(path, 'utf8')) }; }
  catch (e) { return { error: e.code === 'ENOENT' ? 'missing' : `not valid JSON (${e.message})` }; }
}

export async function canonicalModNames(srcDir = MODS_SRC) {
  if (!existsSync(srcDir)) return [];
  return (await readdir(srcDir, { withFileTypes: true }))
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort();
}

// Every file of the mod, mod-relative POSIX paths, sorted; engine-laid types excluded.
export async function listModFiles(dir, base = dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    const rel = toPosix(relative(base, abs));
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || rel === ENGINE_TYPES_DIR) continue;
      out.push(...(await listModFiles(abs, base)));
    } else if (e.isFile()) {
      out.push(rel);
    }
  }
  return out.sort();
}

/**
 * Static scan of a hooks module's source: the events it hooks, the slash commands, tools and agent
 * types it registers, and the panes it opens. A scan, not an evaluation — it reads literal names
 * only, which is what `on('x', …)`, `$.command.register({ name: 'x' })`, `$.tool.register(…)`,
 * `$.agent.register(…)` and `$.ui.open({ id: 'x' })` take in practice; a name built at run time is
 * invisible to it.
 */
export function scanModuleSource(text) {
  const uniq = (xs) => [...new Set(xs)].sort();
  const hooks = [...text.matchAll(/\bon\(\s*(['"`])([a-zA-Z*][\w.*-]*)\1/g)].map(m => m[2]);
  const field = (call, key) => [...text.matchAll(new RegExp(`\\$\\.${call}\\(\\s*\\{([\\s\\S]{0,400}?)\\}`, 'g'))]
    .map(m => m[1].match(new RegExp(`\\b${key}\\s*:\\s*(['"\`])([^'"\`]+)\\1`)))
    .filter(Boolean)
    .map(m => m[2]);
  return {
    hooks: uniq(hooks),
    commands: uniq(field('command\\.register', 'name')),
    tools: uniq(field('tool\\.register', 'name')),
    agents: uniq(field('agent\\.register', 'name')),
    panes: uniq(field('ui\\.open', 'id')),
  };
}

/** Validate one mod folder. `name` is the folder name the mod must carry. */
export async function validateModPackage(dir, name) {
  const errors = [];
  const warnings = [];
  const where = (msg) => `mod ${name}: ${msg}`;

  if (!MOD_NAME_RE.test(name)) errors.push(where('folder name must be kebab-case'));

  const manifest = await readJson(join(dir, '.claude-plugin', 'plugin.json'));
  if (manifest.error) {
    errors.push(where(`.claude-plugin/plugin.json ${manifest.error}`));
  } else {
    const m = manifest.value;
    if (!m || typeof m !== 'object' || Array.isArray(m)) errors.push(where('plugin.json must be an object'));
    else {
      if (m.name !== name) errors.push(where(`plugin.json name '${m.name}' must equal the folder name`));
      if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version)) errors.push(where(`plugin.json version '${m.version}' is not semver`));
      if (typeof m.description !== 'string' || !m.description.trim()) errors.push(where('plugin.json missing description'));
      if (m.types !== undefined) {
        if (typeof m.types !== 'string') errors.push(where('plugin.json types must be a path string'));
        else if (!existsSync(join(dir, m.types))) errors.push(where(`plugin.json types '${m.types}' does not exist`));
      }
    }
  }

  const hooksJson = await readJson(join(dir, 'hooks', 'hooks.json'));
  if (hooksJson.error) {
    errors.push(where(`hooks/hooks.json ${hooksJson.error}`));
  } else {
    const mods = hooksJson.value?.modules;
    if (!Array.isArray(mods) || mods.length !== 1 || typeof mods[0] !== 'string') {
      errors.push(where('hooks/hooks.json must be { "modules": ["./<file>"] } with exactly one path'));
    } else {
      const modPath = resolve(dir, 'hooks', mods[0]);
      const rel = relative(dir, modPath);
      if (rel.startsWith('..')) errors.push(where(`hooks module '${mods[0]}' escapes the mod folder`));
      else if (!existsSync(modPath)) errors.push(where(`hooks module '${mods[0]}' does not exist`));
      else if (!MODULE_EXTS.has(extOf(modPath))) errors.push(where(`hooks module '${mods[0]}' has an extension the engine does not load`));
      else {
        const src = await readFile(modPath, 'utf8');
        if (!/export\s+(const|function|async\s+function)\s+register\b/.test(src)) {
          errors.push(where(`hooks module '${mods[0]}' does not export register`));
        }
        // The engine refuses a module holding a dynamic import.
        if (/\bimport\s*\(/.test(src)) errors.push(where(`hooks module '${mods[0]}' uses import(), which the engine does not load`));
      }
    }
  }

  const meta = await readJson(join(dir, 'mod.meta.json'));
  if (meta.error && meta.error !== 'missing') errors.push(where(`mod.meta.json ${meta.error}`));
  else if (meta.value) {
    const v = meta.value;
    if (v.owner !== undefined && typeof v.owner !== 'string') errors.push(where('mod.meta.json owner must be a string'));
    if (v.companionSkill !== undefined && typeof v.companionSkill !== 'string') errors.push(where('mod.meta.json companionSkill must be a string'));
    if (v.tags !== undefined && (!Array.isArray(v.tags) || v.tags.some(t => typeof t !== 'string'))) errors.push(where('mod.meta.json tags must be a string array'));
  }

  if (!existsSync(join(dir, 'tests'))) warnings.push(where('no tests/ — `claude plugin test` has nothing to run'));
  return { errors, warnings };
}

async function readMeta(dir) {
  const meta = await readJson(join(dir, 'mod.meta.json'));
  return meta.value && typeof meta.value === 'object' ? meta.value : {};
}

/** The inventory entry for one mod. Paths are repo-relative so the file is machine-independent. */
export async function describeMod(dir, name, repoRoot = SUPPORT_ROOT) {
  const manifest = (await readJson(join(dir, '.claude-plugin', 'plugin.json'))).value || {};
  const meta = await readMeta(dir);
  const files = await listModFiles(dir);
  const scan = { hooks: new Set(), commands: new Set(), tools: new Set() };
  // The inventory carries the contract's three keys; agents and panes are for the hub's view.
  for (const f of files.filter(f => f.startsWith('hooks/') && MODULE_EXTS.has(extOf(f)) && !/\.test\.[^.]+$/.test(f))) {
    const s = scanModuleSource(await readFile(join(dir, f), 'utf8'));
    for (const k of Object.keys(scan)) s[k].forEach(x => scan[k].add(x));
  }
  const prefix = toPosix(relative(repoRoot, dir));
  return {
    name,
    version: manifest.version ?? null,
    description: manifest.description ?? null,
    path: prefix,
    hooks: [...scan.hooks].sort(),
    commands: [...scan.commands].sort(),
    tools: [...scan.tools].sort(),
    hasTypes: typeof manifest.types === 'string' || files.some(f => f.startsWith('types/') && f.endsWith('.d.ts')),
    testCount: files.filter(f => /\.test\.(ts|tsx|mts|js|mjs)$/.test(f)).length,
    companionSkill: meta.companionSkill ?? null,
    owner: meta.owner ?? null,
    tags: Array.isArray(meta.tags) ? [...meta.tags] : [],
    files: files.map(f => `${prefix}/${f}`),
  };
}

export async function buildModInventory(srcDir = MODS_SRC, repoRoot = SUPPORT_ROOT) {
  const mods = [];
  for (const name of await canonicalModNames(srcDir)) mods.push(await describeMod(join(srcDir, name), name, repoRoot));
  return { schemaVersion: 1, mods };
}

/**
 * The marketplace file that makes this repository installable with
 * `/plugin install <mod> --marketplace example-org/dev-tools`, and — added as a folder marketplace —
 * read live from the checkout, so an edit reaches a session on `/reload-plugins`.
 */
export function buildMarketplace(inventory) {
  return {
    name: MARKETPLACE_NAME,
    owner: { name: MARKETPLACE_OWNER },
    description: MARKETPLACE_DESCRIPTION,
    plugins: inventory.mods.map(m => ({
      name: m.name,
      source: `./${m.path}`,
      description: m.description,
      version: m.version,
    })),
  };
}

export const stableJson = (value) => JSON.stringify(value, null, 2) + '\n';
