/**
 * session.mjs — the capture-plane state machine: spool → turn-seal → finalize.
 *
 * The hooks only append to a spool file. A `Stop` event turn-seals (Stop fires once per AGENT TURN,
 * not once per session) and a `SessionEnd` event marks the session as over. The hub's sweep
 * finalizes: at once for a spool that ends in a session-end line, and after an idle time for a session
 * that never got one (a crash, SIGKILL). A hook never finalizes, because that writes the session
 * database, which the hub may have open in a container, and SQLite cannot be shared across that
 * boundary.
 *
 * The scanner (capture/scan.mjs) is the main recorder. Its record of a session always wins, so a
 * spool becomes a record only when the scanner could not record that session.
 */

import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { sessionSpoolPath, SESSIONS_DIR } from './paths.mjs';
// removeFile (not unlinkSync) for every spool removal: finalization races the idle sweep, so the
// spool may already be gone by the time we get here. removeFile is existsSync-guarded.
import { appendLine, readNdjson, listDir, exists, removeFile } from './store.mjs';
import { redactStep, redactText, verifyNoCredentials } from './redact.mjs';
import { withStoredTranscriptParts } from './transcript-turns.mjs';
import { getConfig } from './config.mjs';
import { saveSession, getSession } from './session-store/index.mjs';
import { syntheticCwdReason } from './session-provenance.mjs';
import { admitRecord, logDropped } from './capture/admit.mjs';
import { allowedRoots, captureFolders, isInside, matchFolder } from './capture/folders.mjs';
import { adapter as claude } from './capture/adapters/claude.mjs';

/** Every prompt the hub gives an agent program starts with this. The Mac helper has its own copy. */
export const HUB_RUN_MARK = '[metaskills-hub-run]';

export const startsHubRun = (prompt) => typeof prompt === 'string' && prompt.trimStart().startsWith(HUB_RUN_MARK);

/**
 * May a hook record this event? Only when the session started in a folder that records, and the event
 * did not happen outside every such folder. The start comes from the transcript, because the event
 * carries only the directory the session is in now.
 */
export async function hookMayRecord(payload) {
  if (!payload?.session_id || startsHubRun(payload.prompt)) return false;
  const { cwd, transcript_path: transcript } = payload;
  let start = cwd;
  if (transcript) {
    try {
      const header = await claude.header(transcript);
      if (startsHubRun(header.opening)) return false;
      start = header.cwd ?? cwd;
    } catch { /* not written yet: the session is at its start */ }
  }
  const folders = captureFolders();
  if (matchFolder(start, folders).code !== 'match') return false;
  return !cwd || allowedRoots(folders, start).some((root) => isInside(cwd, root));
}

/**
 * Redact and append one captured tool-use step to its session's live spool. Steps that can't
 * be confidently redacted are dropped individually — the session continues with the rest.
 */
/** First write for a session records a repo NAME (the cwd basename, e.g. "dev-tools" — a coarse
 *  label, not a path, not sensitive), once, for clustering to group by. Whichever event fires first
 *  for a session (a prompt or a tool step) writes it, so the prompt hook can't starve repoName.
 *
 *  It also stamps whether the cwd was a THROWAWAY EVAL WORKTREE. This has to happen here: the
 *  finalized record keeps only `basename(cwd)`, so by then the one reliable signal — that the path
 *  is under the system temp dir — is gone, and all a later reader can do is guess from the
 *  directory's name. See session-provenance.mjs for why detection must not learn from these. */
function ensureMeta(spoolPath, cwd) {
  if (exists(spoolPath)) return;
  const repoName = cwd ? basename(cwd) : null;
  const synthetic = syntheticCwdReason(cwd);
  appendLine(spoolPath, { type: 'meta', repoName, ...(synthetic ? { synthetic } : {}) }, { mode: 0o600 });
}

/**
 * Record the user's prompt (Claude's UserPromptSubmit hook). Redacted at capture, and dropped
 * individually — never stored — if a credential-shaped residue survives, so a dirty prompt cannot
 * poison or nuke the whole session at finalize. Only the FIRST prompt's TEXT is kept (it is the
 * task statement that names the ticket/branch) — but EVERY prompt appends a timestamp-only
 * `prompt-boundary` line. motifs.mjs cuts procedure windows on the moments a human actually
 * typed, and a `Stop` seal cannot supply that: Stop fires whenever the AGENT stops, including
 * stops where machinery (a background-task notification, a scheduled wakeup) re-invokes it with
 * nobody at the keyboard. This line is the human's own boundary, recorded at its own instant.
 */
