#!/usr/bin/env node
/**
 * backfill-harness.mjs — stamp `harness` onto Tier-3 runs written before the stamp existed.
 *
 * Why this is a FACT and not a guess: the pluggable evaluation harness (bench/lib/eval-harness.mjs,
 * commit 92294f1, 2026-08-22T20:54Z) is what introduced both the `harness` field and the second
 * harness. Before it, the evaluator was the literal string 'claude' with no way to change it — see
 * the header of eval-harness.mjs. So every run that predates it ran on claude-code by construction,
 * and reading those as "harness unknown" understates what is known.
 *
 * The rule is therefore narrow, and refuses outside it: a run WITHOUT a stamp whose timestamp is
 * BEFORE the cutoff is stamped claude-code and marked `harnessSource: 'backfilled'` so the record
 * says how it knows; a run without a stamp AFTER the cutoff is reported and left alone, because
 * after that date either harness could have produced it and only the runner could have said which.
 *
 * Touches bench/results/** /verification.json and .ai-shared/metaskills/state/skill-evals.jsonl
 * (session and trial rows). Idempotent; dry run unless --write.
 */
import { readdirSync, readFileSync, writeFileSync, statSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, SKILL_EVAL_LOG_PATH, BENCH_RESULTS_DIR } from '../lib/paths.mjs';

/** The commit that introduced the stamp. Nothing before it could have run on anything but Claude. */
export const HARNESS_STAMP_CUTOFF = '2026-08-22T20:54:14Z';
export const BACKFILL_SOURCE = 'backfilled: predates the harness stamp (92294f1, 2026-08-22); the evaluator was hard-coded to claude-code until then';

const cutoffMs = Date.parse(HARNESS_STAMP_CUTOFF);

/** evalIds embed their ISO start with ':' and '.' replaced by '-': lift-x-2026-08-22T15-03-22-537Z */
export function evalIdTime(evalId) {
  const m = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(evalId || '');
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : null;
}

export function decide(record, fallbackMs) {
  if (record.harness) return { action: 'keep' };
  const t = evalIdTime(record.evalId) ?? Date.parse(record.ts ?? '') ?? null;
  const when = Number.isFinite(t) ? t : fallbackMs;
  if (when == null) return { action: 'refuse', why: 'no timestamp to place it against the cutoff' };
  if (when >= cutoffMs) return { action: 'refuse', why: `ran after the stamp existed (${new Date(when).toISOString()}) — only the runner could say which harness` };
  return { action: 'stamp', harness: 'claude-code' };
}

function* verificationFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* verificationFiles(p);
    else if (name === 'verification.json') yield p;
  }
}

function main() {
const write = process.argv.includes('--write');
const tally = { stamped: 0, kept: 0, refused: [] };

const resultsRoot = BENCH_RESULTS_DIR;
if (existsSync(resultsRoot)) {
  for (const file of verificationFiles(resultsRoot)) {
    let d;
    try { d = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    const v = decide(d, statSync(file).mtimeMs);
    if (v.action === 'keep') { tally.kept += 1; continue; }
    if (v.action === 'refuse') { tally.refused.push(`${file}: ${v.why}`); continue; }
    tally.stamped += 1;
    if (write) writeFileSync(file, JSON.stringify({ ...d, harness: v.harness, harnessSource: BACKFILL_SOURCE }, null, 2) + '\n');
  }
}

if (existsSync(SKILL_EVAL_LOG_PATH)) {
  const lines = readFileSync(SKILL_EVAL_LOG_PATH, 'utf8').split('\n');
  let changed = 0;
  const out = lines.map((line) => {
    if (!line.trim()) return line;
    let r;
    try { r = JSON.parse(line); } catch { return line; }
    if (r.event !== 'session' && r.event !== 'trial') return line;
    const v = decide(r, null);
    if (v.action === 'keep') { tally.kept += 1; return line; }
    if (v.action === 'refuse') { tally.refused.push(`${r.event} ${r.evalId}: ${v.why}`); return line; }
    tally.stamped += 1; changed += 1;
    return JSON.stringify({ ...r, harness: v.harness, harnessSource: BACKFILL_SOURCE });
  });
  if (write && changed) {
    const tmp = `${SKILL_EVAL_LOG_PATH}.tmp`;
    writeFileSync(tmp, out.join('\n'));
    renameSync(tmp, SKILL_EVAL_LOG_PATH);
  }
}

console.log(`${write ? 'wrote' : 'would stamp'} ${tally.stamped} record(s) as claude-code · ${tally.kept} already stamped`);
if (tally.refused.length) {
  console.log(`refused ${tally.refused.length} — genuinely unknown, left untouched:`);
  for (const r of tally.refused) console.log(`  ${r}`);
}
if (!write) console.log('dry run — re-run with --write to apply');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
