/**
 * summarise-windows.mjs — write a plain-language summary for every procedure window.
 *
 *   npm run ms:summarise -- --dry-run    # what WOULD be sent, and how many batches. Costs nothing.
 *   npm run ms:summarise                 # summarise everything not already cached
 *
 * Cached on window CONTENT, so re-running is free for anything unchanged and a re-segmentation
 * pays only for the windows whose steps actually moved.
 */

import { loadMotifCorpus } from '../lib/motif-worklist.mjs';
import { windowTurns } from '../lib/transcript-turns.mjs';
import { summariseCorpus, loadSummaryCache } from '../lib/window-summary.mjs';

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');

const { motifs, sessions } = await loadMotifCorpus();
const windows = motifs.map((motif) => {
  const session = sessions.get(motif.sessionId);
  return { motif, session, turns: windowTurns(motif, session) };
});

console.log(`${windows.length} eligible window(s) · ${Object.keys(loadSummaryCache()).length} already summarised`);

const result = await summariseCorpus(windows, { dryRun, log: (m) => console.log(m) });

if (result.dryRun) {
  console.log(`\nwould summarise ${result.toSummarise} window(s) in ${result.batches} batch(es); `
    + `${result.cached} already cached.`);
  if (result.samplePrompt) {
    console.log('\n─── the first batch, exactly as it would be sent ───\n');
    console.log(result.samplePrompt);
    console.log('\n─── end ───');
    console.log('\nNothing was sent. Every request goes through resolveProvider, so assertEgressSafe');
    console.log('runs on the body before it leaves — but read the above before spending anything.');
  }
} else {
  console.log(`\nwritten ${result.written} · already cached ${result.cached} · FAILED ${result.failed}`
    + ` · BLOCKED by the egress guard ${result.blocked.length}`);
  if (result.failed) {
    console.log('Failed windows stay UNSUMMARISED on the labelling screen. They are not guessed at.');
    // WHY each one was lost. "The model omitted the window" and "the model answered the previous
    // contract" are a prompt problem and a contract problem, and a bare count cannot tell them apart.
    for (const f of (result.failures || []).slice(0, 12)) {
      console.log(`  failed ${f.motifId}: ${f.why}`);
    }
    if ((result.failures || []).length > 12) {
      console.log(`  … and ${result.failures.length - 12} more`);
    }
  }
  for (const b of result.blocked) {
    console.log(`  blocked ${b.motifId}: ${b.reasons.join(', ')}`);
  }
  if (result.blocked.length) {
    console.log('A blocked window carries something credential-shaped. It was never sent, stays');
    console.log('unsummarised, and is worth looking at: if it is a real secret, capture should have');
    console.log('redacted it; if it is a false positive, egress-guard.mjs is where that is fixed.');
  }
}
