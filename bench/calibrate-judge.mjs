/**
 * calibrate-judge.mjs — calibrate the LLM judge on each contract case that carries a `judge:` rubric.
 *
 *   node bench/calibrate-judge.mjs <skill> | --all   [--yes]
 *
 * PAID: two judge calls per case (the good sample must pass every criterion, the bad one must fail
 * at least one). Results are cached by rubric + samples + judge model, so re-running is free until
 * one of those changes. An uncalibrated judge's verdicts are reported as uncalibrated, never as a
 * score — the same rule as an uncalibrated test.
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../lib/paths.mjs';
import { discoverContract } from './lib/discover.mjs';
import { calibrateJudgeCase, judgeCalibrationStatus, judgeSettings } from '../lib/judge.mjs';
import { confirmCost, AbortedError } from './lib/confirm-cost.mjs';

const SKILLS = join(REPO_ROOT, '.ai-shared', 'skills');

async function main() {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const names = all ? readdirSync(SKILLS) : args.filter((a) => !a.startsWith('--'));
  if (!names.length) { console.error('usage: calibrate-judge.mjs <skill> | --all [--yes]'); process.exit(2); }
  const todo = [];
  for (const n of names) {
    const { contract } = discoverContract(join(SKILLS, n));
    for (const c of contract?.cases ?? []) if (c.judge?.length) todo.push({ skill: n, c, status: judgeCalibrationStatus(c) });
  }
  if (!todo.length) { console.log('no contract case carries a judge: rubric'); return; }
  const settings = judgeSettings();
  const pending = todo.filter((t) => t.status.status === 'unmeasured');
  for (const t of todo.filter((x) => x.status.status !== 'unmeasured')) console.log(`${t.skill}/${t.c.name}: ${t.status.status.toUpperCase()} (cached, ${settings.model})`);
  if (!pending.length) return;
  await confirmCost({ label: `judge calibration (${settings.provider} / ${settings.model})`, plannedTrials: pending.length * 2, harness: settings.provider, yes: args.includes('--yes') });
  for (const t of pending) {
    const r = await calibrateJudgeCase(t.c);
    console.log(`${t.skill}/${t.c.name}: ${r.calibrated ? 'CALIBRATED' : 'UNCALIBRATED'}${r.reasons.length ? ` — ${r.reasons.join('; ')}` : ''}`
      + (r.discriminating.length ? `\n  discriminating: ${r.discriminating.join(' | ')}` : ''));
  }
}

main().catch((e) => { console.error(e.message || e); process.exit(e instanceof AbortedError ? 130 : 1); });
