/** audit.mjs — append-only log of every automated action the pipeline takes. */

import { appendLine, readNdjson } from './store.mjs';
import { AUDIT_LOG_PATH } from './paths.mjs';

export function recordAudit(action, detail = {}) {
  appendLine(AUDIT_LOG_PATH, { ts: new Date().toISOString(), action, ...detail });
}

/** Every recorded row, optionally filtered by action and by UTC day (`YYYY-MM-DD`).
 *
 *  Read back rather than counted in memory because the things it answers — "how many auto-drafts
 *  today" — are caps that have to survive a restart. A counter held in the scheduler resets every
 *  time the service does, which turns a daily cap into a per-boot one. */
export function readAudit({ action, day } = {}) {
  return readNdjson(AUDIT_LOG_PATH)
    .filter((r) => (action ? r.action === action : true))
    .filter((r) => (day ? String(r.ts || '').slice(0, 10) === day : true));
}
