/**
 * admit.mjs — the last gate before a session record is stored, whichever way it was captured.
 *
 * Fail-closed: a record is admitted only when a credential scan over the WHOLE serialized record is
 * clean. That catches what the per-item checks cannot see, such as a residue that appears only when
 * two individually clean strings sit side by side.
 */

import { appendLine } from '../store.mjs';
import { DROPPED_LOG_PATH } from '../paths.mjs';
import { verifyNoCredentials } from '../redact.mjs';

/** Never pass step or session content here: only a reason code, rule ids and identifying metadata. */
export function logDropped(record) {
  appendLine(DROPPED_LOG_PATH, { ts: new Date().toISOString(), ...record });
}

/** A session id comes out of a file somebody else wrote: the id when it is one and holds no secret, or
 *  null. Anything else (a path, free text) is neither stored nor logged. */
export function loggableId(sessionId) {
  return typeof sessionId === 'string' && /^[\w.:-]{1,200}$/.test(sessionId) && verifyNoCredentials(sessionId).clean ? sessionId : null;
}

/**
 * Credential rules that match in a value, checked string by string AND as JSON. Neither alone is
 * enough: a rule that starts at a line start or ends at a line end sees neither in JSON, and only JSON
 * shows a key name next to its value.
 */
export function leftovers(value) {
  const found = new Set(verifyNoCredentials(JSON.stringify(value)).findings);
  const check = (s) => { for (const id of verifyNoCredentials(s).findings) found.add(id); };
  const walk = (v) => {
    if (typeof v === 'string') check(v);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { check(k); walk(x); }
  };
  walk(value);
  return [...found];
}

/** `{ admitted: true }`, or `{ admitted: false, reason, ruleIds }` with the drop logged. */
export function admitRecord(record) {
  const reason = 'session-verify-failed';
  let ruleIds = [];
  try {
    const ids = [record.sessionId, ...(record.parentSessionId ? [record.parentSessionId] : [])];
    ruleIds = leftovers(record);
    if (ruleIds.length === 0 && ids.every((id) => loggableId(id) !== null)) return { admitted: true };
  } catch { /* a record that cannot be scanned is not admitted, and the error may quote it */ }
  logDropped({ sessionId: loggableId(record?.sessionId), kind: 'session', reason, ruleIds });
  return { admitted: false, reason, ruleIds };
}
