/**
 * store-text.mjs — make one text safe to store: redact it, THEN cut it to length, then check it again.
 *
 * The order is the point, and every capture path (scan, hooks, Kiro) shares this one. A cut made first
 * can split a secret into halves no rule recognises; a cut made last can still make new text, which is
 * why the result is checked.
 */

import { redactText } from '../redact.mjs';
import { leftovers } from './admit.mjs';

/** Longer strings are not worth the time redaction takes on them, so they are never stored at all. */
const OMIT_CHARS = 262144;

export const omitLong = (s) => (s.length > OMIT_CHARS ? `[omitted: ${s.length} characters]` : s);

/** Move a cut off the middle of a redaction marker or a surrogate pair, to `side` of it. */
function safeCut(text, at, side) {
  for (const m of text.matchAll(/\[REDACTED:[a-z-]+\]/g)) {
    if (m.index >= at) break;
    const end = m.index + m[0].length;
    if (end > at) return side === 'before' ? m.index : end;
  }
  const splitsPair = /[\uD800-\uDBFF]/.test(text[at - 1] ?? '') && /[\uDC00-\uDFFF]/.test(text[at] ?? '');
  return splitsPair ? at + (side === 'before' ? -1 : 1) : at;
}

/** Half head, half tail: a command's result is usually at the end of its output. Never over `max`. */
export function cutMiddle(text, max) {
  if (text.length <= max) return text;
  const note = ` [cut: ${text.length} characters in all] `;
  const half = Math.max(0, Math.floor((max - note.length) / 2));
  return `${text.slice(0, safeCut(text, half, 'before'))}${note}${text.slice(safeCut(text, text.length - half, 'after'))}`;
}

const cutEnd = (text, max) => (text.length <= max ? text : `${text.slice(0, safeCut(text, max - 1, 'before'))}…`);

/** Redact, cut, verify one text. `dropped` when it could not be made safe; the text is then null. */
export function storeText(raw, max) {
  if (typeof raw !== 'string' || !raw.trim()) return { text: null, dropped: false };
  try {
    const text = cutEnd(redactText(omitLong(raw)).text, max);
    return leftovers(text).length ? { text: null, dropped: true } : { text, dropped: false };
  } catch {
    return { text: null, dropped: true };
  }
}
