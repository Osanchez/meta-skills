/**
 * symbol-kinds.mjs — does the symbol-kind facet discriminate, and where must the library grow?
 *
 *   npm run ms:symbols
 *
 * Free and deterministic: no agent, no model, no worktree.
 *
 * This is BOTH the measurement and the growth backlog, deliberately in one command. A coverage
 * number nobody sees beside its AUC invites "classify more things" as an end in itself, and more
 * coverage is not automatically better — a kind that matches most of the corpus carries no
 * information, exactly as `devtools-tooling` did on 38% of windows while making `area`
 * ANTI-predictive at AUC 0.354.
 *
 * Nothing here is wired into `similarity()`. It reports, and the standing rule in this repo is that
 * a check proves it discriminates against the live corpus before it is allowed to block anything.
 */

import { loadMotifCorpus } from '../lib/motif-worklist.mjs';
import { loadLabels } from '../lib/motif-labels.mjs';
import { aucOf } from '../lib/label-metrics.mjs';
import {
  loadKinds, classifyCorpus, proposeKinds, windowSymbolKinds, BOILERPLATE_SHARE,
} from '../lib/symbol-kind.mjs';

const pct = (x) => `${(100 * x).toFixed(0)}%`;
const bar = (x, w = 18) => '█'.repeat(Math.round(x * w)).padEnd(w, '·');

const kinds = loadKinds();
const { motifs, sessions, index } = await loadMotifCorpus();
const report = classifyCorpus(motifs, sessions, kinds);

console.log(`SYMBOL KINDS — ${kinds.length} rule(s) over ${report.total} captured edit(s)\n`);
console.log(`coverage ${bar(report.coverage)} ${pct(report.coverage)} (${report.classified}/${report.total})\n`);

console.log('kinds that fired:');
if (!report.kinds.length) console.log('  none');
for (const k of report.kinds) {
  const flags = [k.boilerplate ? `BOILERPLATE >${pct(BOILERPLATE_SHARE)}` : '', k.singleton ? 'SINGLETON' : '']
    .filter(Boolean).join(' · ');
  console.log(`  ${k.id.padEnd(20)} ${String(k.edits).padStart(4)} edit(s) · ${k.sessions} session(s)`
    + ` · ${pct(k.share)} of classified${flags ? `  ← ${flags}` : ''}`);
}
const declared = new Set(kinds.map((k) => k.id));
const fired = new Set(report.kinds.map((k) => k.id));
const silent = [...declared].filter((id) => !fired.has(id));
if (silent.length) {
  console.log(`\n  declared but NEVER fired: ${silent.join(', ')}`);
  console.log('  A rule that never fires is a hypothesis, not coverage. Kept so its absence is a');
  console.log('  number here rather than a gap nobody looked for.');
}

// ─── HORIZONTAL: which languages are not covered ───────────────────────────────────────────────
console.log('\nHORIZONTAL — coverage by language (the backlog for more of the codebase):');
for (const l of report.byLang) {
  console.log(`  ${l.lang.padEnd(12)} ${bar(l.coverage, 12)} ${pct(l.coverage).padStart(4)}  ${l.classified}/${l.total}`);
}

// ─── VERTICAL: what the residue is asking for ──────────────────────────────────────────────────
const candidates = proposeKinds(report.unclassified);
console.log(`\nVERTICAL — ${report.unclassified.length} unclassified edit(s); recurring shapes in them:`);
if (!candidates.length) {
  console.log('  nothing recurs across enough distinct sessions to propose. That is a reading of the');
  console.log('  corpus, not a failure — a shape seen in one session is one observation.');
}
for (const c of candidates.slice(0, 12)) {
  console.log(`  ${c.key.padEnd(28)} ${c.sessions} session(s) · ${c.edits} edit(s) · ${c.langs.join(',')}`
    + `  e.g. ${c.examples.join(', ')}`);
}
console.log('\n  Adding one is an entry in lib/symbol-kinds.json plus a fixture — no code change.');

// ─── DOES IT DISCRIMINATE? ─────────────────────────────────────────────────────────────────────
const { pairs } = loadLabels();
const kindsOf = new Map(motifs.map((m) => [m.motifId, windowSymbolKinds(m, sessions.get(m.sessionId), kinds)]));
const jac = (a, b) => {
  const A = new Set(a); const B = new Set(b);
  if (!A.size || !B.size) return null;
  const i = [...A].filter((x) => B.has(x)).length;
  return i / (A.size + B.size - i);
};
const scored = [];
let unscorable = 0;
for (const p of pairs) {
  const a = index.get(p.a); const b = index.get(p.b);
  if (!a || !b) continue;
  const s = jac(kindsOf.get(a.motifId) || [], kindsOf.get(b.motifId) || []);
  if (s === null) { unscorable += 1; continue; }
  scored.push({ same: p.label === 'same', score: s });
}
const { auc } = aucOf(scored);
console.log('\nDOES IT DISCRIMINATE? (against the labels on disk)');
console.log(`  scorable on ${scored.length}/${pairs.length} labelled pair(s) · ${unscorable} have no kind on a side`);
console.log(`  symbolKind AUC ${auc === null ? 'unmeasured — one class missing' : auc.toFixed(3)}`);
console.log('  for comparison, measured the same way: filesWritten 0.477 · sink 0.773 · surface 0.917');
if (scored.length < 20) {
  console.log('  ! too few scorable pairs to be a rate. This is an observation, not a verdict.');
}
console.log('\n  Nothing above is wired into similarity(). A check proves it discriminates against the');
console.log('  live corpus BEFORE it is allowed to block anything — see the standing constraints.');
