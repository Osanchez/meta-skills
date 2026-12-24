/**
 * kiro/import.mjs — pull completed Kiro CLI sessions from disk into the pipeline, the Claude way.
 *
 * Kiro already writes a full transcript per session to ~/.kiro/sessions/cli/<uuid>.jsonl. This
 * sweep folds each COMPLETED one into Claude-shaped step payloads (adapter.mjs) and replays them
 * through the SAME appendStepToSession + finalizeSession the Claude hooks use — so redaction,
 * spooling, the whole-record credential check, finalize, labelling, and context-resolve are one
 * code path. The only differences are `source: 'kiro'` on the record and a (redacted) user prompt.
 *
 * There is NO liveness check. Kiro was documented as holding a `<uuid>.lock` while a session is
 * active, but no lock file has ever been observed on a real install, so skipping on its absence was
 * a guard against a signal that never arrives. Instead the sweep re-processes on CHANGE: each
 * imported record carries the source transcript's fingerprint, and a transcript that has grown is
 * simply imported again over itself. A session caught mid-write is therefore self-correcting rather
 * than frozen partial, and there is nothing to detect.
 *
 * Empty files are skipped (nothing to fold). Unchanged files are skipped for the cost of one stat,
 * which keeps re-running the sweep close to free.
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { listDir } from '../store.mjs';
import { redactText } from '../redact.mjs';
import { appendStepToSession, finalizeSession } from '../session.mjs';
import { getSession, deleteSession, saveSession } from '../session-store/index.mjs';
import { KIRO_SESSIONS_DIR, foldKiroTranscript, subagentLaunches, parentSessionUuid, promptText } from './adapter.mjs';

// A stable, collision-proof id: the Kiro uuid, namespaced so it can never clash with a Claude id
// and so the source is legible in the store.
export function kiroSessionId(uuid) {
  return `kiro-${uuid}`;
}

/**
 * Import every completed Kiro session under `dir`. Returns a summary; logs one line per action.
 * Best-effort per session — one malformed transcript never aborts the sweep.
 */
/**
 * `force` re-imports even when the transcript is unchanged — for a repair, when the STORED record is
 * wrong rather than the source (e.g. capture redaction once destroyed Kiro tool ids, the join key).
 * `only` limits the sweep to those uuids, so a repair touches only the sessions it means to.
 * `accept(cwd)` returns the folder a session belongs to, or null to leave it out: then nothing is
 * stored or logged, and a record from an earlier sweep stays. A session with no known cwd is left
 * out too. With `accept`, the summary also counts them as `unmatched`.
 */
