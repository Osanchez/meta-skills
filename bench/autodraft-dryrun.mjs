/**
 * autodraft-dryrun.mjs — what WOULD the unattended path create, and what does it refuse?
 *
 *   npm run ms:autodraft:dryrun
 *
 * Free and deterministic: no agent, no model, no worktree, no candidate. It runs the same three
 * layers the scheduler runs — motif detection, the pre-author gates, the auto-draft policy — and
 * prints the verdict for every recurring cluster.
 *
 * Read `would create: 0` as the system working. Under the locked policy (three distinct sessions,
 * two distinct days, a shared procedure identity, and writes landing in a product repo) today's
 * corpus yields nothing, because every cluster at support >= 3 is this repo working on itself. The
 * first auto-draft waits on three product-repo sessions repeating one procedure. A dry run that
 * finds nothing is not the same as a dry run that failed, and the counters below say which it was.
 */

import { loadFinalizedSessions } from '../lib/cluster.mjs';
import { detectMotifClusters } from '../lib/cluster-motif.mjs';
import { coverageFloor } from '../lib/cluster-intent.mjs';
import { preAuthorGates, preAuthorPolicy } from '../lib/pre-author-gates.mjs';
import { eligibleForAutoDraft, autoDraftPolicy } from '../lib/auto-draft-policy.mjs';
import { listCandidates } from '../lib/candidates.mjs';
import { readAudit } from '../lib/audit.mjs';
import { getConfig } from '../lib/config.mjs';

const tally = (rows) => rows.reduce((acc, id) => ({ ...acc, [id]: (acc[id] || 0) + 1 }), {});
const fmt = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1])
  .map(([k, v]) => `${k} ${v}`).join(' · ') || 'none';

const config = getConfig();
const gatePolicy = preAuthorPolicy(config);
const policy = autoDraftPolicy(config);

const sessions = await loadFinalizedSessions();
const result = detectMotifClusters(sessions, {
  minSupport: config.clustering?.motif?.minSupport,
  coverageFloor: coverageFloor(config),
  ...(config.clustering?.motif?.similarityThreshold
    ? { threshold: config.clustering.motif.similarityThreshold } : {}),
});

const queueDepth = listCandidates({ status: 'awaiting_review' }).length;
const today = new Date().toISOString().slice(0, 10);
const createdToday = readAudit({ action: 'auto-draft.created', day: today }).length;

console.log(`corpus: ${result.consideredSessions} successful real session(s) → ${result.motifCount} window(s) `
  + `(${result.refusedMotifs.length} refused before clustering) → ${result.clusters.length} cluster(s)`);
console.log(`policy: enabled=${policy.enabled} · support>=${policy.minSupport} · days>=${policy.minDistinctDays} `
  + `· identity=${policy.requireIdentityMatch} · minScore=${policy.minScore ?? 'unset (not applied)'} `
  + `· ${policy.maxAutoDraftsPerDay}/day · pause at ${policy.pauseAtQueueDepth} in queue`);
console.log(`queue: ${queueDepth} awaiting review · ${createdToday} auto-draft(s) created today\n`);

const recurred = result.clusters.filter((c) => c.meetsSupport);
const windowPool = result.clusters.flatMap((c) => c.members);
const gateRefusals = [];
const policyRefusals = [];
const wouldCreate = [];

for (const cluster of recurred) {
  const gate = preAuthorGates({ ...cluster, preferredSupport: result.preferredSupport }, 'dryrun', { ...gatePolicy, windowPool });
  if (!gate.pass) {
    gateRefusals.push(...gate.blocking.map((b) => b.id));
    continue;
  }
  const verdict = eligibleForAutoDraft(cluster, {
    policy, preAuthorPassed: true, queueDepth, createdToday,
  });
  // `enabled` is a switch, not a property of the cluster. Counting it as a refusal reason would
  // bury every real one under a single flag everybody already knows is off.
  const substantive = verdict.reasonIds.filter((r) => r !== 'enabled');
  if (substantive.length) {
    policyRefusals.push(...substantive);
    console.log(`REFUSED  ${cluster.clusterId}`);
    console.log(`         ${cluster.bucketKey}`);
    for (const r of verdict.reasons.filter((x) => x.id !== 'enabled')) {
      console.log(`         ✗ ${r.id}: ${r.detail}`);
    }
    continue;
  }
  wouldCreate.push({ cluster, verdict });
  console.log(`WOULD CREATE  ${cluster.clusterId}`);
  console.log(`              ${cluster.bucketKey}`);
  console.log(`              identity: ${verdict.clause} — ${verdict.identity.why}`);
  console.log(`              ${verdict.support} sessions / ${verdict.daySupport} days / ${cluster.motifCount} windows`
    + ` · repos ${verdict.repos.join(', ')}`);
  console.log(`              mean pairwise score ${verdict.meanScore?.toFixed(3) ?? 'n/a'}`
    + `${verdict.scoreApplied ? '' : ' (reported, NOT applied — no floor is configured)'}`);
}

console.log(`\n${recurred.length} cluster(s) at support >= ${result.minSupport}`);
console.log(`  refused by the pre-author gates : ${fmt(tally(gateRefusals))}`);
console.log(`  refused by the auto-draft policy: ${fmt(tally(policyRefusals))}`);
console.log(`  WOULD CREATE                    : ${wouldCreate.length}`);

if (!policy.enabled) {
  console.log('\nThe flag is OFF, so nothing would actually be created even from the list above.');
  console.log('Turning it on needs both halves of the go line: >=70% precision for');
  console.log('`eligibleForAutoDraft` against HUMAN labels at n>=20 (npm run ms:calibrate:motifs),');
  console.log('and a would-create list a person has read and agreed with.');
}
if (!wouldCreate.length) {
  console.log('\nNothing is eligible. That is a reading of the corpus, not a failure of the run —');
  console.log('see the refusal tallies above for which layer said no and why.');
}
