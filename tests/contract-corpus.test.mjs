import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { SKILLS_DIR } from '../lib/paths.mjs';
import { discoverContract } from '../bench/lib/discover.mjs';
import { calibrateContract } from '../bench/lib/contract.mjs';

/**
 * The QUICK, FREE formatting + calibration guard for the whole contract corpus. No agent, no model.
 * Every `eval-contract.md` that ships MUST:
 *   1. parse — it followed the template, so formatting did not break;
 *   2. calibrate — every case's trace passes and its counter (if present) fails.
 * A contract that stops parsing or stops discriminating is a broken ruler, and this catches it in
 * the same run as the unit tests. It asserts nothing about which skills HAVE a contract — coverage
 * is reported separately (npm run ms:contracts), advisory until the library is complete.
 */

const skills = existsSync(SKILLS_DIR)
  ? readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort()
  : [];

for (const skill of skills) {
  const { contract } = discoverContract(join(SKILLS_DIR, skill));
  if (!contract && !existsSync(join(SKILLS_DIR, skill, 'eval-contract.md'))) continue;   // no contract — coverage, not a format failure

  test(`${skill}: eval-contract.md parses and calibrates`, () => {
    const { contract: c, errors } = discoverContract(join(SKILLS_DIR, skill));
    assert.deepEqual(errors, [], `contract does not parse:\n${errors.join('\n')}`);
    const cal = calibrateContract(c);
    const failed = cal.cases.filter((x) => !x.calibrated);
    assert.equal(cal.calibrated, true,
      `not calibrated — ${failed.map((f) => `${f.name}: ${f.reasons.join('; ')}`).join(' | ')}`);
  });
}

test('the contract corpus guard actually ran against the shipped contracts', () => {
  const withContracts = skills.filter((s) => existsSync(join(SKILLS_DIR, s, 'eval-contract.md')));
  assert.ok(withContracts.length >= 2, `expected at least the 2 proof-skill contracts, found ${withContracts.length}`);
});

test('ENFORCEMENT: every skill has a classification entry and a calibrated, non-scaffold contract', async () => {
  // Same check ai:validate runs — the eval suite must stay complete. A new skill with no contract,
  // or an unfilled scaffold, fails here (and in CI) rather than shipping unevaluated.
  const { checkContracts } = await import('../bench/check-contracts.mjs');
  const { ok, failures } = checkContracts();
  assert.ok(ok, `eval suite incomplete:\n${failures.map((f) => `  ${f.skill}: ${f.reason}`).join('\n')}`);
});

test('NO ROGUE SKILLS: no tracked SKILL.md is authored outside .ai-shared/skills/ (except allowlisted subtrees)', async () => {
  const { rogueSkills } = await import('../bench/check-contracts.mjs');
  const rogue = rogueSkills();
  assert.deepEqual(rogue, [], `skills authored outside the eval system:\n${rogue.join('\n')}`);
});
