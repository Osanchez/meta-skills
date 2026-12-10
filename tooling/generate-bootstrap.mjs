#!/usr/bin/env node
// Renders client-bootstrap/bootstrap.base.md (+ optional per-repo overlay) into IDE-specific
// always-on bootstrap surfaces — for every repo registered in .ai-shared/context/repos.yaml
// that has a local checkout, not just dev-tools. See docs/specs/multi-repo-bootstrap-projection.md.
// AGENTS.md's skills block is the one exception (see SKILLS_BLOCK_EXCEPTION below) —
// scripts/skills/compose-agents.mjs already renders it there for dev-tools.
//
// Flags: --dry-run (log intended writes, write nothing), --repo <key> (repeatable; default = all
// resolved repos). Exported helpers (resolveRepos/SURFACES/REPO_ROOT) are reused by
// generate-manifest.mjs (projections[]) and check-generated.mjs (warn-only foreign pass) so all
// three scripts resolve repos.yaml identically.
import { readFile, writeFile, mkdir } from 'fs/promises';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, statSync } from 'fs';
import { homedir } from 'os';
import { renderSkillsBlock } from './skills-block.mjs';
import { parseSimpleYaml } from './config.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
import { REPO_ROOT } from '../lib/roots.mjs';
export { REPO_ROOT };
const BOOTSTRAP_SRC = join(REPO_ROOT, '.ai-shared/client-bootstrap/bootstrap.base.md');
const OVERLAYS_DIR  = join(REPO_ROOT, '.ai-shared/client-bootstrap/repos');
const REPOS_YAML     = join(REPO_ROOT, '.ai-shared/context/repos.yaml');
const SKILL_INVENTORY = join(REPO_ROOT, '.ai-shared/generated/skill-inventory.json');

export const GENERATED_MARKER = '<!-- GENERATED FILE. Source: .ai-shared/client-bootstrap/bootstrap.base.md. Regenerate: npm run ai:sync -->';
export const BOOTSTRAP_START  = '<!-- ai-shared:bootstrap:start -->';
export const BOOTSTRAP_END    = '<!-- ai-shared:bootstrap:end -->';

// The five bootstrap surfaces, per repo. "own" = the whole file is generated (frontmatter +
// body); "markers" = only the region between BOOTSTRAP_START/END is owned, the rest of the file
// is the repo's own prose.
// CLAUDE.md is deliberately NOT a surface. It is hand-owned prose, kept short and made of pointers
// rather than inlined detail; nothing generates into it. Claude Code loses nothing by this — it
// "hardcodes CLAUDE.md / AGENTS.md discovery" (its own words), so it still reads the generated
// AGENTS.md beside it, which carries the MCP bootstrap, the standards, and the skills block.
export const SURFACES = [
  { name: 'cursor',  path: '.cursor/rules/000-global.mdc',    mode: 'own' },
  { name: 'kiro',    path: '.kiro/steering/global.md',        mode: 'own' },
  { name: 'copilot', path: '.github/copilot-instructions.md', mode: 'own' },
  { name: 'agents',  path: 'AGENTS.md',                       mode: 'markers' },
];

function parseArgs(argv) {
  const repos = [];
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--repo') repos.push(argv[++i]);
  }
  return { dryRun, repos };
}

