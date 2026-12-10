/**
 * session-store/local.mjs — the default backend: finalized session records as JSON files
 * under state/sessions/finalized/, same layout the pipeline has always used. Async (fs/promises)
 * so this backend has the exact same call shape as session-store/dynamodb.mjs — swapping
 * backends is a config change, not a code change at any call site.
 */

import { mkdir, readdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { SESSIONS_FINALIZED_DIR, sessionFinalizedPath } from '../paths.mjs';

export async function saveSession(record) {
  const path = sessionFinalizedPath(record.sessionId);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  await writeFile(tmp, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, path);
}

export async function getSession(sessionId) {
  const path = sessionFinalizedPath(sessionId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

export async function listSessions({ limit } = {}) {
  if (!existsSync(SESSIONS_FINALIZED_DIR)) return [];
  const entries = await readdir(SESSIONS_FINALIZED_DIR, { withFileTypes: true });
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      records.push(JSON.parse(await readFile(join(SESSIONS_FINALIZED_DIR, entry.name), 'utf8')));
    } catch {
      // a partial write from a killed process, not a fatal error — skip it
    }
    if (limit && records.length >= limit) break;
  }
  return records;
}

export async function deleteSession(sessionId) {
  try {
    await unlink(sessionFinalizedPath(sessionId));
  } catch {
    // already gone
  }
}

export async function isFinalized(sessionId) {
  return existsSync(sessionFinalizedPath(sessionId));
}

// No table/collection to provision for the filesystem backend.
export async function ensureReady() {}
