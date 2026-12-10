/**
 * session-store/index.mjs — the ONLY module callers import. Picks the backend from
 * config.storage.backend ("local" default, "sqlite", or "dynamodb") and hands it the relevant config
 * slice. Every call site (session.mjs, cluster.mjs, outcome.mjs, the metrics routes) goes
 * through this file and never imports local.mjs/dynamodb.mjs directly — swapping backends is
 * a config change, not a call-site change.
 *
 * Scope: FINALIZED session records only. The live capture spool (state/sessions/*.ndjson)
 * always stays local — it's ephemeral, single-process working state, not the durable "session
 * data" this abstraction exists to relocate.
 *
 * The dynamodb backend is imported LAZILY, and deliberately so. It pulls in the AWS SDK, and a
 * static import put that cost — and that dependency — on every path through this module,
 * including the PostToolUse capture hook that runs on every single tool call, for the default
 * `local` backend that never touches DynamoDB. Lazy means the default install needs no AWS SDK
 * present at all, so a pruned or offline install still captures sessions.
 */

import { getConfig } from '../config.mjs';
import * as localBackend from './local.mjs';

let dynamodbBackend = null;
let sqliteBackend = null;

/** The backends this module knows about. `local` is the default for anything unrecognised — an
 *  unknown backend name must not silently disable persistence. */
export const BACKENDS = ['local', 'sqlite', 'dynamodb'];

async function resolveBackend(config) {
  const name = config.storage?.backend;
  if (name === 'dynamodb') {
    // Cached after the first resolve — the import cost is paid once per process, not per call.
    dynamodbBackend ??= await import('./dynamodb.mjs');
    return dynamodbBackend;
  }
  if (name === 'sqlite') {
    // Lazy for the same reason as dynamodb, plus one of its own: importing node:sqlite emits an
    // ExperimentalWarning on Node 22, and a `local` install should not have to see it.
    if (!sqliteBackend) {
      sqliteBackend = await import('./sqlite.mjs');
      await adoptLocalSessions(sqliteBackend);
    }
    return sqliteBackend;
  }
  return localBackend;
}

/**
 * First-use adoption: if SQLite is selected but empty while JSON session files exist, import them.
 *
 * Without this, switching the default backend strands every existing install — their sessions sit
 * untouched on disk while the UI reports zero, which looks exactly like data loss even though
 * nothing was lost. Making the upgrade path silent-and-correct is the difference between a config
 * change and a support incident.
 *
 * Deliberately narrow: it runs only when the database has NO sessions at all, so it can never
 * overwrite newer SQLite state with stale files. Idempotent, keyed on sessionId. A failure here is
 * logged and swallowed — an import problem must not stop the store from working, because the files
 * are still there and `ms:db:migrate` can be run by hand.
 */
async function adoptLocalSessions(backend) {
  try {
    if ((await backend.listSessions({ limit: 1, withSteps: false })).length > 0) return;
    const { listSessions: listLocal } = await import('./local.mjs');
    const records = await listLocal();
    if (records.length === 0) return;
    const { logger } = await import('../log.mjs');
    let imported = 0;
    for (const record of records) {
      if (!record?.sessionId) continue;
      try { await backend.saveSession(record); imported += 1; } catch { /* reported in the total */ }
    }
    logger.info('sessions.adopted', {
      imported, found: records.length, db: backend.DB_PATH,
      note: 'first use of the sqlite backend — JSON files left in place',
    });
  } catch (err) {
    try {
      const { logger } = await import('../log.mjs');
      logger.error('sessions.adopt-failed', { error: err, hint: 'run npm run ms:db:migrate' });
    } catch { /* logging must never break the store */ }
  }
}

export async function saveSession(record, opts = {}) {
  const config = opts.config ?? getConfig();
  return (await resolveBackend(config)).saveSession(record, config.storage.dynamodb);
}

export async function getSession(sessionId, opts = {}) {
  const config = opts.config ?? getConfig();
  return (await resolveBackend(config)).getSession(sessionId, config.storage.dynamodb);
}

export async function listSessions(listOpts = {}, opts = {}) {
  const config = opts.config ?? getConfig();
  return (await resolveBackend(config)).listSessions(listOpts, config.storage.dynamodb);
}

export async function deleteSession(sessionId, opts = {}) {
  const config = opts.config ?? getConfig();
  return (await resolveBackend(config)).deleteSession(sessionId, config.storage.dynamodb);
}

export async function isFinalized(sessionId, opts = {}) {
  const config = opts.config ?? getConfig();
  return (await resolveBackend(config)).isFinalized(sessionId, config.storage.dynamodb);
}

/** Provisioning step (e.g. create the DynamoDB table) — call explicitly (`ms:db:setup`), not
 *  implicitly on every save. No-op for the local backend. */
export async function ensureReady(opts = {}) {
  const config = opts.config ?? getConfig();
  return (await resolveBackend(config)).ensureReady(config.storage.dynamodb);
}

export function currentBackendName(opts = {}) {
  const config = opts.config ?? getConfig();
  const name = config.storage?.backend;
  return BACKENDS.includes(name) ? name : 'local';
}