export async function importKiroSessions({ dir = KIRO_SESSIONS_DIR, log = () => {}, force = false, only = null, accept = null } = {}) {
  if (!existsSync(dir)) return { scanned: 0, imported: 0, skipped: 0 };

  let scanned = 0;
  let imported = 0;
  let skipped = 0;
  let unmatched = 0;
  for (const entry of listDir(dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    scanned += 1;
    const uuid = basename(entry.name, '.jsonl');
    if (only && !only.has(uuid)) { scanned -= 1; continue; }
    const path = join(dir, entry.name);

    let text;
    let fingerprint;
    try {
      const st = statSync(path);
      if (st.size === 0) { skipped += 1; continue; }
      // Cheap change-detection: transcripts are append-only, so size moves whenever the session
      // does. mtime catches an in-place rewrite that happens to land on the same size.
      fingerprint = `${st.size}:${Math.round(st.mtimeMs)}`;
      text = readFileSync(path, 'utf8');
    } catch { skipped += 1; continue; }

    const sessionId = kiroSessionId(uuid);

    // RE-PROCESS ON CHANGE, rather than import-once. A session captured mid-write used to be frozen
    // partial forever, because `isFinalized` then skipped it on every later pass, and nothing
    // detected that the session had moved on. Comparing the source fingerprint
    // means a grown transcript is simply re-imported over itself; an unchanged one still costs one
    // stat and no work.
    const existing = await getSession(sessionId);
    if (!force && existing?.kiroSourceFingerprint === fingerprint) { skipped += 1; continue; }

    let folded;
    try {
      folded = foldKiroTranscript(text, sessionId);
    } catch {
      // Never the error's own message: a JSON error quotes the transcript.
      skipped += 1;
      log(`kiro import failed for ${uuid}: unsupported-format`);
      continue;
    }
    const { repoCwd, payloads, prompts } = folded;
    if (accept && !(repoCwd && await accept(repoCwd))) { unmatched += 1; continue; }

    if (existing) {
      // Deterministic id + delete-then-rebuild = replace, never merge. Appending to a finalized
      // session would double every step it already had.
      await deleteSession(sessionId);
      log(`re-importing kiro session ${uuid} (${force ? 'forced repair' : 'transcript changed'})`);
    }

    try {
      if (payloads.length === 0) { skipped += 1; continue; }
      for (const p of payloads) appendStepToSession(p);
      // Redact the first prompt before it is stored; finalizeSession's whole-record check is the
      // fail-closed backstop.
      const prompt = prompts.length ? redactText(prompts[0]).text : null;
      const r = await finalizeSession(sessionId, {
        trigger: 'kiro-import', source: 'kiro', prompt, kiroSourceFingerprint: fingerprint,
      });
      if (r.finalized) { imported += 1; log(`imported kiro session ${uuid} (${payloads.length} steps)`); }
      else { skipped += 1; log(`skipped kiro session ${uuid}: ${r.reason}`); }
    } catch {
      skipped += 1;
      log(`kiro import failed for ${uuid}: store-failed`);
    }
  }
  const linked = await linkKiroSubagents({ dir, only, log });
  return { scanned, imported, skipped, linked, ...(accept ? { unmatched } : {}) };
}

function readIf(path) {
  try { return existsSync(path) ? readFileSync(path, 'utf8') : null; } catch { return null; }
}

/** A transcript that does not parse gives `fallback`: its error would quote the content to the caller's log. */
function parsed(read, text, fallback) {
  try { return text ? read(text) : fallback; } catch { return fallback; }
}

function firstPrompt(jsonlText) {
  for (const line of jsonlText.split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (e?.kind === 'Prompt') { const t = promptText(e); if (t) return t; }
  }
  return null;
}

/**
 * Stamp each subagent session with its parent, so clustering reads the two as ONE session
 * (lib/subagents.mjs). A Kiro subagent is written as its own transcript; imported alone it is an
 * orphan — a pre-push review with no ticket work around it.
 *
 * The launch point comes from the PARENT transcript: the `AgentCrew` call whose task text is the
 * child's first prompt. Two children with the same prompt (a retried launch) take the matching
 * launches in creation order. A child whose launch cannot be found keeps the parent link with a null
 * anchor, and is appended after the parent's last step.
 *
 * Runs on every sweep and writes only when the stored link differs, so a re-imported child (which
 * is rebuilt without it) is re-linked in the same pass.
 */
export async function linkKiroSubagents({ dir = KIRO_SESSIONS_DIR, only = null, log = () => {} } = {}) {
  if (!existsSync(dir)) return 0;
  const children = [];
  for (const entry of listDir(dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const uuid = basename(entry.name, '.json');
    const sidecar = readIf(join(dir, entry.name));
    const parent = sidecar ? parentSessionUuid(sidecar) : null;
    if (!parent) continue;
    let createdAt = null;
    try { createdAt = JSON.parse(sidecar).created_at ?? null; } catch { /* unparseable: order last */ }
    children.push({ uuid, parent, createdAt });
  }

  const byParent = new Map();
  for (const c of children) byParent.set(c.parent, [...(byParent.get(c.parent) || []), c]);

  let linked = 0;
  for (const [parent, kids] of byParent) {
    const parentText = readIf(join(dir, `${parent}.jsonl`));
    const launches = parsed(subagentLaunches, parentText, []);
    const used = new Set();
    kids.sort((a, b) => String(a.createdAt ?? '~').localeCompare(String(b.createdAt ?? '~')));
    for (const kid of kids) {
      const childText = readIf(join(dir, `${kid.uuid}.jsonl`));
      const prompt = parsed(firstPrompt, childText, null);
      const i = launches.findIndex((l, idx) => !used.has(idx) && prompt && l.task?.trim() === prompt.trim());
      if (i >= 0) used.add(i);
      if (only && !only.has(kid.uuid)) continue;
      const link = { parentSessionId: kiroSessionId(parent), parentAnchorToolUseId: i >= 0 ? launches[i].afterToolUseId : null };
      const record = await getSession(kiroSessionId(kid.uuid));
      if (!record) continue;
      if (record.parentSessionId === link.parentSessionId && record.parentAnchorToolUseId === link.parentAnchorToolUseId) continue;
      await saveSession({ ...record, ...link });
      linked += 1;
      log(`linked kiro subagent ${kid.uuid} -> parent ${parent}${i >= 0 ? '' : ' (launch not found; appended)'}`);
    }
  }
  return linked;
}
