/**
 * folders.mjs — which registered project folders record sessions, and which folder a session belongs to.
 *
 * The folders come from repoLocations(). A folder the owner pointed at records by default; one found
 * only through the shared defaults does not. `<STATE_DIR>/capture/folders.json` holds what this module
 * adds: the per-folder switch, the last path seen for each key, and the paths a moved folder had before.
 *
 * Reading never writes. Only the scanner passes `update: true`, so a hook process or a page load
 * cannot race it over the file.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { STATE_DIR } from '../paths.mjs';
import { writeJsonAtomic } from '../store.mjs';
import { repoLocations, RepoSettingsError } from '../../tooling/repo-settings.mjs';

export const CAPTURE_FOLDERS_PATH = join(STATE_DIR, 'capture', 'folders.json');

/** Working directories that are never a project. The names are fixed as well as tmpdir(), because the
 *  container's tmpdir() is not the host's. */
export const TEMP_ROOTS = Object.freeze([tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']);

/** The host helper runs agents here, outside STATE_DIR because the container can write to that. */
const HELPER_RUNS = '/MetaSkillsHelper/runs/';

const realOrNull = (p) => { try { return realpathSync(p); } catch { return null; } };

/** The literal path, and the real path when it exists and differs. */
function forms(path) {
  const literal = resolve(path);
  const real = realOrNull(literal);
  return real && real !== literal ? [literal, real] : [literal];
}

const contains = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Is `path` the folder `root` or below it, by literal or real path? */
export function isInside(path, root) {
  const paths = forms(path);
  return forms(root).some((r) => paths.some((p) => contains(r, p)));
}

/** 'hub-run' | 'temporary' | null. `denyRoots` replaces the temporary roots only; hub runs are always denied. */
function deniedCode(cwd, denyRoots) {
  if (isInside(cwd, STATE_DIR) || forms(cwd).some((p) => (p + '/').includes(HELPER_RUNS))) return 'hub-run';
  return denyRoots.some((root) => isInside(cwd, root)) ? 'temporary' : null;
}

const isMap = (v, ok) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(ok);
const isString = (v) => typeof v === 'string';

/**
 * The stored state; the defaults when there is no file yet; null when there is one that cannot be
 * used. Null is not the defaults: they would turn recording back on for a folder switched off.
 */
function readState(statePath) {
  let text;
  try { text = readFileSync(statePath, 'utf8'); } catch (err) {
    return err.code === 'ENOENT' ? { record: {}, paths: {}, previous: {} } : null;
  }
  try {
    const { record, paths, previous } = JSON.parse(text);
    const ok = isMap(record, (v) => typeof v === 'boolean') && isMap(paths, isString)
      && isMap(previous, (v) => Array.isArray(v) && v.every(isString));
    return ok ? { record, paths, previous } : null;
  } catch { return null; }
}

/** Compare each folder's path with the last one seen, and keep the old path of a folder that moved. */
function trackMoves(state, locations) {
  const paths = {};
  const previous = {};
  for (const { key, path } of locations) {
    const last = state.paths[key];
    const kept = new Set(state.previous[key] || []);
    paths[key] = path ?? last;
    if (path && last && last !== path && !existsSync(last)) {
      if (existsSync(dirname(last))) kept.add(last);
      // Not mounted, perhaps: that is no proof of a move, so compare again on the next scan.
      else paths[key] = last;
    }
    kept.delete(path);
    if (!paths[key]) delete paths[key];
    if (kept.size) previous[key] = [...kept];
  }
  // The switches stay even for a key that is gone, so a registry that is briefly unreadable cannot
  // turn recording back on for a folder the owner switched off.
  return { record: state.record, paths, previous };
}

/**
 * Every registered folder as { key, path, record, defaultOn, temporary, previous, error }. Switched-off
 * folders are included, because they still claim the sessions inside them. When folders.json cannot be
 * used, every folder is off with the error 'settings-unreadable', and the file is left alone.
 */
export function captureFolders({ locations = repoLocations(), denyRoots = TEMP_ROOTS, statePath = CAPTURE_FOLDERS_PATH, update = false } = {}) {
  const before = readState(statePath);
  const state = before && trackMoves(before, locations);
  if (state && update && JSON.stringify(state) !== JSON.stringify(before)) writeJsonAtomic(statePath, state, { mode: 0o600 });
  return locations.map(({ key, origin, override, path }) => {
    const defaultOn = origin === 'added' || (override ?? null) !== null;
    const temporary = Boolean(path) && denyRoots.some((root) => isInside(path, root));
    return {
      key,
      path: path ?? null,
      record: Boolean(state) && !temporary && (state.record[key] ?? defaultOn),
      defaultOn,
      temporary,
      previous: state?.previous[key] || [],
      error: state ? null : 'settings-unreadable',
    };
  });
}

/** Switch recording on or off for one folder. Returns the folder as captureFolders() reports it. */
export function setRecording(key, record, opts = {}) {
  if (typeof record !== 'boolean') throw new RepoSettingsError('record must be true or false');
  const { locations = repoLocations(), statePath = CAPTURE_FOLDERS_PATH } = opts;
  if (!locations.some((l) => l.key === key)) throw new RepoSettingsError(`no such repo: ${key}`, 404);
  const state = readState(statePath);
  if (!state) throw new RepoSettingsError('settings-unreadable: the recording settings file cannot be read, so it was not changed', 409);
  writeJsonAtomic(statePath, { ...state, record: { ...state.record, [key]: record } }, { mode: 0o600 });
  return captureFolders({ ...opts, locations, statePath }).find((f) => f.key === key);
}

/** The deepest folder holding `cwd`. Depth is measured on real paths, so a symlinked root cannot outrank a nested one. */
function deepest(cwd, entries) {
  let best = null;
  for (const { folder, path } of entries) {
    if (!path || !isInside(cwd, path)) continue;
    const depth = forms(path).at(-1).length;
    if (!best || depth > best.depth) best = { folder, depth };
  }
  return best?.folder ?? null;
}

/** Current paths first: a moved folder's old path counts only where no registered folder covers it. */
const owner = (cwd, folders) => deepest(cwd, folders.map((folder) => ({ folder, path: folder.path })))
  ?? deepest(cwd, folders.flatMap((folder) => folder.previous.map((path) => ({ folder, path }))));

/** The checkout a linked git worktree belongs to, or null when `cwd` is not in one. */
function worktreeSource(cwd) {
  for (let dir = realOrNull(cwd) ?? resolve(cwd); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    let stat = null;
    try { stat = statSync(dotGit); } catch { /* none here: keep walking up */ }
    if (stat) {
      if (!stat.isFile()) return null;
      let gitdir;
      try { gitdir = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)?.[1]; } catch { return null; }
      if (!gitdir) return null;
      const target = resolve(dir, gitdir);
      const at = target.replaceAll('\\', '/').indexOf('/.git/worktrees/');
      return at > 0 ? target.slice(0, at) : null;
    }
    if (dirname(dir) === dir) return null;
  }
}

/**
 * Decide a session from the directory it started in: { code, folder }, where `code` is 'match' (and
 * `folder` is the recording folder), 'unmatched', 'hub-run' or 'temporary' (and `folder` is null).
 * The result never carries the working directory. A subagent passes its parent's decision as `parent`
 * and gets that back; without one, its own cwd decides.
 */
export function matchFolder(cwd, folders, { denyRoots = TEMP_ROOTS, parent = null } = {}) {
  if (parent) return parent;
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return { code: 'unmatched', folder: null };
  const denied = deniedCode(cwd, denyRoots);
  if (denied) return { code: denied, folder: null };
  const source = worktreeSource(cwd);
  const sourceFolder = source && owner(source, folders);
  // A project switched off stays off in its worktrees, wherever they are.
  if (sourceFolder && !sourceFolder.record) return { code: 'unmatched', folder: null };
  const folder = owner(cwd, folders) ?? sourceFolder;
  return folder?.record ? { code: 'match', folder } : { code: 'unmatched', folder: null };
}

/** Where a recorded session's steps may run: every recording folder, and the directory it started in. */
export function allowedRoots(folders, startCwd) {
  const roots = folders.filter((f) => f.record).flatMap((f) => [f.path, ...f.previous]);
  return [...new Set([startCwd, ...roots].filter(Boolean).flatMap(forms))];
}

/** Changes whenever a session that matched no folder might now match one. Holds no readable path. */
export function foldersHash(folders) {
  const rows = folders.map((f) => [f.key, f.path, f.record, [...f.previous].sort()]);
  rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}
