/**
 * replyText.js — display helpers for a model reply streaming into the review page's run log.
 * Plain JS (no JSX) so the node test suite can import it.
 */

/**
 * The model's reply as a person would read it. Authoring and Auto-fix ask for ONE JSON object,
 * `{"files":[{"path":…,"content":"…"}]}`, so the raw stream is file contents with every line
 * break written as `\n` — accurate, and unreadable. While the reply is still arriving it is not
 * valid JSON yet, so this decodes by pattern, not by parsing: each `"path":"X","content":"`
 * becomes a `── X ──` heading and string escapes become the characters they stand for. Display
 * only; the reply that is actually parsed is untouched. Text that is not a JSON reply is shown
 * as it came.
 */
export function prettyReply(text) {
  if (!/^\s*[{[]/.test(text)) return text;
  return text
    .replace(/^\s*\{\s*"files"\s*:\s*\[\s*/, '')
    // The separator first: it looks ahead for the next object's `{`, which the heading replace eats.
    .replace(/"\s*\}\s*,\s*(?=\{)/g, '\n\n')
    .replace(/\{\s*"path"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"content"\s*:\s*"/g, (_, path) => `── ${path} ──\n`)
    .replace(/"\s*\}\s*\]\s*\}\s*$/, '')
    .replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (_, e) => {
      if (e[0] === 'u') return String.fromCharCode(parseInt(e.slice(1), 16));
      return { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[e];
    });
}

/** Read a JSON string literal that starts at `i` (just after its opening quote), tolerating a
 *  stream that ends mid-string. Returns [decodedText, closed, indexAfter]. */
function readJsonString(text, i) {
  let out = '';
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') return [out, true, i + 1];
    if (ch === '\\') {
      const e = text[i + 1];
      if (e === undefined) break; // the stream stopped between a backslash and its escape
      if (e === 'u') {
        const hex = text.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      out += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' }[e] ?? e;
      i += 2;
      continue;
    }
    out += ch; // includes a raw newline a model wrote inside the string
    i += 1;
  }
  return [out, false, i];
}

/**
 * The workspace agent's reply, decoded WHILE it streams: `{"reply": "...", "files": [{"path",
 * "content"}]}` arriving a few characters at a time. Returns the reply so far and every file seen so
 * far with its content so far; `done` is true once that string's closing quote has arrived. Used to
 * type the chat bubble and to fill the editor live — display only, the server parses the final
 * reply itself.
 */
export function parseStreamingReply(text) {
  const src = String(text ?? '');
  const out = { reply: null, replyDone: false, files: [] };
  const r = src.match(/"reply"\s*:\s*"/);
  if (r) {
    const [reply, closed] = readJsonString(src, r.index + r[0].length);
    out.reply = reply;
    out.replyDone = closed;
  }
  const re = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"content"\s*:\s*"/g;
  let m;
  while ((m = re.exec(src))) {
    const [content, closed, after] = readJsonString(src, m.index + m[0].length);
    out.files.push({ path: readJsonString(m[1] + '"', 0)[0], content, done: closed });
    re.lastIndex = after;
  }
  return out;
}
