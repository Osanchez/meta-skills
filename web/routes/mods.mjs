/**
 * routes/mods.mjs — browse the canonical Claude Code mods (`.ai-shared/mods/`).
 *
 * READ-ONLY, for the same reason the skills routes are: the folder is the source of truth, and a
 * change there reaches a session through the marketplace the sync pipeline writes, not through an
 * edit made here.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MODS_DIR, listModNames, readMod, readMarketplace, installedPlugins, installState, installCommand, MARKETPLACE_NAME, MARKETPLACE_REPO } from '../../lib/mod-scan.mjs';
import { resolveWithin } from '../../lib/safe-path.mjs';
import { skillOwnership } from '../../lib/skill-ownership.mjs';
import { SKILLS_DIR } from '../../lib/paths.mjs';
import { sendJson, HttpError } from '../http-util.mjs';

const MAX_FILE_BYTES = 512 * 1024;

function ownerOf(mod) {
  if (mod.declaredOwner) return { owner: mod.declaredOwner, ownerSource: 'mod.meta.json' };
  const o = skillOwnership(mod.relDir);
  return { owner: o.owner, ownerSource: o.ownerSource, lastModifiedAt: o.lastModifiedAt, uncommitted: o.uncommitted };
}

function summary(mod, installed, marketplace, skillsDir) {
  const { readme, root, files, ...rest } = mod;
  return {
    ...rest,
    ...ownerOf(mod),
    fileCount: files.length,
    companionSkillExists: mod.companionSkill ? existsSync(join(skillsDir, mod.companionSkill, 'SKILL.md')) : null,
    install: installState(mod.name, installed),
    inMarketplace: marketplace.plugins.includes(mod.name),
    installCommand: installCommand(mod.name),
  };
}

/** `modsDir`/`skillsDir`/`listInstalled` are test seams; production passes nothing. */
export function registerModRoutes(router, { modsDir = MODS_DIR, skillsDir = SKILLS_DIR, listInstalled = () => installedPlugins(), repoRoot } = {}) {
  router.get('/api/mods', async (req, res) => {
    const [installed, marketplace] = [await listInstalled(), readMarketplace(repoRoot)];
    const mods = (await Promise.all((await listModNames(modsDir)).map((n) => readMod(n, modsDir)))).filter(Boolean);
    sendJson(res, 200, {
      mods: mods.map((m) => summary(m, installed, marketplace, skillsDir)),
      marketplace: { ...marketplace, expectedName: MARKETPLACE_NAME, repo: MARKETPLACE_REPO },
      cli: { available: installed.available, reason: installed.reason },
    });
  });

  router.get('/api/mods/:name', async (req, res, { params }) => {
    const mod = await readMod(params.name, modsDir);
    if (!mod) throw new HttpError(404, `no such mod: ${params.name}`);
    const [installed, marketplace] = [await listInstalled(), readMarketplace(repoRoot)];
    sendJson(res, 200, { ...summary(mod, installed, marketplace, skillsDir), readme: mod.readme, files: mod.files });
  });

  router.get('/api/mods/:name/file', async (req, res, { params, query }) => {
    const mod = await readMod(params.name, modsDir);
    if (!mod) throw new HttpError(404, `no such mod: ${params.name}`);
    if (!query.path) throw new HttpError(400, 'missing required query param: path');
    // Only files the package listing shows are served: that excludes engine-written types and
    // never follows a link out of the package.
    const abs = resolveWithin(mod.root, query.path);
    if (!abs || !mod.files.includes(query.path)) throw new HttpError(abs ? 404 : 400, abs ? `file not found: ${query.path}` : `path escapes the mod package: ${query.path}`);
    const { size } = statSync(abs);
    if (size > MAX_FILE_BYTES) throw new HttpError(413, `file is ${size} bytes; too large to display (limit ${MAX_FILE_BYTES})`);
    sendJson(res, 200, { path: query.path, bytes: size, content: readFileSync(abs, 'utf8') });
  });
}
