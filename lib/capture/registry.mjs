/**
 * registry.mjs — every agent whose sessions the hub knows about, in display order.
 *
 * An adapter only translates its agent's files; matching, redaction and storage are shared.
 *
 *   id, label, installId                 installId: key in INSTALL_HARNESS_META (web/app/src/harness.js)
 *   status: 'ready' | 'pending'          a pending adapter lists no files
 *   presence(home) -> 'found' | 'absent' | 'unreadable'
 *   async files(home) -> [{ path, size, mtimeMs }]
 *   async header(path) -> { sessionId, cwd, startedAt, version, parentId, opening } | { undecided: true }
 *   async *events(path, { end, header }) the events listed in record.mjs, from bytes 0..end-1 only
 *
 * An adapter may export `scan({ home, accept, log })` in place of the last three. `accept(cwd)`
 * returns the recording folder, or null when the session must not be stored.
 *
 * To add an agent: an adapter file, a line here, schemas/<id>.md, an entry in schemas/sources.json,
 * and a test against an invented fixture.
 */

import { adapter as claude } from './adapters/claude.mjs';
import { adapter as codex } from './adapters/codex.mjs';
import { adapter as kiro } from './adapters/kiro.mjs';
import { adapter as cursor } from './adapters/cursor.mjs';

export const ADAPTERS = Object.freeze([claude, codex, kiro, cursor]);

/** The adapter with this id, or null. */
export function getAdapter(id) {
  return ADAPTERS.find((a) => a.id === id) ?? null;
}
