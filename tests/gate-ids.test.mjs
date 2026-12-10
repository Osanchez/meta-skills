import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normaliseGateId, normaliseGateResult, normaliseCandidateGates } from '../lib/gate-ids.mjs';
import { migrateGateIds, missingGateRows } from '../lib/migrate-gate-ids.mjs';
import { groupRows } from '../lib/remediation.mjs';

const LEGACY = {
  gate4Score: 90,
  passingScore: 85,
  rows: [
    { id: 'gate1.schema', label: 'Gate 1 — schema (SKILL.md present)', pass: true },
    { id: 'gateR.references-resolve', label: 'Gate R — every referenced file exists', pass: true },
    { id: 'gateF.forbidden-strings', label: 'Gate F — no retired vocabulary', pass: true },
    { id: 'gateT.tests', label: 'Gate T — ships a test', pass: false },
    { id: 'gateC.contract', label: 'Gate C — ships a contract', pass: false },
    { id: 'gate4.desc.length', label: 'Gate 4 — description length', pass: true },
    { id: 'gateD.duplicate', label: 'Gate D — duplicate', pass: true },
    { id: 'advisory.safety', label: 'safety', pass: true },
  ],
};

test('every legacy gate id maps to the name of what it checks; unknown ids pass through', () => {
  assert.equal(normaliseGateId('gate1.schema'), 'schema');
  assert.equal(normaliseGateId('gateR.references-resolve'), 'references');
  assert.equal(normaliseGateId('gateF.forbidden-strings'), 'forbidden-strings');
  assert.equal(normaliseGateId('gateT.tests'), 'tests');
  assert.equal(normaliseGateId('gateC.contract'), 'contract');
  assert.equal(normaliseGateId('gateD.duplicate'), 'duplicate');
  assert.equal(normaliseGateId('gate4.meta.tags'), 'structure.meta.tags');
  assert.equal(normaliseGateId('advisory.rubric'), 'advisory.rubric');
  assert.equal(normaliseGateId('schema'), 'schema');
});

test('a legacy gate result reads with current ids, labels and score field; a current one is returned as-is', () => {
  const n = normaliseGateResult(LEGACY);
  assert.equal(n.structureScore, 90);
  assert.ok(!('gate4Score' in n));
  assert.deepEqual(n.rows.map((r) => r.id), ['schema', 'references', 'forbidden-strings', 'tests', 'contract', 'structure.desc.length', 'duplicate', 'advisory.safety']);
  assert.equal(n.rows[0].label, 'Schema — schema (SKILL.md present)');
  assert.equal(n.rows[5].label, 'Structure — description length');
  assert.equal(normaliseGateResult(n), n, 'already current: same object, nothing to write');
});

test('the review page groups every renamed row — none falls to ungrouped', () => {
  const { groups, ungrouped } = groupRows(normaliseGateResult(LEGACY).rows.filter((r) => r.id !== 'duplicate'));
  assert.deepEqual(ungrouped, []);
  const schema = groups.find((g) => g.id === 'schema').rows.map((r) => r.id);
  assert.deepEqual(schema, ['schema', 'references', 'forbidden-strings', 'tests', 'contract'], 'the contract gate sits with the integrity gates');
  assert.deepEqual(groups.find((g) => g.id === 'structure').rows.map((r) => r.id), ['structure.desc.length']);
});

test('migration rewrites legacy records, backs them up, is idempotent, and backfills only live candidates', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gate-mig-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'candidates');
  const backupDir = join(root, 'backup');
  mkdirSync(dir);
  const write = (id, status, gateResult) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, status, gateResult }));
  write('live', 'awaiting_review', { ...LEGACY, rows: LEGACY.rows.filter((r) => r.id !== 'gateC.contract') });
  write('history', 'failed', LEGACY);
  write('ungated', 'failed', null);

  const regated = [];
  const reRunGates = async (id) => { regated.push(id); };
  const r1 = await migrateGateIds({ dir, backupDir, reRunGates });
  assert.deepEqual(r1.migrated.sort(), ['history', 'live']);
  assert.equal(r1.alreadyCurrent, 1);
  assert.deepEqual(readdirSync(backupDir).sort(), ['history.json', 'live.json'], 'originals kept');
  assert.match(readFileSync(join(backupDir, 'live.json'), 'utf8'), /gate1\.schema/, 'the backup is the ORIGINAL');
  assert.doesNotMatch(readFileSync(join(dir, 'live.json'), 'utf8'), /gate1\.schema|gate4Score/);
  assert.deepEqual(regated, ['live'], 'only the live candidate missing the contract gate is re-gated; history is not');
  assert.deepEqual(r1.backfilled.map((b) => b.missing), [['contract']]);

  const r2 = await migrateGateIds({ dir, backupDir: join(root, 'backup2'), reRunGates: async () => {} , backfill: false });
  assert.deepEqual(r2.migrated, [], 'a second run finds nothing to migrate');
  assert.equal(r2.backedUpTo, null);
});

test('dry run writes nothing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gate-dry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'candidates');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ id: 'a', status: 'failed', gateResult: LEGACY }));
  const r = await migrateGateIds({ dir, dryRun: true, backfill: false });
  assert.deepEqual(r.migrated, ['a']);
  assert.match(readFileSync(join(dir, 'a.json'), 'utf8'), /gate1\.schema/);
});

test('candidate reads normalise a legacy record without writing it', () => {
  const { candidate, changed } = normaliseCandidateGates({ id: 'x', gateResult: LEGACY });
  assert.equal(changed, true);
  assert.equal(candidate.gateResult.rows[3].id, 'tests');
  assert.deepEqual(missingGateRows(candidate.gateResult), []);
});
