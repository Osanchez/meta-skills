/**
 * chat-undo.mjs — one undo step per agent turn in the review workspace.
 *
 * The workspace agent writes its files to the staged draft as soon as a turn ends; there is no
 * Apply step to review a proposal first. What makes that acceptable is that every write is
 * reversible: before a turn's files land, the current content of each path it touches is saved
 * here (or `null` when the path did not exist), and restoring puts exactly that back — rewriting
 * changed files and deleting created ones.
 *
 * Kept OUTSIDE the staged package (under the state dir), so a snapshot is never listed as a file of
 * the skill, never gated, and never merged. The newest KEEP snapshots per candidate are kept.
 */

import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { STATE_DIR, stagingSkillDir } from './paths.mjs';
import { readText, readJson, writeJsonAtomic, listDir } from './store.mjs';
import { resolveWithin } from './safe-path.mjs';
import { writeStagedFile, deleteStagedPath } from './staging.mjs';

const KEEP = 20;
const ROOT = join(STATE_DIR, 'chat-undo');

const dirFor = (candidateId) => join(ROOT, candidateId.replace(/[^\w.-]/g, '_'));

/**
 * Save what `paths` hold right now in the staged package. Returns the undo id.
 * @returns {string}
 */
export function snapshotStaged(candidateId, skillName, paths) {
  const base = stagingSkillDir(candidateId, skillName);
  const files = paths.map((p) => {
    const abs = resolveWithin(base, p);
    return { path: p, content: abs ? readText(abs, null) : null };
  });
  const id = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  writeJsonAtomic(join(dirFor(candidateId), `${id}.json`), { id, candidateId, at: new Date().toISOString(), files });

  const all = listDir(dirFor(candidateId)).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => e.name).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) rmSync(join(dirFor(candidateId), old), { force: true });
  return id;
}

/**
 * Put back what a snapshot recorded. Throws when the snapshot does not exist (expired past KEEP,
 * or never taken). Returns the paths restored and the paths removed.
 */
export function restoreSnapshot(candidateId, skillName, undoId) {
  if (!/^[\w-]+$/.test(String(undoId))) throw new Error('invalid undo id');
  const snap = readJson(join(dirFor(candidateId), `${undoId}.json`), null);
  if (!snap) throw new Error('that undo step is no longer available');
  const restored = [];
  const removed = [];
  for (const f of snap.files) {
    if (f.content === null) {
      try { deleteStagedPath(candidateId, skillName, f.path); removed.push(f.path); } catch { /* already gone */ }
    } else {
      writeStagedFile(candidateId, skillName, f.path, f.content);
      restored.push(f.path);
    }
  }
  rmSync(join(dirFor(candidateId), `${undoId}.json`), { force: true });
  return { restored, removed };
}
