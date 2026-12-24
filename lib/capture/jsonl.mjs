/**
 * jsonl.mjs — stream the rows of a transcript without ever holding the whole file.
 *
 * Transcripts reach more than 1 GB, past what one string can hold, and are appended to while they
 * are read. So the caller fixes the byte range up front and only one line is kept at a time.
 */

import { createReadStream } from 'node:fs';

export const MAX_LINE_BYTES = 16 * 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * Yields, in file order:
 *   { row }                 one parsed object
 *   { bad: 'too-long' }     a line over `maxLineBytes`, never buffered
 *   { bad: 'not-json' }     a line that does not parse to an object, including one cut by `end`
 *
 * `end` is exclusive: bytes 0..end-1 are read; omitted, the file is read to its end. `accept(line)`
 * sees the raw text of a line before it is parsed; returning false skips it, unparsed and uncounted.
 *
 * A read failure throws an error carrying only a code: Node's own message holds the path, and a
 * JSON error quotes the input, so neither ever leaves this module.
 */
export async function* readRows(path, { end, maxLineBytes = MAX_LINE_BYTES, accept } = {}) {
  if (end !== undefined && !(end > 0)) return;

  let parts = [];
  let held = 0;
  let tooLong = false;
  const add = (chunk) => {
    if (tooLong || chunk.length === 0) return;
    held += chunk.length;
    if (held > maxLineBytes) { tooLong = true; parts = []; } else parts.push(chunk);
  };
  const finishLine = () => {
    const line = tooLong ? null : Buffer.concat(parts, held).toString('utf8');
    parts = [];
    held = 0;
    tooLong = false;
    if (line === null) return { bad: 'too-long' };
    if (!line.trim() || (accept && !accept(line))) return null;
    let row;
    try { row = JSON.parse(line); } catch { return { bad: 'not-json' }; }
    return row !== null && typeof row === 'object' && !Array.isArray(row) ? { row } : { bad: 'not-json' };
  };

  const chunks = createReadStream(path, end === undefined ? {} : { end: end - 1 })[Symbol.asyncIterator]();
  try {
    for (;;) {
      let next;
      try {
        next = await chunks.next();
      } catch (err) {
        throw Object.assign(new Error('transcript unreadable'), { code: err?.code ?? 'UNREADABLE' });
      }
      if (next.done) break;
      const chunk = next.value;
      let from = 0;
      for (let at = chunk.indexOf(NEWLINE); at >= 0; at = chunk.indexOf(NEWLINE, from)) {
        add(chunk.subarray(from, at));
        from = at + 1;
        const out = finishLine();
        if (out) yield out;
      }
      add(chunk.subarray(from));
    }
    const last = finishLine();
    if (last) yield last;
  } finally {
    // The consumer may stop early; without this the file stays open.
    await chunks.return?.();
  }
}
