/**
 * calibrate-contract.mjs — prove a skill's single-file eval contract discriminates good from bad.
 *
 *   node bench/calibrate-contract.mjs <skill> [--json]
 *
 * Free and deterministic: no agent, no model. Each case's `trace` must pass and its `counter` (if
 * present) must fail, scored through the same trajectory scorer that grades a live run.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { evalDir } from '../lib/skill-locator.mjs';
import { parseContract, calibrateContract, contractHash } from './lib/contract.mjs';

function main() {
  const [skill, ...rest] = process.argv.slice(2);
  if (!skill) { console.error('usage: calibrate-contract.mjs <skill> [--json]'); process.exit(2); }
  const path = join(evalDir(skill), 'eval-contract.md');
  if (!existsSync(path)) { console.error(`no contract: ${path}`); process.exit(2); }

  const { contract, errors } = parseContract(readFileSync(path, 'utf8'), { path });
  if (errors.length) { console.error(`contract does not parse:\n${errors.join('\n')}`); process.exit(1); }

  const cal = calibrateContract(contract);
  if (rest.includes('--json')) { console.log(JSON.stringify({ ...cal, hash: contractHash(contract) }, null, 2)); return; }

  console.log(`${skill}  [${contract.type}, mutation=${contract.mutation}]  hash=${contractHash(contract)}`);
  console.log(`${cal.calibrated ? 'CALIBRATED' : 'NOT CALIBRATED'}  (${cal.cases.filter((c) => c.calibrated).length}/${cal.total} cases)`);
  for (const c of cal.cases) {
    const flag = c.calibrated ? 'ok  ' : 'FAIL';
    const neg = c.negativeChecked ? 'counter fails' : 'no counter (discrimination unverified)';
    console.log(`  ${flag} ${c.name} [${c.trigger}] — ${neg}`);
    for (const r of c.reasons) console.log(`         ${r}`);
    if (c.deadChecks.length) console.log(`         dead checks: ${c.deadChecks.join('; ')}`);
  }
  const b = cal.triggerBoundary;
  console.log(`trigger boundary: ${b.should_fire} should-fire, ${b.must_not_fire} must-not-fire prompts — DOCUMENTED, not statically verified — measured live by bench/run-contract-lift.mjs (this skill alone) and bench/run-routing.mjs (whole library).`);
  if (!cal.calibrated) process.exitCode = 1;
}

main();
