/**
 * store.mjs — the ONLY writer of state/. Every write is atomic (tmp file + rename) so a killed
 * hook or crashed job never leaves a half-written JSON file for a reader to trip over.
 */

import {
  mkdirSync, writeFileSync, renameSync, appendFileSync, readFileSync,
  existsSync, readdirSync, chmodSync, unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

function ensureDirFor(path) {
  mkdirSync(dirname(path), { recursive: true });
}

/** Write JSON atomically: write to a sibling tmp file, then rename over the target. */
export function writeJsonAtomic(path, data, { mode } = {}) {
  ensureDirFor(path);
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/** Append one line (string or object, serialized as JSON) to a file. Not atomic across
 *  concurrent appenders on its own — callers that need that guarantee take a lock (see locks.mjs). */
export function appendLine(path, line, { mode } = {}) {
  ensureDirFor(path);
  const isNew = !existsSync(path);
  const text = typeof line === 'string' ? line : JSON.stringify(line);
  appendFileSync(path, text + '\n', 'utf8');
  if (isNew && mode !== undefined) chmodSync(path, mode);
}

/** Write arbitrary text atomically (tmp file + rename) — for staged skill package files
 *  (SKILL.md, assets/*, references/*), which aren't JSON. */
export function writeTextAtomic(path, text, { mode } = {}) {
  ensureDirFor(path);
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, text, 'utf8');
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

export function readJson(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Read a newline-delimited JSON file. Malformed lines are skipped, not thrown. */
export function readNdjson(path) {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip malformed line — a partial write from a killed process, not a fatal error
    }
  }
  return out;
}

export function readText(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  return readFileSync(path, 'utf8');
}

export function listDir(path) {
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true });
}

export function exists(path) {
  return existsSync(path);
}

export function removeFile(path) {
  if (existsSync(path)) unlinkSync(path);
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

export { join };
