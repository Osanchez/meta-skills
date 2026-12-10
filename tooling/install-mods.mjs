#!/usr/bin/env node
// Installs this repository's Claude Code mods on this machine, at user scope.
//
//   npm run ai:mods:install                 every mod in .claude-plugin/marketplace.json
//   npm run ai:mods:install -- --only <m>   just that mod (repeatable, or comma-separated)
//   npm run ai:mods:install -- --dry-run    print the claude commands, run none
//   --soft                                  exit 0 when `claude` is missing (setup.mjs uses it)
//
// Mechanism: the checkout is added as a FOLDER marketplace (`claude plugin marketplace add
// <repo>`), and each mod is installed from it (`claude plugin install <mod>@app-mods`). A folder
// marketplace whose entries are relative paths is read live from the folder, so an edit to a mod
// reaches a session on `/reload-plugins` — no reinstall, no version bump.
//
// Idempotent: a marketplace already pointing at this checkout is left alone; one of the same name
// pointing elsewhere (another clone or a worktree) is replaced; an installed mod is skipped.
import { spawnSync } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { REPO_ROOT, MARKETPLACE_PATH, MARKETPLACE_NAME } from './mods-lib.mjs';

function parseArgs(argv) {
  const only = [];
  let dryRun = false;
  let soft = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--soft') soft = true;
    else if (argv[i] === '--only') only.push(...String(argv[++i] ?? '').split(',').filter(Boolean));
  }
  return { only, dryRun, soft };
}

function claude(args, { json = true } = {}) {
  const r = spawnSync('claude', json ? [...args, '--json'] : args, { encoding: 'utf8' });
  if (r.error) return { ok: false, error: r.error.message, stdout: '', stderr: '' };
  return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// `--json` prints one result line, possibly after other output; take the last JSON line.
function lastJson(stdout) {
  const lines = stdout.trim().split('\n').reverse();
  for (const l of lines) { try { return JSON.parse(l); } catch { /* not this line */ } }
  try { return JSON.parse(stdout); } catch { return null; }
}

export function claudeAvailable() {
  const r = spawnSync('claude', ['--version'], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

/** Plan the commands: pure, so the tests can check idempotence without a CLI. */
export function planInstall({ marketplaces, installed, wanted, repoRoot }) {
  const steps = [];
  const existing = marketplaces.find(m => m.name === MARKETPLACE_NAME);
  const here = resolve(repoRoot);
  if (existing && (existing.source !== 'directory' || resolve(existing.path || '') !== here)) {
    steps.push({ why: `marketplace ${MARKETPLACE_NAME} points at ${existing.path || existing.repo || existing.source}, not this checkout`, args: ['plugin', 'marketplace', 'remove', MARKETPLACE_NAME] });
  }
  if (!existing || steps.length) {
    steps.push({ why: `add ${here} as the ${MARKETPLACE_NAME} marketplace`, args: ['plugin', 'marketplace', 'add', here, '--scope', 'user'] });
  }
  const ids = new Set(installed.map(p => p.id));
  for (const name of wanted) {
    const id = `${name}@${MARKETPLACE_NAME}`;
    if (ids.has(id) && !steps.some(s => s.args[2] === 'remove')) continue;
    steps.push({ why: `install ${id}`, args: ['plugin', 'install', id, '--scope', 'user'] });
  }
  return steps;
}

function main() {
  const { only, dryRun, soft } = parseArgs(process.argv.slice(2));
  console.log('\n─── Mods: install from the app-mods marketplace ───────');

  if (!existsSync(MARKETPLACE_PATH)) {
    console.error('  ✗  .claude-plugin/marketplace.json is missing — run npm run ai:sync first');
    process.exit(soft ? 0 : 1);
  }
  const marketplace = JSON.parse(readFileSync(MARKETPLACE_PATH, 'utf8'));
  const all = (marketplace.plugins || []).map(p => p.name);
  const unknown = only.filter(n => !all.includes(n));
  if (unknown.length) { console.error(`  ✗  not in the marketplace: ${unknown.join(', ')}`); process.exit(1); }
  const wanted = only.length ? only : all;
  if (wanted.length === 0) { console.log('  (no mods in the marketplace — nothing to install)'); return; }

  if (!claudeAvailable()) {
    const msg = '`claude` is not on PATH — install Claude Code, then run npm run ai:mods:install';
    if (soft) { console.log(`  ⚠  ${msg}`); return; }
    console.error(`  ✗  ${msg}`);
    process.exit(1);
  }

  const marketplaces = lastJson(claude(['plugin', 'marketplace', 'list']).stdout) || [];
  const installed = lastJson(claude(['plugin', 'list']).stdout) || [];
  const steps = planInstall({ marketplaces, installed, wanted, repoRoot: REPO_ROOT });

  if (steps.length === 0) {
    console.log(`  ✓  ${wanted.length} mod(s) already installed, read live from ${REPO_ROOT}`);
    return;
  }
  let failed = 0;
  for (const step of steps) {
    if (dryRun) { console.log(`  ~  claude ${step.args.join(' ')}   # ${step.why}`); continue; }
    const r = claude(step.args);
    const out = lastJson(r.stdout);
    if (r.ok) console.log(`  ✓  ${out?.message || step.why}`);
    else {
      failed++;
      console.error(`  ✗  claude ${step.args.join(' ')} failed: ${out?.message || r.error || r.stderr.trim() || `exit ${r.status}`}`);
    }
  }
  if (failed) process.exit(soft ? 0 : 1);
  if (!dryRun) console.log('  Run /reload-plugins in an open session (or start a new one) to load them.');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