function expandHome(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

// Mirrors the MCP's repo_cascade.py resolution precedence:
// env METASKILLS_REPO_ROOT_<UPPER_NAME> -> repos.yaml `root:` (~ expanded) -> unresolved.
function resolveRepoRoot(key, yamlRoot) {
  const envKey = 'METASKILLS_REPO_ROOT_' + key.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  if (process.env[envKey]) return resolve(process.env[envKey]);
  // devtools is special: this script always lives inside the devtools checkout it must
  // regenerate (its own tree). Trusting the root declared in repos.yaml (conventionally ~/dev-tools)
  // instead would target the wrong tree whenever this script runs from a worktree or a
  // non-standard clone location — breaking the "devtools projects into its own tree,
  // byte-for-byte" regression guarantee. Self always wins over the registry.
  if (key === 'devtools') return REPO_ROOT;
  if (!yamlRoot) return null;
  return resolve(expandHome(yamlRoot));
}

/**
 * Resolve every repo (or the `requested` subset) in repos.yaml to an existing local checkout.
 * `quiet` suppresses the per-skip console.log — used by generate-manifest.mjs/check-generated.mjs
 * which call this purely for informational/warn-only purposes and shouldn't spam their own output.
 */
export async function resolveRepos(requested = [], { quiet = false } = {}) {
  const parsed = parseSimpleYaml(await readFile(REPOS_YAML, 'utf8'));
  const entries = parsed.repos || {};
  const keys = requested.length ? requested : Object.keys(entries);
  const resolved = [];
  for (const key of keys) {
    const entry = entries[key];
    if (!entry) { if (!quiet) console.log(`  skip: ${key} (not in repos.yaml)`); continue; }
    const root = resolveRepoRoot(key, entry.root);
    if (!root || !existsSync(root) || !statSync(root).isDirectory()) {
      if (!quiet) console.log(`  skip: ${key} (no local checkout at ${entry.root || '(no root configured)'})`);
      continue;
    }
    resolved.push({ key, root, workspaceUri: `file://${root}` });
  }
  return resolved;
}

function substitute(text, repo) {
  const out = text
    .split('{{repoName}}').join(repo.key)
    .split('{{repoRoot}}').join(repo.root)
    .split('{{workspaceUri}}').join(repo.workspaceUri);
  const leftover = out.match(/\{\{[^}]+\}\}/g);
  if (leftover) console.warn(`  ⚠  ${repo.key}: unresolved placeholder(s) ${leftover.join(', ')}`);
  return out;
}

// body = bootstrap.base.md + (\n\n + repos/<key>.md, if present) — then templated.
// devtools' own overlay (repos/devtools.md) is intentionally NOT applied to devtools itself:
// appending it would change the bytes of the five surfaces this script already renders today
// for dev-tools, breaking the no-regression guarantee. It still exists on disk per spec so a
// devtools overlay is documented and available if that guard is ever relaxed.
export async function renderBody(base, repo) {
  let body = base;
  if (repo.key !== 'devtools') {
    const overlayPath = join(OVERLAYS_DIR, `${repo.key}.md`);
    if (existsSync(overlayPath)) {
      body = `${body}\n\n${(await readFile(overlayPath, 'utf8')).trimEnd()}`;
    }
  }
  return substitute(body, repo);
}

// Load the inputs shared by every repo/surface once (the base body and the rendered skills
// block). Exported so check-generated.mjs can regenerate the expected content for a projected
// repo and hash-compare it against what's on disk, instead of trusting a committed SHA (foreign
// surfaces embed machine-specific {{repoRoot}} paths, so a committed SHA wouldn't match on
// another machine — regeneration recomputes with the local paths and stays stable).
export async function loadRenderContext() {
  const base = (await readFile(BOOTSTRAP_SRC, 'utf8')).trimEnd();
  const inventory = JSON.parse(await readFile(SKILL_INVENTORY, 'utf8'));
  return { base, skillsBlock: renderSkillsBlock(inventory.skills) };
}

// SKILLS_BLOCK_EXCEPTION: dev-tools' AGENTS.md region is composed by
// scripts/skills/compose-agents.mjs, which already renders the skills block outside the bootstrap
// markers — adding it again here would duplicate it. Every other surface, and every foreign repo's
// AGENTS.md (which has no compose-agents step of its own), gets it.
function includeSkillsFor(repo, surface) {
  return !(repo.key === 'devtools' && surface.name === 'agents');
}

function displayNameFor(repo) {
  return repo.key === 'devtools' ? 'dev-tools' : repo.key;
}

/**
 * The single source of truth for a surface's generated content, used by both the writer (main)
 * and the verifier (check-generated). Returns { mode, content } where for "own" surfaces content
 * is the whole file and for "markers" surfaces content is exactly the body placed between the
 * bootstrap markers.
 */