export function recordPromptForSession(payload) {
  const sessionId = payload?.session_id;
  const raw = payload?.prompt;
  if (!sessionId || typeof raw !== 'string' || !raw.trim()) return { recorded: false };

  const spoolPath = sessionSpoolPath(sessionId);
  ensureMeta(spoolPath, payload.cwd);

  // Timestamp only, no content — recorded even when the prompt's TEXT fails verification below,
  // because a prompt whose words could not be stored still happened at this instant.
  appendLine(spoolPath, { type: 'prompt-boundary', ts: new Date().toISOString() }, { mode: 0o600 });

  // Only the first prompt's text: if the spool already has one, leave it.
  if (readNdjson(spoolPath).some((l) => l.type === 'prompt')) return { recorded: false, reason: 'already-have-prompt' };

  const { text } = redactText(raw);
  const verify = verifyNoCredentials(text);
  if (!verify.clean) {
    logDropped({ sessionId, kind: 'prompt', reason: 'verify-failed', ruleIds: verify.findings });
    return { recorded: false, reason: 'verify-failed' };
  }
  appendLine(spoolPath, { type: 'prompt', ts: new Date().toISOString(), text }, { mode: 0o600 });
  return { recorded: true };
}

export function appendStepToSession(payload) {
  const sessionId = payload?.session_id;
  if (!sessionId) return { appended: false, reason: 'missing-session-id' };

  const spoolPath = sessionSpoolPath(sessionId);
  ensureMeta(spoolPath, payload.cwd);

  const step = {
    ts: new Date().toISOString(),
    tool_name: payload.tool_name,
    tool_use_id: payload.tool_use_id,
    tool_input: payload.tool_input,
    tool_response: payload.tool_response,
    duration_ms: payload.duration_ms,
  };

  const result = redactStep(step);
  if (result.dropped) {
    logDropped({ sessionId, kind: 'step', reason: result.reason, ruleIds: result.ruleIds });
    return { appended: false, reason: result.reason };
  }

  appendLine(sessionSpoolPath(sessionId), { type: 'step', ...result.step }, { mode: 0o600 });
  return { appended: true };
}

/** Stop fires once per turn. Record a boundary marker; do NOT finalize. */
export function turnSeal(payload) {
  const sessionId = payload?.session_id;
  // Without a spool nothing was recorded, so there is no session to seal.
  if (!sessionId || !exists(sessionSpoolPath(sessionId))) return { sealed: false };
  appendLine(
    sessionSpoolPath(sessionId),
    { type: 'turn-seal', ts: new Date().toISOString(), promptId: payload.prompt_id },
    { mode: 0o600 },
  );
  return { sealed: true };
}

/** SessionEnd: note that the session is over. The hub's next sweep finalizes it. */
export function markSessionEnd(payload) {
  const sessionId = payload?.session_id;
  if (!sessionId || !exists(sessionSpoolPath(sessionId))) return { marked: false };
  const reason = /^[\w-]{1,40}$/.test(payload.reason ?? '') ? payload.reason : null;
  appendLine(sessionSpoolPath(sessionId), { type: 'session-end', ts: new Date().toISOString(), reason }, { mode: 0o600 });
  return { marked: true };
}

/**
 * Turn a live spool into a finalized session record, or drop the whole session if the
 * whole-session verify pass (a second check over the FULL serialized session, independent of
 * the per-step checks already applied) finds a credential-shaped residue anyway — e.g. one
 * that only appears when two individually-clean steps are concatenated.
 * Idempotent: a second call for an already-finalized or already-removed session is a no-op.
 * Async: the finalized record is written through session-store/index.mjs, whose backend
 * (filesystem by default, DynamoDB if configured) may do real I/O — see that module.
 */
