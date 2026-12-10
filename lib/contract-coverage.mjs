/**
 * contract-coverage.mjs — how far the library is from "every skill has a contract".
 *
 * The goal is full trajectory coverage: every skill that DOES something has an eval-contract.md
 * listing the commands that must run. This reports the gap, ordered by usage so the next contract to
 * write is the most-used one still missing. Read-only and free — no agent, no model.
 *
 * Buckets:
 *   covered      an eval-contract.md that parses AND calibrates.
 *   broken       an eval-contract.md that does NOT parse or calibrate (the guard test fails on it).
 *   needContract an action/plan skill with no contract yet — the work still to do.
 *   artifact     a skill evaluated only by a `.example.md` VALIDATION file (no contract yet).
 *   nonTestable  a pure reference skill (testable:false) with no commands to list.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SKILLS_DIR } from './paths.mjs';
import { skillRecords, mostUsed } from './skill-usage.mjs';
import { discoverContract } from '../bench/lib/discover.mjs';
import { calibrateContract } from '../bench/lib/contract.mjs';

export async function contractCoverage() {
  const { records } = await skillRecords();
  const covered = [];
  const broken = [];
  const needContract = [];
  const artifact = [];
  const nonTestable = [];

  for (const r of mostUsed(records)) {
    if (!r.present) continue;   // classified-but-removed skill — nothing on disk to cover
    const hasFile = existsSync(join(SKILLS_DIR, r.name, 'eval-contract.md'));

    if (hasFile) {
      const { contract, errors } = discoverContract(join(SKILLS_DIR, r.name));
      if (errors.length || !contract) { broken.push({ ...r, reason: errors[0] || 'no contract parsed' }); continue; }
      const cal = calibrateContract(contract);
      if (!cal.calibrated) { broken.push({ ...r, reason: `case(s) not calibrated: ${cal.cases.filter((c) => !c.calibrated).map((c) => c.name).join(', ')}` }); continue; }
      covered.push({ ...r, cases: cal.total });
      continue;
    }

    if (r.testable === false) nonTestable.push(r);
    else if (r.type === 'artifact') artifact.push(r);
    else if (r.type === 'action' || r.type === 'plan') needContract.push(r);
    else needContract.push(r);   // unknown/preference: still owes a trajectory, treat as needing one
  }

  return { covered, broken, needContract, artifact, nonTestable };
}
