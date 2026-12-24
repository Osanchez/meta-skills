/**
 * calibrate-judge.mjs — calibrate the LLM judge on each contract case that carries a `judge:` rubric.
 *
 *   node bench/calibrate-judge.mjs <skill> | --all   [--yes]
 *
 * PAID, or on your plan when the program on this Mac is selected: two judge calls per case (the good
 * sample must pass every criterion, the bad one must fail at least one). Results are cached by rubric +
 * samples + judge model, so re-running is free until one of those changes. An uncalibrated judge's
 * verdicts are reported as uncalibrated, never as a score — the same rule as an uncalibrated test.
 * A case whose call failed is not a result: it is not cached, it is counted at the end, and the exit
 * code is 1.
 */

import { LIVE_SKILLS_DIR } from '../lib/roots.mjs';
import { evalDir } from '../lib/skill-locator.mjs';
import { discoverContract, skillNames } from './lib/discover.mjs';
import { calibrateJudgeCase, judgeCalibrationStatus, judgeSettings } from '../lib/judge.mjs';
import { confirmCost, AbortedError } from './lib/confirm-cost.mjs';

async function main() {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const names = all ? skillNames(LIVE_SKILLS_DIR) : args.filter((a) => !a.startsWith('--'));
  if (!names.length) { console.error('usage: calibrate-judge.mjs <skill> | --all [--yes]'); process.exit(2); }
  const todo = [];
  for (const n of names) {
    const { contract } = discoverContract(evalDir(n, LIVE_SKILLS_DIR));
    for (const c of contract?.cases ?? []) if (c.judge?.length) todo.push({ skill: n, c, status: judgeCalibrationStatus(c) });
  }
  if (!todo.length) { console.log('no contract case carries a judge: rubric'); return; }
  const settings = judgeSettings();
  const pending = todo.filter((t) => t.status.status === 'unmeasured');
  for (const t of todo.filter((x) => x.status.status !== 'unmeasured')) console.log(`${t.skill}/${t.c.name}: ${t.status.status.toUpperCase()} (cached, ${settings.model})`);
  if (!pending.length) return;
  await confirmCost({ label: `judge calibration (${settings.provider} / ${settings.model})`, plannedTrials: pending.length * 2, harness: settings.provider, yes: args.includes('--yes') });
  let failed = 0;
  for (const t of pending) {
    const r = await calibrateJudgeCase(t.c);
    if (r.error) { failed++; console.log(`${t.skill}/${t.c.name}: ERROR — ${r.error}`); continue; }
    console.log(`${t.skill}/${t.c.name}: ${r.calibrated ? 'CALIBRATED' : 'UNCALIBRATED'}${r.reasons.length ? ` — ${r.reasons.join('; ')}` : ''}`
      + (r.discriminating.length ? `\n  discriminating: ${r.discriminating.join(' | ')}` : ''));
  }
  if (failed) {
    console.log(`\n${failed} of ${pending.length} case(s) failed: the judge could not be reached. Nothing was saved for them, so run this again to retry.`);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(e.message || e); process.exit(e instanceof AbortedError ? 130 : 1); });