export async function finalizeSession(sessionId, { trigger, reason, source, prompt, kiroSourceFingerprint } = {}) {
  const spoolPath = sessionSpoolPath(sessionId);
  const existing = await getSession(sessionId);
  if (existing?.capture?.by === 'scan') {
    removeFile(spoolPath);
    return { finalized: false, reason: 'superseded-by-scan' };
  }
  if (existing) return { finalized: false, reason: 'already-finalized' };
  if (!exists(spoolPath)) return { finalized: false, reason: 'no-spool' };

  const lines = readNdjson(spoolPath);
  const steps = lines.filter((l) => l.type === 'step');
  const turnSeals = lines.filter((l) => l.type === 'turn-seal');
  // Every prompt-boundary line; the first prompt's own line is the FALLBACK for spools written
  // after the prompt hook existed but before the boundary line did, so those sessions still carry
  // their opening turn. Never unioned — the boundary line and the prompt line are the same
  // keystroke stamped by two clock reads, and de-duplicating by timestamp is a coin flip.
  const boundaryLines = lines.filter((l) => l.type === 'prompt-boundary').map((l) => l.ts).filter(Boolean);
  const promptBoundaryTs = (boundaryLines.length
    ? boundaryLines
    : lines.filter((l) => l.type === 'prompt').map((l) => l.ts).filter(Boolean)).sort();
  const meta = lines.find((l) => l.type === 'meta');

  if (steps.length === 0) {
    // Nothing captured (every step dropped, or a session with no matched tool calls) —
    // remove the empty spool, nothing to finalize.
    removeFile(spoolPath);
    return { finalized: false, reason: 'no-steps' };
  }

  const record = {
    sessionId,
    // Which IDE/agent produced this session. Claude capture is the default and omits it; other
    // sources (kiro, cursor, …) set it so the pipeline and UI can show provenance.
    source: source || 'claude',
    repoName: meta?.repoName ?? null,
    // Set only for a session captured inside a throwaway eval worktree — the pipeline observing its
    // own Tier-3 runs. Kept on the record (never dropped) so the exclusion is auditable.
    ...(meta?.synthetic ? { synthetic: meta.synthetic } : {}),
    startedAt: steps[0].ts,
    endedAt: steps[steps.length - 1].ts,
    finalizedAt: new Date().toISOString(),
    trigger: trigger || 'unknown',
    endReason: reason || null,
    stepCount: steps.length,
    turnCount: turnSeals.length,
    // WHEN each turn ended, not just how many there were. Timestamps only — no prompt text, no
    // content, so this adds nothing to the redaction surface. It exists because motifs.mjs cuts a
    // session into procedure windows, and a new user turn is the one boundary that is the HUMAN's
    // own rather than one inferred from tool shape. Sessions captured before this field existed are
    // cut from timing and shape alone, and every reader reports that as `turnBoundarySource:
    // 'unavailable'` rather than as "no turns happened".
    turnBoundaries: turnSeals.map((t) => t.ts).filter(Boolean),
    // WHEN the user actually typed, timestamps only — the boundary motifs.mjs trusts most. The
    // `turnBoundaries` above are `Stop` seals and say only that the AGENT stopped; these say a
    // HUMAN spoke. Absent on sessions captured before the prompt-boundary line existed, which
    // readers report as a source gap, never as "no one typed".
    promptBoundaries: promptBoundaryTs,
    steps,
    outcome: 'unknown', // filled in by outcome.mjs
    // Imported sources only: the fingerprint of the transcript this was built from, so a later pass
    // can tell "already imported and unchanged" from "imported, then the session kept going".
    ...(kiroSourceFingerprint ? { kiroSourceFingerprint } : {}),
  };
  // The user's prompt. Kiro passes it as an argument (already redacted); Claude captures it live
  // via the UserPromptSubmit hook into a `prompt` spool line (redacted at capture). The argument
  // wins when both exist. Either way the whole-record verify below is the fail-closed backstop.
  const spoolPrompt = lines.find((l) => l.type === 'prompt')?.text || null;
  const finalPrompt = prompt || spoolPrompt;
  if (finalPrompt) record.prompt = finalPrompt;

  // Store the transcript parts now — each turn's prompt and reply, and the agent's prose on each
  // step — while the harness transcript still exists: it is deleted after a retention period, and
  // the text with it. Best-effort: a transcript that cannot be read, or text that fails the
  // credential check below, costs the TEXT, never the session.
  try {
    const stored = withStoredTranscriptParts(record);
    if (stored) {
      const candidate = { ...record, steps: stored.steps, turns: stored.turns, agentText: stored.agentText };
      if (verifyNoCredentials(JSON.stringify(candidate)).clean) Object.assign(record, candidate);
      else logDropped({ sessionId, kind: 'agent-text', reason: 'agent-text-verify-failed' });
    }
  } catch { /* the session is still worth keeping without its prose */ }

  const admission = admitRecord(record);
  if (!admission.admitted) {
    removeFile(spoolPath);
    return { finalized: false, reason: admission.reason };
  }

  await saveSession(record);
  removeFile(spoolPath);
  return { finalized: true };
}

/** Finalizes every spool in state/sessions/ that ends in a session-end line and, for a session whose
 *  SessionEnd never fires (crash, SIGKILL), any with at least one turn-seal that hasn't been touched
 *  in idleMinutes. A session-end line with more after it is a session that was resumed. */
export async function idleSweep({ idleMinutes } = {}) {
  const minutes = idleMinutes ?? getConfig().capture.idleSweepMinutes;
  const cutoffMs = Date.now() - minutes * 60 * 1000;
  const results = [];
  for (const entry of listDir(SESSIONS_DIR)) {
    if (!entry.isFile() || !entry.name.endsWith('.ndjson')) continue;
    const sessionId = basename(entry.name, '.ndjson');
    const path = sessionSpoolPath(sessionId);

    // The sweep runs concurrently with live capture: another sweep can finalize and unlink a
    // spool in the window between listDir() above and this stat. A vanished spool is a normal
    // outcome, not an error — skip it. Letting the ENOENT propagate aborted the entire sweep,
    // silently dropping every session after the one that raced.
    let stat;
    try {
      stat = statSync(path);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      results.push({ sessionId, finalized: false, reason: 'spool-vanished' });
      continue;
    }
    const lines = readNdjson(path);
    const last = lines.at(-1);
    if (last?.type === 'session-end') {
      results.push({ sessionId, ...(await finalizeSession(sessionId, { trigger: 'SessionEnd', reason: last.reason })) });
      continue;
    }
    if (stat.mtimeMs > cutoffMs) continue;
    if (!lines.some((l) => l.type === 'turn-seal')) continue; // no completed turn — leave it live
    results.push({ sessionId, ...(await finalizeSession(sessionId, { trigger: 'idle-sweep' })) });
  }
  return results;
}
