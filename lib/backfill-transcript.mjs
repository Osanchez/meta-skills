/**
 * backfill-transcript.mjs — store the transcript parts on sessions finalized before they were kept.
 *
 * finalizeSession now stores them (transcript-turns.mjs `withStoredTranscriptParts`: the agent's
 * prose on each step, and the session's turns), but every session finalized earlier only has them
 * while its harness transcript survives. This copies them across for each session whose transcript
 * is still on disk, so the next retention sweep cannot take them.
 *
 * Idempotent: a session that already carries stored `turns` is skipped. A session with no transcript
 * is counted, never guessed — its text is already gone. Only `steps[].said`, `turns` and
 * `agentText` change on a record.
 */

import { listSessions, saveSession } from './session-store/index.mjs';
import { withStoredTranscriptParts } from './transcript-turns.mjs';
import { verifyNoCredentials } from './redact.mjs';

export async function backfillTranscript({ dryRun = false, sessions = null, save = saveSession, transcriptOpts } = {}) {
  const all = sessions ?? await listSessions();
  const report = { scanned: 0, stored: [], alreadyStored: 0, noTranscript: [], verifyFailed: [] };
  for (const s of all) {
    report.scanned += 1;
    // `stepRuns` is the current turn shape; a record stored before it existed is refreshed.
    if (Array.isArray(s.turns) && s.turns.every((t) => Array.isArray(t.stepRuns))) { report.alreadyStored += 1; continue; }
    const parts = withStoredTranscriptParts(s, transcriptOpts);
    if (!parts) { report.noTranscript.push(s.sessionId); continue; }
    const next = { ...s, steps: parts.steps, turns: parts.turns, agentText: parts.agentText };
    if (!verifyNoCredentials(JSON.stringify(next)).clean) { report.verifyFailed.push(s.sessionId); continue; }
    if (!dryRun) await save(next);
    report.stored.push({
      sessionId: s.sessionId, texts: parts.agentText.texts, turns: parts.turns.length,
      followUps: parts.turns.filter((t) => t.followUp).length,
    });
  }
  return report;
}
