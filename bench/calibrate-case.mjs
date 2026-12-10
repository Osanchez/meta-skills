/**
 * calibrate-case.mjs — prove a skill's tests discriminate, before spending agent runs on them.
 *
 *   node bench/calibrate-case.mjs <skill> [--test <name>] [--json]
 *   node bench/calibrate-case.mjs --all
 *
 * Deterministic and free: no agent, no model, no worktree. It scores each test's positive and
 * negative fixtures through the same scoreTest() that grades live runs and reports whether the
 * case can tell them apart. Exit 1 when any selected test is UNCALIBRATED, so it can gate CI.
 */

import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, PROBES_DIR } from '../lib/paths.mjs';
import { discoverSkillTestsFor, discoverProbes } from './lib/discover.mjs';
import { calibrateSpecInSkill } from './lib/calibrate.mjs';

const SKILLS_DIR = join(REPO_ROOT, '.ai-shared', 'skills');

function calibrateSkill(skill) {
  const skillDir = join(SKILLS_DIR, skill);
  const { specs, errors } = discoverSkillTestsFor(skillDir);
  if (errors.length) throw new Error(`test files do not parse:\n${errors.join('\n')}`);
  return { skill, results: specs.map((s) => calibrateSpecInSkill(s, skillDir)) };
}

/**
 * The shared probe pool calibrates exactly like a skill's tests, and MUST — a probe is the control
 * arm of every regression run, so a probe that cannot tell a good answer from a bad one silently
 * reports "no regression" for the whole library. It is reported under the reserved name `probes`
 * rather than any skill's, because it belongs to none.
 */
function calibrateProbes() {
  const { specs, errors } = discoverProbes(PROBES_DIR);
  if (errors.length) throw new Error(`probe files do not parse:\n${errors.join('\n')}`);
  return { skill: 'probes', results: specs.map((s) => calibrateSpecInSkill(s, PROBES_DIR)) };
}

function report(skill, results, testFilter) {
  const rows = testFilter ? results.filter((r) => r.test === testFilter) : results;
  if (!rows.length) { console.log(`${skill}: no tests`); return true; }
  let ok = true;
  for (const r of rows) {
    const verdict = r.calibrated ? 'CALIBRATED' : 'UNCALIBRATED';
    console.log(`\n${skill}/${r.test}  [${r.kind}]  ${verdict}`);
    console.log(`  positive: ${r.positive ? r.positive.status : 'ABSENT'}`
      + `   negative: ${r.negative ? r.negative.status : 'none (positive-only)'}`
      + (r.negativeChecked
        ? `   discriminating checks: ${r.discriminatingChecks}/${r.totalChecks}`
        : `   discrimination: not checked (no negative fixture)`));
    for (const reason of r.reasons) console.log(`  ✗ ${reason}`);
    if (r.deadChecks.length) {
      console.log('  DEAD CHECKS — a known-good result does not satisfy these, so no agent can:');
      for (const d of r.deadChecks) console.log(`    · ${d}`);
    }
    const inert = r.checkRows.filter((c) => c.positive && c.negative);
    if (inert.length) {
      console.log('  not exercised by the negative fixture (advisory — one negative cannot cover all):');
      for (const c of inert) console.log(`    · ${c.name}`);
    }
    if (!r.calibrated) ok = false;
  }
  return ok;
}

function main() {
  const argv = process.argv.slice(2);
  const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
  const all = argv.includes('--all');
  const asJson = argv.includes('--json');
  const skill = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--test');
  if (!all && !skill) { console.error('usage: calibrate-case.mjs <skill> [--test <name>] | --all'); process.exit(2); }

  // --all covers only skills that HAVE tests. A skill with no tests is not uncalibrated, it is
  // untested, and conflating the two would let "nobody wrote a test" read as "the test is broken".
  const skills = all
    ? readdirSync(SKILLS_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(SKILLS_DIR, d.name, 'tests')))
        .map((d) => d.name).sort()
    : (skill === 'probes' ? [] : [skill]);

  // --all means the whole corpus, and the probe pool is part of it. Leaving probes out of --all
  // would be the same class of gap this move was made to close: a control task nobody checks.
  const out = skills.map((s) => calibrateSkill(s));
  if (all || skill === 'probes') {
    const probes = calibrateProbes();
    if (probes.results.length) out.push(probes);
  }
  if (asJson) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }

  let ok = true;
  for (const { skill: s, results } of out) if (!report(s, results, flag('--test'))) ok = false;
  const flat = out.flatMap((o) => o.results);
  console.log(`\n${flat.filter((r) => r.calibrated).length}/${flat.length} test(s) calibrated`);
  if (!ok) console.log('\nAn UNCALIBRATED test must never have its lift reported as a number.');
  process.exit(ok ? 0 : 1);
}

main();
