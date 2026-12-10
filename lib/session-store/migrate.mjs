/**
 * session-store/migrate.mjs — move finalized sessions from the `local` file backend into `sqlite`,
 * and PROVE the two agree before anything switches over.
 *
 * The proof is the point. `docs/specs/metaskills-data-model.md` §6 step 3 makes the comparison
 * mandatory for a specific reason: this codebase has a documented history of silent no-ops that
 * produce confident, wrong results, and "the new store returns fewer rows" is exactly that shape.
 * A migration that reported success while dropping records would look identical to one that worked.
 *
 * Nothing here deletes. The JSON files stay on disk after import, so a bad switch is reverted by
 * changing one config value back.
 */

import * as localBackend from './local.mjs';
import * as sqliteBackend from './sqlite.mjs';

/**
 * Copy every finalized session into SQLite. Idempotent — keyed on `sessionId`, so re-running
 * updates rather than duplicating, and an interrupted run is resumed by running it again.
 */
export async function importLocalToSqlite({ log = () => {} } = {}) {
  const records = await localBackend.listSessions();
  let imported = 0;
  const failures = [];
  for (const record of records) {
    if (!record?.sessionId) {
      // A record with no id cannot be keyed, so it cannot be imported OR reported by id. Count it
      // rather than skipping silently — an unexplained count mismatch later is worse.
      failures.push({ sessionId: null, error: 'record has no sessionId' });
      continue;
    }
    try {
      await sqliteBackend.saveSession(record);
      imported += 1;
    } catch (err) {
      failures.push({ sessionId: record.sessionId, error: err.message });
    }
  }
  log(`imported ${imported}/${records.length} session(s) into ${sqliteBackend.DB_PATH}`);
  for (const f of failures) log(`  FAILED ${f.sessionId}: ${f.error}`);
  return { total: records.length, imported, failures };
}

/** Fields compared per session. `steps` is compared by length and by the tool-name sequence rather
 *  than deep-equality: those are what `shapeKey()` actually consumes, and a byte-level diff on
 *  megabytes of tool output would report noise as breakage. */
const COMPARED = [
  'sessionId', 'source', 'repoName', 'startedAt', 'endedAt', 'finalizedAt', 'trigger', 'endReason',
  'stepCount', 'turnCount', 'prompt', 'outcome', 'title', 'description', 'ticket', 'prNumber',
  'prUrl', 'contextResolvedAt',
];

function diffRecord(a, b) {
  const diffs = [];
  for (const field of COMPARED) {
    const x = a?.[field] ?? null;
    const y = b?.[field] ?? null;
    if (JSON.stringify(x) !== JSON.stringify(y)) diffs.push({ field, local: x, sqlite: y });
  }
  // Absence is meaningful here — `outcomeSignals: null` means never labelled, and a backend that
  // turned that into `{}` would break the Review queue's unlabelled/inconclusive split.
  const sigA = a?.outcomeSignals ?? null;
  const sigB = b?.outcomeSignals ?? null;
  if (JSON.stringify(sigA) !== JSON.stringify(sigB)) {
    diffs.push({ field: 'outcomeSignals', local: sigA, sqlite: sigB });
  }
  const toolsA = (a?.steps || []).map((s) => s.tool_name ?? null);
  const toolsB = (b?.steps || []).map((s) => s.tool_name ?? null);
  if (toolsA.length !== toolsB.length) {
    diffs.push({ field: 'steps.length', local: toolsA.length, sqlite: toolsB.length });
  } else if (JSON.stringify(toolsA) !== JSON.stringify(toolsB)) {
    diffs.push({ field: 'steps.tool_name[]', local: 'differs', sqlite: 'differs' });
  }
  return diffs;
}

/**
 * Read the same data from both backends and report every disagreement.
 *
 * `ok: true` requires: same record count, same id set, and zero per-record diffs. Anything else
 * reports `ok: false` with the specifics — never a summary that could be mistaken for a pass.
 */
export async function compareBackends({ log = () => {} } = {}) {
  const localRecords = await localBackend.listSessions();
  const sqliteRecords = await sqliteBackend.listSessions();

  const localById = new Map(localRecords.filter((r) => r?.sessionId).map((r) => [r.sessionId, r]));
  const sqliteById = new Map(sqliteRecords.filter((r) => r?.sessionId).map((r) => [r.sessionId, r]));

  const missingInSqlite = [...localById.keys()].filter((id) => !sqliteById.has(id));
  const extraInSqlite = [...sqliteById.keys()].filter((id) => !localById.has(id));

  const mismatched = [];
  for (const [id, localRecord] of localById) {
    const other = sqliteById.get(id);
    if (!other) continue; // already reported as missing
    const diffs = diffRecord(localRecord, other);
    if (diffs.length) mismatched.push({ sessionId: id, diffs });
  }

  const ok = missingInSqlite.length === 0 && extraInSqlite.length === 0 && mismatched.length === 0;

  log(`local: ${localById.size} session(s) · sqlite: ${sqliteById.size} session(s)`);
  if (missingInSqlite.length) log(`  MISSING from sqlite (${missingInSqlite.length}): ${missingInSqlite.join(', ')}`);
  if (extraInSqlite.length) log(`  EXTRA in sqlite (${extraInSqlite.length}): ${extraInSqlite.join(', ')}`);
  for (const m of mismatched) {
    log(`  MISMATCH ${m.sessionId}:`);
    for (const d of m.diffs) log(`    ${d.field}: local=${JSON.stringify(d.local)} sqlite=${JSON.stringify(d.sqlite)}`);
  }
  log(ok ? 'backends agree' : 'BACKENDS DISAGREE — do not switch the default');

  return {
    ok,
    localCount: localById.size,
    sqliteCount: sqliteById.size,
    missingInSqlite,
    extraInSqlite,
    mismatched,
  };
}
