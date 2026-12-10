/**
 * scaffold-contract.mjs — start a new skill's eval-contract.md from the template.
 *
 *   node bench/scaffold-contract.mjs <skill>
 *
 * Writes `.ai-shared/skills/<skill>/eval-contract.md` from starterContract(), with the skill name
 * filled in and the fill-in sentinels intact — so it is visibly UNFILLED (the enforcement gate and
 * the corpus guard both reject a scaffold until a human fills it). It does NOT edit the classification
 * catalog: `type`/`mutation` are reviewed judgement, so it PRINTS the exact line to add instead of
 * guessing it in.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SKILLS_DIR, METASKILLS_ROOT, SKILL_CLASSIFICATION_PATH } from '../lib/paths.mjs';
import { starterContract } from './lib/contract.mjs';

function main() {
  const [skill] = process.argv.slice(2);
  if (!skill) { console.error('usage: scaffold-contract.mjs <skill>'); process.exit(2); }

  const skillDir = join(SKILLS_DIR, skill);
  if (!existsSync(join(skillDir, 'SKILL.md'))) {
    console.error(`no such skill: ${skill} (expected ${join(skillDir, 'SKILL.md')})`);
    process.exit(2);
  }
  const dest = join(skillDir, 'eval-contract.md');
  if (existsSync(dest)) { console.error(`refusing to overwrite existing ${dest}`); process.exit(2); }

  mkdirSync(skillDir, { recursive: true });
  writeFileSync(dest, starterContract().replaceAll('<skill-name>', skill));
  console.log(`scaffolded ${dest} (UNFILLED — the gate rejects it until you fill it in)\n`);

  const cls = JSON.parse(readFileSync(SKILL_CLASSIFICATION_PATH, 'utf8'));
  if (!cls.skills[skill]) {
    console.log('classification: this skill is NOT in skill-classification.json. Add a line under "skills" (type/mutation are your judgement):');
    console.log(`    "${skill}":${' '.repeat(Math.max(1, 30 - skill.length))}{ "type": "action", "mutation": false, "testable": true },\n`);
  }

  console.log('next:');
  console.log(`  1. npm run ms:skill:trace ${skill}        # pull a real trajectory (or read the SKILL.md's prescribed commands)`);
  console.log(`  2. fill required/forbidden + trace/counter from the REAL commands (tool-agnostic; integrations, not gh)`);
  console.log(`  3. npm run ms:contract ${skill}           # iterate until CALIBRATED (all cases)`);
  console.log('  4. if the skill writes files, add a tests/<name>.example.md validation and: npm run ms:calibrate -- ' + skill + ' --test <case>');
  console.log('  See the write-skill-contract skill for the full procedure.');
}

main();
