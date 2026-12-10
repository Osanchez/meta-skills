/**
 * calibrate-claims.mjs — what the human claim-check labels say about the clusters (free, read-only).
 *
 *   npm run ms:calibrate:claims
 *
 * Precision is over MEMBER cards answered yes/no; the intruder catch rate says whether those answers
 * are evidence at all (below 80%, the labeller was letting other clusters' windows through).
 * Labels for a claim that has since changed are counted as stale, never pooled.
 */

import { loadFinalizedSessions } from '../lib/cluster.mjs';
import { detectMotifClusters } from '../lib/cluster-motif.mjs';
import { buildDeck, claimMetrics } from '../lib/claim-verify.mjs';

const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const sessions = await loadFinalizedSessions();
const deck = buildDeck(detectMotifClusters(sessions, {}).clusters);
const m = claimMetrics(deck);
console.log(`claim check: ${m.labelled} human answer(s) on a deck of ${deck.length} card(s)${m.stale ? `, ${m.stale} stale` : ''}`);
if (!m.labelled) { console.log('UNLABELLED — answer cards on Evaluation → Cluster check'); process.exit(0); }
console.log(`  cluster precision ${pct(m.precision)}${m.precisionInterval ? ` (95% ${pct(m.precisionInterval[0])}–${pct(m.precisionInterval[1])})` : ''}`);
console.log(`  intruders caught  ${pct(m.intruderCatchRate)} of ${m.intrudersSeen}${m.reliable === false ? '  ⚠ below 80% — member answers are NOT evidence' : ''}`);
for (const c of m.clusters.slice(0, 15)) console.log(`  ${pct(c.precision).padStart(4)}  yes ${c.yes} · no ${c.no} · unsure ${c.unsure}  ${c.claim}`);