export function renderSurface(repo, surface, body, skillsBlock) {
  const fullBody = includeSkillsFor(repo, surface) ? `${body}\n\n${skillsBlock}` : body;
  if (surface.mode === 'own') {
    return { mode: 'own', content: renderOwnContent(surface.name, fullBody, displayNameFor(repo)) };
  }
  return { mode: 'markers', content: fullBody };
}

// Return the text between the bootstrap markers (exclusive of the marker strings), or null if the
// file has no valid marker pair.
export function extractMarkerRegion(fileContent) {
  const startIdx = fileContent.indexOf(BOOTSTRAP_START);
  const endIdx   = fileContent.indexOf(BOOTSTRAP_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return null;
  return fileContent.slice(startIdx + BOOTSTRAP_START.length, endIdx);
}

function renderOwnContent(surfaceName, body, repoDisplayName) {
  if (surfaceName === 'cursor') {
    return [
      '---',
      'description: Always-on bootstrap — call context-mcp before engineering work',
      'alwaysApply: true',
      '---',
      GENERATED_MARKER,
      '',
      body,
      '',
    ].join('\n');
  }
  if (surfaceName === 'kiro') {
    return [
      '---',
      'inclusion: always',
      '---',
      GENERATED_MARKER,
      '',
      body,
      '',
    ].join('\n');
  }
  // copilot
  return [
    GENERATED_MARKER,
    '',
    `# GitHub Copilot Workspace Instructions — ${repoDisplayName}`,
    '',
    body,
    '',
  ].join('\n');
}

// markers mode, per §3.4: replace between existing markers (current behavior); if the file has
// no markers yet, append a seeded block (never clobber existing prose); if the file is missing
// entirely, create it with a generated header + seeded block.
async function writeMarkers(filePath, body, title) {
  if (!existsSync(filePath)) {
    const content = [GENERATED_MARKER, '', `# ${title}`, '', BOOTSTRAP_START, body, BOOTSTRAP_END, ''].join('\n');
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
    return 'created';
  }
  const existing = await readFile(filePath, 'utf8');
  const startIdx = existing.indexOf(BOOTSTRAP_START);
  const endIdx   = existing.indexOf(BOOTSTRAP_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    const seeded = `${existing.trimEnd()}\n\n${GENERATED_MARKER}\n${BOOTSTRAP_START}\n${body}\n${BOOTSTRAP_END}\n`;
    await writeFile(filePath, seeded);
    return 'appended';
  }
  const before  = existing.slice(0, startIdx + BOOTSTRAP_START.length);
  const after   = existing.slice(endIdx);
  await writeFile(filePath, `${before}\n${body}\n${after}`);
  return 'replaced';
}

async function main() {
  const { dryRun, repos: requestedRepos } = parseArgs(process.argv.slice(2));
  const { base, skillsBlock } = await loadRenderContext();

  console.log('\n─── Generating bootstrap surfaces ──────────────────────');
  const repos = await resolveRepos(requestedRepos);
  if (repos.length === 0) {
    console.log('  (no repos resolved — nothing to do)');
    return;
  }

  for (const repo of repos) {
    const body = await renderBody(base, repo);
    console.log(`\n${repo.key} → ${repo.root}`);

    for (const surface of SURFACES) {
      const { mode, content } = renderSurface(repo, surface, body, skillsBlock);
      const outPath = join(repo.root, surface.path);

      if (dryRun) {
        console.log(`  {repo: '${repo.key}', surface: '${surface.name}', path: '${outPath}', mode: '${mode}'}`);
        continue;
      }

      if (mode === 'own') {
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, content);
        console.log(`  ✓  bootstrap → ${surface.path}`);
      } else {
        const action = await writeMarkers(outPath, content, 'AGENTS.md');
        console.log(`  ✓  bootstrap → ${surface.path} (${action})`);
      }
    }
  }
}

// Only run when executed directly (`node generate-bootstrap.mjs`) — generate-manifest.mjs and
// check-generated.mjs import resolveRepos()/SURFACES/REPO_ROOT from this module without
// triggering a full generation run.
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(e => { console.error(e); process.exit(1); });
}
