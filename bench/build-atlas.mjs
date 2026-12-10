/**
 * build-atlas.mjs — summarise, embed, cluster and name the session atlas.
 *
 *   npm run ms:atlas -- --dry-run       # what WOULD be summarised, and whether a map would build.
 *                                       # Costs nothing.
 *   npm run ms:atlas                    # summarise uncached real sessions (model call), then
 *                                       # build the map. Embedding is local and free.
 *   npm run ms:atlas -- --no-summarise  # build only from what is already summarised. Free except
 *                                       # cluster naming (one call, only for changed clusters).
 *
 * Summaries and embeddings are cached on content — re-running is free for anything unchanged.
 */

import { collectAtlasInput, buildAtlas } from '../lib/atlas.mjs';
import { summariseSessions } from '../lib/session-summary.mjs';

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const noSummarise = argv.includes('--no-summarise');

const { real, excluded, summaries, unsummarised } = await collectAtlasInput();
console.log(`${real.length} real session(s) · ${excluded.length} eval run(s) excluded · `
  + `${summaries.size} summarised · ${unsummarised.length} not yet`);

if (!noSummarise) {
  const result = await summariseSessions(real, { dryRun, log: (m) => console.log(m) });
  if (result.dryRun) {
    console.log(`\nwould summarise ${result.toSummarise} session(s) in ${result.batches} batch(es); `
      + `${result.cached} already cached · ${result.blocked.length} blocked by the egress guard.`);
    if (result.samplePrompt) {
      console.log('\n─── the first batch, exactly as it would be sent ───\n');
      console.log(result.samplePrompt);
      console.log('\n─── end ───');
    }
    console.log('\nNothing was sent, and no atlas was built. Re-run without --dry-run to build.');
    process.exit(0);
  }
  console.log(`summaries: written ${result.written} · cached ${result.cached} · failed ${result.failed}`
    + ` · blocked ${result.blocked.length}`);
  for (const f of (result.failures || []).slice(0, 8)) console.log(`  failed ${f.sessionId}: ${f.why}`);
  for (const b of result.blocked) console.log(`  blocked ${b.sessionId}: ${b.reasons.join(', ')}`);
} else if (dryRun) {
  console.log('\n--dry-run with --no-summarise: nothing to preview, nothing built.');
  process.exit(0);
}

const build = await buildAtlas({ log: (m) => console.log(m) });
if (!build.built) {
  console.log(`\nNo atlas built: ${build.reason}`);
  process.exit(0);
}
const a = build.atlas;
console.log(`\natlas built: ${a.sessionsMapped} sessions → ${a.k} clusters `
  + `(silhouette ${a.silhouette}) · ${a.parents.length} parent group(s)`);
for (const c of a.clusters) {
  console.log(`  ${c.id} ${String(c.sessionCount).padStart(3)}  ${c.name ?? '(unnamed)'}`);
}
if (a.unsummarised) {
  console.log(`\n${a.unsummarised} session(s) are NOT on the map (unsummarised) — they are listed`);
  console.log('in the atlas as missing, never guessed into a cluster.');
}
console.log('\nNext: npm run ms:calibrate:atlas — scores this instrument against the eval-run');
console.log('sessions, whose true task families are known. An uncalibrated map is a drawing.');
