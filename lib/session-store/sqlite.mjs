/**
 * session-store/sqlite.mjs — the local-but-indexed backend.
 *
 * Why this exists, measured rather than assumed: the `local` backend stores one JSON document per
 * session, and every read parses all of it. A session's metadata is ~20 small scalar fields, but
 * `steps[]` carries every `tool_input` and `tool_response` in full — median 41 KB, max 1.7 MB. So
 * listing sessions, which needs a title and a date, parsed 13 MB to render 35 one-line summaries:
 * 316 ms on `GET /api/sessions` at a trivial 35 records, growing linearly with work done.
 *
 * The fix is the schema, not the engine. Metadata and steps live in SEPARATE TABLES, so a list
 * query never touches a step body. See `docs/specs/metaskills-data-model.md` §4.
 *
 * `node:sqlite` is built into Node 22+, so this adds no dependency and — critically — no daemon.
 * "Clone it and run it" is the property that makes this tool adoptable, and it is why DynamoDB is
 * the wrong default even though that backend exists.
 *
 * Same async call shape as local.mjs and dynamodb.mjs, even though SQLite here is synchronous:
 * swapping backends must stay a config change, never a call-site change.
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { STATE_DIR } from '../paths.mjs';

export const DB_PATH = join(STATE_DIR, 'metaskills.db');

/**
 * Columns that live on the `sessions` row. Everything else on a record is either `steps` (its own
 * table) or an unrecognised field preserved verbatim in `extra` — see `rowToRecord`.
 *
 * Declared once and used for both directions, so a field cannot be written and then not read back.
 */
const SCALAR_FIELDS = [
  ['sessionId', 'session_id'],
  ['source', 'source'],
  ['repoName', 'repo_name'],
  ['startedAt', 'started_at'],
  ['endedAt', 'ended_at'],
  ['finalizedAt', 'finalized_at'],
  ['trigger', 'trigger_kind'],
  ['endReason', 'end_reason'],
  ['stepCount', 'step_count'],
  ['turnCount', 'turn_count'],
  ['prompt', 'prompt'],
  ['outcome', 'outcome'],
  ['title', 'title'],
  ['description', 'description'],
  ['ticket', 'ticket'],
  ['prNumber', 'pr_number'],
  ['prUrl', 'pr_url'],
  ['contextResolvedAt', 'context_resolved_at'],
];

// JSON-encoded on the row rather than given columns: structured, read whole, never filtered on.
const JSON_FIELDS = [['outcomeSignals', 'outcome_signals']];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id          TEXT PRIMARY KEY,
  source              TEXT,
  repo_name           TEXT,
  started_at          TEXT,
  ended_at            TEXT,
  finalized_at        TEXT,
  trigger_kind        TEXT,
  end_reason          TEXT,
  -- No NOT NULL / DEFAULT on any of these, deliberately. This backend REPLACES a JSON-file store
  -- that accepted any record shape, so anything it accepted must still save — a record with no
  -- turnCount threw a NOT NULL constraint error here while saving fine before (caught by the
  -- rescrub tests). A column DEFAULT does not help: the insert names every column, so a missing
  -- field binds an explicit NULL and the default never applies.
  -- Nor is coercing NULL to 0 or 'unknown' correct — that fabricates data the record did not carry,
  -- the same mistake as the prNumber coercion. Storage is faithful; defaults belong to the pipeline.
  step_count          INTEGER,
  turn_count          INTEGER,
  prompt              TEXT,
  outcome             TEXT,
  outcome_signals     TEXT,
  title               TEXT,
  description         TEXT,
  ticket              TEXT,
  -- Deliberately NO declared type. SQLite gives an undeclared column BLOB affinity, which stores
  -- the value exactly as given; INTEGER affinity would coerce the string "14487" that the existing
  -- records actually contain into the number 14487. That coercion is invisible, harmless-looking,
  -- and wrong: a storage migration must round-trip data unchanged, and normalising a type under
  -- cover of one is how a "successful" migration quietly alters data. Caught by compareBackends on
  -- its first real run against the 35 live sessions.
  pr_number,
  pr_url              TEXT,
  context_resolved_at TEXT,
  extra               TEXT
);
CREATE INDEX IF NOT EXISTS sessions_finalized_at ON sessions (finalized_at DESC);
CREATE INDEX IF NOT EXISTS sessions_outcome      ON sessions (outcome);
CREATE INDEX IF NOT EXISTS sessions_ticket       ON sessions (ticket);
CREATE INDEX IF NOT EXISTS sessions_repo         ON sessions (repo_name);

