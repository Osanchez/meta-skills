#!/usr/bin/env node
// Projects the canonical skills (.ai-shared/skills/) into every registered repo's IDE skill
// directories — .claude/skills, .cursor/skills, .kiro/skills — so Claude Code, Cursor, and Kiro all
// have skills parity. Driven by the same repos.yaml registry and --repo/--dry-run target as the
// bootstrap projection (generate-bootstrap.mjs).
//
// The canonical source may later be an external repo OpenSkills pulls from; only SKILLS_SRC changes.
// Projection is a plain recursive copy (byte-identical to source, so SHA parity is exact); it does
// NOT use `openskills install`, which can only write .claude/skills. `openskills read`/`list` still
// resolve a plain-copied .claude/skills/<name> at runtime (verified — no provenance file needed).
import { readFile, writeFile, readdir, mkdir, rm, cp } from 'fs/promises';
import { isExcludedFromPackage, packageCopyFilter } from './skill-package.mjs';
import { existsSync, statSync } from 'fs';
import { join, resolve, relative } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import { SUPPORT_ROOT } from '../lib/roots.mjs';
import { resolveRepos } from './generate-bootstrap.mjs';
import { repoProjection } from './installs-lib.mjs';

export const SKILLS_SRC = join(SUPPORT_ROOT, '.ai-shared/skills');

// The IDE skill directories each repo gets a projected copy in. Claude Code autoloads
// .claude/skills natively; the other two are physical parity copies (Cursor/Kiro have no skills
// runtime of their own — they reach skills via the <available_skills> block + `openskills read`).
export const SKILL_IDE_DIRS = ['.claude/skills', '.cursor/skills', '.kiro/skills'];

// Deterministic ownership marker (no timestamp → clean commits) written into every projected skill
// dir, so stale cleanup can remove a projection-owned dir without touching a repo's own skills.
// Excluded from the SHA comparison so projected content stays byte-comparable to the source.
export const PROVENANCE = '.ai-shared-source.json';

function parseArgs(argv) {
  const repos = [];
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--repo') repos.push(argv[++i]);
  }
  return { dryRun, repos };
}

export async function canonicalSkillNames() {
  if (!existsSync(SKILLS_SRC)) return [];
  return (await readdir(SKILLS_SRC, { withFileTypes: true }))
    // A domain library's folder here holds contracts and tests only; those are never projected.
    .filter(e => e.isDirectory() && existsSync(join(SKILLS_SRC, e.name, 'SKILL.md')))
    .map(e => e.name)
    .sort();
}

// All files under dir (recursive), as repo-relative POSIX paths, excluding the provenance marker.
async function collectFiles(dir, base = dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    // Source-only entries (tests/) are excluded from the hash AND the copy in projectSkill.
    // They must move together: excluding from one only reports every skill as drifted.
    if (isExcludedFromPackage(relative(base, abs))) continue;
    if (e.isDirectory()) out.push(...(await collectFiles(abs, base)));
    else if (e.name !== PROVENANCE) out.push(relative(base, abs));
  }
  return out.sort();
}

// Deterministic content hash of a skill dir, excluding the provenance marker. Same value for the
// canonical source and a faithful projected copy — that's what check-generated.mjs compares.
export async function hashSkillDir(dir) {
  const hash = createHash('sha256');
  for (const rel of await collectFiles(dir)) {
    hash.update(rel).update('\0').update(await readFile(join(dir, rel))).update('\0');
  }
  return hash.digest('hex');
}

// Directories under a repo's IDE skill dir that carry our provenance marker (i.e. we projected
// them) — the only candidates for stale removal.
async function projectedSkillNames(ideDirAbs) {
  if (!existsSync(ideDirAbs)) return [];
  const names = [];
  for (const e of await readdir(ideDirAbs, { withFileTypes: true })) {
    if (e.isDirectory() && existsSync(join(ideDirAbs, e.name, PROVENANCE))) names.push(e.name);
  }
  return names;
}

async function projectSkill(srcDir, destDir, skillName, dryRun) {
  if (dryRun) return;
  await rm(destDir, { recursive: true, force: true }); // clean copy so intra-skill deletions propagate
  await mkdir(destDir, { recursive: true });
  await cp(srcDir, destDir, { recursive: true, filter: packageCopyFilter(srcDir) });
  await writeFile(join(destDir, PROVENANCE), JSON.stringify({ source: `.ai-shared/skills/${skillName}` }, null, 2) + '\n');
}

async function main() {
  const { dryRun, repos: requestedRepos } = parseArgs(process.argv.slice(2));
  const names = await canonicalSkillNames();

  console.log('\n─── Projecting skills into repo IDE dirs ───────────────');
  if (names.length === 0) { console.log('  (no canonical skills under .ai-shared/skills/)'); return; }

  const repos = await resolveRepos(requestedRepos);
  if (repos.length === 0) { console.log('  (no repos resolved — nothing to do)'); return; }

  // With repo projection off, skills reach a harness only through a per-user install (the hub's
  // Install button or `npm run ai:installs`). Copies an earlier projection left behind carry the
  // marker and are removed; a repo's own skill dirs never do and are never touched.
  if (!repoProjection().skills) {
    console.log('  repo projection is off (distribution.repoProjection.skills) — removing projected copies');
    for (const repo of repos) {
      let removed = 0;
      for (const ide of SKILL_IDE_DIRS) {
        const ideAbs = join(repo.root, ide);
        for (const projected of await projectedSkillNames(ideAbs)) {
          if (dryRun) { console.log(`  ~  ${repo.key}: would remove ${ide}/${projected}`); continue; }
          await rm(join(ideAbs, projected), { recursive: true, force: true });
          removed++;
        }
      }
      if (!dryRun) console.log(`  ✓  ${repo.key}: ${removed ? `removed ${removed} projected skill dir(s)` : 'no projected skills'}`);
    }
    return;
  }

  for (const repo of repos) {
    console.log(`\n${repo.key} → ${repo.root}`);
    for (const ide of SKILL_IDE_DIRS) {
      const ideAbs = join(repo.root, ide);
      for (const name of names) {
        const destDir = join(ideAbs, name);
        if (dryRun) {
          console.log(`  {repo: '${repo.key}', ide: '${ide}', skill: '${name}', path: '${destDir}'}`);
          continue;
        }
        await projectSkill(join(SKILLS_SRC, name), destDir, name, dryRun);
      }
      if (!dryRun) console.log(`  ✓  ${names.length} skills → ${ide}`);

      // Remove projection-owned skill dirs no longer in the canonical source.
      for (const projected of await projectedSkillNames(ideAbs)) {
        if (names.includes(projected)) continue;
        const staleDir = join(ideAbs, projected);
        if (dryRun) { console.log(`  ~  would remove stale: ${ide}/${projected}`); continue; }
        await rm(staleDir, { recursive: true, force: true });
        console.log(`  ✓  removed stale skill: ${ide}/${projected}`);
      }
    }
  }
}

// Only run when executed directly — check-generated.mjs and generate-manifest.mjs import the
// helpers (resolveRepos-backed) without triggering a projection run.
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(e => { console.error(e); process.exit(1); });
}
