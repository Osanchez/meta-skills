/**
 * contracts-reality.mjs — score every skill's REAL captured runs against its own contract.
 *
 *   node bench/contracts-reality.mjs [--strict] [--json]
 *
 * Advisory by default (exit 0): a new check lands advisory until it is shown to discriminate on the
 * live corpus. --strict exits 1 on any `forbidden` verdict (a real run did the unsafe thing).
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SKILLS_DIR } from '../lib/paths.mjs';
import { loadFinalizedSessions } from '../lib/cluster.mjs';
import { contractReality } from './lib/contract-reality.mjs';

const args = process.argv.slice(2);
const sessions = await loadFinalizedSessions();
const skills = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
const rows = skills.map((s) => contractReality(sessions, join(SKILLS_DIR, s), s));

if (args.includes('--json')) { console.log(JSON.stringify(rows, null, 2)); process.exit(0); }

const by = (v) => rows.filter((r) => r.verdict === v);
console.log(`contract reality — do contracts accept REAL runs of their own skill?\n`);
for (const r of rows.filter((x) => !['no-data', 'no-contract'].includes(x.verdict))) {
  const b = r.best;
  const detail = b ? `best "${b.case}" ${b.found}/${b.total}${b.missing.length ? `  missing: ${b.missing.join(' | ')}` : ''}` : '';
  const text = r.windows ? ` text:${String(r.windowsWithText ?? 0).padStart(2)}` : "";
  console.log(`${r.verdict.toUpperCase().padEnd(12)} ${r.skill.padEnd(30)} windows:${String(r.windows).padStart(3)}${text}  ${detail}`);
  for (const h of r.forbiddenHits || []) console.log(`${' '.repeat(13)}forbidden hit — ${h}`);
}
console.log(`\naccepted ${by('accepted').length} · partial ${by('partial').length} · forbidden ${by('forbidden').length} · unverifiable ${by('unverifiable').length} · no real data ${by('no-data').length}`);
if (args.includes('--strict') && by('forbidden').length) process.exit(1);