CREATE TABLE IF NOT EXISTS session_steps (
  session_id    TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  seq           INTEGER NOT NULL,
  body          TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
`;

let db = null;

/** Open (and migrate) the database. Cached per process — opening is cheap but not free. */
export function open(path = DB_PATH) {
  if (db) return db;
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  // WAL: readers do not block the writer. The web server reads while the scheduler writes, and the
  // default rollback journal makes those contend for no reason.
  db.exec('PRAGMA journal_mode = WAL;');
  // Enforced per-connection in SQLite, not stored in the schema — without this the CASCADE on
  // session_steps silently does nothing and deleting a session orphans its steps.
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

/** Close and forget the cached handle. Tests use this between temp databases. */
export function close() {
  if (db) { try { db.close(); } catch { /* already closed */ } }
  db = null;
}

function rowToRecord(row, steps) {
  const record = {};
  for (const [field, column] of SCALAR_FIELDS) {
    if (row[column] !== null && row[column] !== undefined) record[field] = row[column];
  }
  for (const [field, column] of JSON_FIELDS) {
    // NULL here is MEANINGFUL: `outcomeSignals` absent means the session was never labelled, which
    // the Review queue renders differently from labelled-but-inconclusive. Defaulting it to {} would
    // destroy that distinction, so absence is preserved as absence.
    if (row[column] != null) {
      try { record[field] = JSON.parse(row[column]); } catch { /* corrupt: treat as absent */ }
    }
  }
  // Any field the schema does not model is round-tripped verbatim, so an older or newer record
  // shape survives a write/read cycle instead of being silently truncated.
  if (row.extra) {
    try { Object.assign(record, JSON.parse(row.extra)); } catch { /* ignore */ }
  }
  record.steps = steps;
  return record;
}

export async function saveSession(record) {
  const conn = open();
  const known = new Set([...SCALAR_FIELDS.map(([f]) => f), ...JSON_FIELDS.map(([f]) => f), 'steps']);
  const extra = {};
  for (const [k, v] of Object.entries(record)) if (!known.has(k)) extra[k] = v;

  const columns = [...SCALAR_FIELDS.map(([, c]) => c), ...JSON_FIELDS.map(([, c]) => c), 'extra'];
  const values = [
    ...SCALAR_FIELDS.map(([f]) => record[f] ?? null),
    ...JSON_FIELDS.map(([f]) => (record[f] == null ? null : JSON.stringify(record[f]))),
    Object.keys(extra).length ? JSON.stringify(extra) : null,
  ];

  // One transaction: a session and its steps are one fact. A crash between them would leave a row
  // whose stepCount disagrees with the steps present, which reads as data rather than as damage.
  conn.exec('BEGIN IMMEDIATE');
  try {
    conn.prepare(
      `INSERT INTO sessions (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
       ON CONFLICT(session_id) DO UPDATE SET ${columns.filter((c) => c !== 'session_id').map((c) => `${c} = excluded.${c}`).join(', ')}`,
    ).run(...values.map(normalize));

    // Replace rather than merge: saveSession is a whole-record write everywhere it is called, so a
    // shorter steps array must shorten the stored one.
    conn.prepare('DELETE FROM session_steps WHERE session_id = ?').run(record.sessionId);
    const insert = conn.prepare('INSERT INTO session_steps (session_id, seq, body) VALUES (?, ?, ?)');
    (record.steps || []).forEach((step, i) => insert.run(record.sessionId, i, JSON.stringify(step)));
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

/** node:sqlite binds only null/number/bigint/string/Uint8Array — booleans and objects would throw. */
function normalize(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'bigint') return v;
  return JSON.stringify(v);
}

function stepsFor(conn, sessionId) {
  return conn.prepare('SELECT body FROM session_steps WHERE session_id = ? ORDER BY seq').all(sessionId)
    .map((r) => { try { return JSON.parse(r.body); } catch { return null; } })
    .filter((s) => s !== null);
}

export async function getSession(sessionId) {
  const conn = open();
  const row = conn.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
  if (!row) return null;
  return rowToRecord(row, stepsFor(conn, sessionId));
}

/**
 * `withSteps: false` is the whole point of this backend — it answers a list query without reading a
 * single step body. Callers that only need metadata (the sessions list, the metrics routes) should
 * pass it. The default stays `true` so this is a drop-in replacement for `local.mjs`, whose records
 * always carry steps; a default that silently dropped them would break `shapeKey()`, which reads
 * `steps[].tool_name`, and clustering would quietly stop working.
 */
export async function listSessions({ limit, withSteps = true } = {}) {
  const conn = open();
  const rows = conn.prepare(
    `SELECT * FROM sessions ORDER BY finalized_at DESC${limit ? ' LIMIT ?' : ''}`,
  ).all(...(limit ? [limit] : []));
  return rows.map((row) => rowToRecord(row, withSteps ? stepsFor(conn, row.session_id) : []));
}

export async function deleteSession(sessionId) {
  const conn = open();
  conn.exec('BEGIN IMMEDIATE');
  try {
    conn.prepare('DELETE FROM session_steps WHERE session_id = ?').run(sessionId);
    conn.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

export async function isFinalized(sessionId) {
  const conn = open();
  return !!conn.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sessionId);
}

/** Opening the database creates the schema, so provisioning is just that. */
export async function ensureReady() {
  open();
  return { created: true, path: DB_PATH };
}
