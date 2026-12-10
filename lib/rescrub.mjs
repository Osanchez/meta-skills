/**
 * rescrub.mjs — re-run the CURRENT redaction rules over already-stored sessions.
 *
 * Sessions finalized before a rule was added were redacted+verified under the OLD table, so a
 * secret shape the new rules catch could sit in an old record. This one-shot pass re-redacts every
 * stored session's steps and free-text fields with today's rules and drops/masks anything newly
 * caught — the same fail-closed contract capture uses, applied retroactively.
 *
 * Contract, per session:
 *   - each step is re-run through redactStep; a step that still can't be made clean is DROPPED.
 *   - free-text fields (prompt, title, description, blurb) are re-redacted; one that still verifies
 *     dirty is nulled.
 *   - the rebuilt record gets a whole-record verify; if it STILL isn't clean, the whole session is
 *     dropped (deleteSession) — content is never re-saved half-scrubbed.
 *   - a session left with zero steps is dropped (no signal).
 *
 * Dry-run by default: it reports what WOULD change and writes nothing. Pass { apply: true } to
 * persist. Idempotent — redactText leaves existing [REDACTED:…] markers alone, so a second run over
 * already-clean sessions changes nothing.
 */

import { redactStep, redactText, redactDeep, verifyNoCredentials } from './redact.mjs';
import { listSessions, saveSession, deleteSession } from './session-store/index.mjs';

const FREE_TEXT_FIELDS = ['prompt', 'title', 'description', 'blurb'];

function rescrubOne(rec) {
  let dirty = false;
  const notes = { stepsRedacted: 0, stepsDropped: 0, fieldsScrubbed: 0, fieldsDropped: 0 };

  const steps = [];
  for (const step of rec.steps || []) {
    const r = redactStep(step);
    if (r.dropped) { notes.stepsDropped += 1; dirty = true; continue; }
    if (JSON.stringify(r.step) !== JSON.stringify(step)) { notes.stepsRedacted += 1; dirty = true; }
    steps.push(r.step);
  }

  const updated = { ...rec, steps, stepCount: steps.length };
  for (const field of FREE_TEXT_FIELDS) {
    const val = rec[field];
    if (typeof val !== 'string' || !val) continue;
    const scrubbed = redactText(val).text;
    if (scrubbed !== val) { notes.fieldsScrubbed += 1; dirty = true; }
    if (!verifyNoCredentials(scrubbed).clean) { updated[field] = null; notes.fieldsDropped += 1; dirty = true; }
    else updated[field] = scrubbed;
  }

  // Stored turns (prompt, pasted tail, reply) are free text too. Re-redacted whole; a turn whose
  // text still verifies dirty loses that text (nulled), never the turn — its step references stay.
  if (Array.isArray(rec.turns)) {
    updated.turns = rec.turns.map((t) => {
      const { value } = redactDeep(t);
      let out = value;
      for (const k of ['ask', 'pastedTail', 'reply']) {
        if (typeof out[k] === 'string' && !verifyNoCredentials(out[k]).clean) { out = { ...out, [k]: null }; notes.fieldsDropped += 1; }
      }
      if (JSON.stringify(out) !== JSON.stringify(t)) { notes.fieldsScrubbed += 1; dirty = true; }
      return out;
    });
  }

  return { updated, dirty, notes };
}

export async function rescrubSessions({ apply = false, log = () => {} } = {}) {
  const sessions = await listSessions();
  const totals = {
    scanned: sessions.length, changed: 0, stepsRedacted: 0, stepsDropped: 0,
    fieldsScrubbed: 0, fieldsDropped: 0, sessionsDropped: 0,
  };

  for (const rec of sessions) {
    const { updated, dirty, notes } = rescrubOne(rec);
    if (!dirty) continue;

    totals.changed += 1;
    totals.stepsRedacted += notes.stepsRedacted;
    totals.stepsDropped += notes.stepsDropped;
    totals.fieldsScrubbed += notes.fieldsScrubbed;
    totals.fieldsDropped += notes.fieldsDropped;

    // Drop a session that lost all signal, or that a whole-record verify still finds dirty.
    const emptied = updated.steps.length === 0;
    const stillDirty = !verifyNoCredentials(JSON.stringify(updated)).clean;
    if (emptied || stillDirty) {
      totals.sessionsDropped += 1;
      const reason = emptied ? 'no-steps-after-rescrub' : 'verify-failed-after-rescrub';
      log(`${rec.sessionId}: DROP (${reason})`);
      if (apply) await deleteSession(rec.sessionId);
      continue;
    }

    log(`${rec.sessionId}: ${notes.stepsRedacted} step(s) re-redacted, ${notes.stepsDropped} dropped, `
      + `${notes.fieldsScrubbed} field(s) scrubbed, ${notes.fieldsDropped} nulled`);
    if (apply) await saveSession(updated);
  }

  log(apply
    ? `applied: ${totals.changed}/${totals.scanned} session(s) changed, ${totals.sessionsDropped} dropped`
    : `dry-run: ${totals.changed}/${totals.scanned} session(s) WOULD change, ${totals.sessionsDropped} WOULD drop (pass --apply to write)`);
  return totals;
}
