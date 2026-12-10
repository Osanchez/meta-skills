/**
 * migrate-gate-ids.mjs — rewrite stored candidate records to the named gate ids, then backfill.
 *
 * Two steps, both idempotent:
 *
 *   1. MIGRATE. Every `state/candidates/*.json` whose `gateResult` still carries a legacy id
 *      (`gate1.schema`, `gate4.*`, `gateT.tests`, …) or a legacy field (`gate4Score`) is rewritten
 *      through `normaliseCandidateGates`. The originals are copied to `state/backups/` first. Reads
 *      already normalise at load (candidates.mjs), so this changes what is ON DISK, not what any
 *      reader sees — it removes the dependency on the alias map for everything written before.
 *
 *   2. BACKFILL. A migrated record still only holds the gates that existed when it was gated, so an
 *      awaiting-review or approved candidate can be missing a gate a reader now expects (the
 *      contract gate). Those are re-gated from their staged package — free, deterministic, no model
 *      call, and it never changes a candidate's status, same as the scheduled `gate` job. Terminal
 *      records (failed, rejected, superseded, merged) are history: they keep the gates they were
 *      judged by, and are migrated but never re-gated.
 *
 * Session transcripts are NOT touched. Some mention old gate names because they captured this
 * work as text; that is evidence of what happened, not a stored id.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CANDIDATES_DIR, STATE_DIR } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { normaliseCandidateGates } from './gate-ids.mjs';

/** Statuses whose gate result is still live, so a missing gate is a real gap worth backfilling. */
const LIVE_STATUSES = new Set(['awaiting_review', 'approved']);

/** The gate every live candidate must carry after the rename; its absence is what backfill fixes. */
const REQUIRED_ROW_IDS = ['schema', 'references', 'forbidden-strings', 'tests', 'contract'];

export function missingGateRows(gateResult) {
  const have = new Set((gateResult?.rows ?? []).map((r) => r.id));
  return REQUIRED_ROW_IDS.filter((id) => !have.has(id));
}

/**
 * @param {object} opts
 * @param {boolean} [opts.dryRun]  report what would change, write nothing
 * @param {boolean} [opts.backfill=true]
 * @param {Function} [opts.reRunGates]  injectable for tests; defaults to gates.mjs reRunGatesForCandidate
 * @param {string} [opts.dir]  candidates dir (tests)
 * @param {string} [opts.backupDir]
 */
export async function migrateGateIds(opts = {}) {
  const dir = opts.dir ?? CANDIDATES_DIR;
  const dryRun = Boolean(opts.dryRun);
  const report = { scanned: 0, migrated: [], alreadyCurrent: 0, backedUpTo: null, backfilled: [], backfillSkipped: [] };
  if (!existsSync(dir)) return report;

  const files = readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  const toWrite = [];
  for (const name of files) {
    report.scanned += 1;
    const record = readJson(join(dir, name));
    if (!record) continue;
    const { candidate, changed } = normaliseCandidateGates(record);
    if (changed) toWrite.push({ name, candidate });
    else report.alreadyCurrent += 1;
  }

  if (toWrite.length && !dryRun) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = opts.backupDir ?? join(STATE_DIR, 'backups', `candidates-pre-gate-rename-${stamp}`);
    mkdirSync(backupDir, { recursive: true });
    for (const { name } of toWrite) copyFileSync(join(dir, name), join(backupDir, name));
    report.backedUpTo = backupDir;
    for (const { name, candidate } of toWrite) writeJsonAtomic(join(dir, name), candidate);
  }
  report.migrated = toWrite.map((w) => w.candidate.id ?? w.name);

  if (opts.backfill !== false) {
    const reRun = opts.reRunGates ?? (await import('./gates.mjs')).reRunGatesForCandidate;
    for (const name of files) {
      const record = normaliseCandidateGates(readJson(join(dir, name)) ?? {}).candidate;
      if (!record?.id || !LIVE_STATUSES.has(record.status)) continue;
      const missing = missingGateRows(record.gateResult);
      if (!missing.length) continue;
      if (dryRun) { report.backfilled.push({ id: record.id, missing, dryRun: true }); continue; }
      try {
        await reRun(record.id);
        report.backfilled.push({ id: record.id, missing });
      } catch (err) {
        // An approved candidate cannot be re-gated through the awaiting-review path; say so rather
        // than pretend it was filled.
        report.backfillSkipped.push({ id: record.id, missing, reason: err.message });
      }
    }
  }
  return report;
}
