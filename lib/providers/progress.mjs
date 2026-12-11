/**
 * progress.mjs — stream-json result/progress parsing and the request timeout bound.
 * Parses Claude Code stream-json (legacy transcripts, the agent loop's own stream-json output).
 */

/** The wall-clock bound for one call, in ms — exported so the route can tell the page the limit. */
export function requestTimeoutMs(config = {}, repoDirs = []) {
  return Math.max((config.authoring?.requestTimeoutSeconds ?? 120), repoDirs.length ? 600 : 0) * 1000;
}

/**
 * The final `result` object from `stream-json` stdout (the LAST event of type "result"). A stdout
 * that is one plain JSON object — `--output-format json`, which older stubs and tests print — is
 * accepted as its own result, so the parse does not depend on which of the two the CLI emitted.
 */
export function parseStreamResult(stdout) {
  const lines = String(stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  let result = null;
  const objs = [];
  for (const l of lines) {
    try {
      const o = JSON.parse(l);
      objs.push(o);
      if (o?.type === 'result') result = o;
    } catch { /* a non-JSON line (a warning) is not an event */ }
  }
  if (result) return result;
  if (objs.length === 1 && objs[0] && typeof objs[0] === 'object' && 'result' in objs[0]) return objs[0];
  // A multi-line pretty-printed single object (no per-line parse succeeded).
  try { const o = JSON.parse(String(stdout)); if (o && typeof o === 'object') return o; } catch { /* fall through */ }
  return null;
}

/** One-line description of a tool call, for the live log. Never the full input: a Write's content
 *  is the whole file, and the log is a progress view, not a transcript. */
function toolDetail(name, input = {}) {
  const target = input.file_path ?? input.path ?? input.pattern ?? input.command ?? input.url ?? input.description ?? '';
  return String(target).split('\n')[0].slice(0, 160);
}

/**
 * Map one `stream-json` event to zero or more progress events for the UI:
 *   { kind: 'text', text }        — reply text as it is generated (partial deltas)
 *   { kind: 'thinking', text }    — reasoning as it is generated, when the model shows it
 *   { kind: 'tool', name, detail} — a tool call the agent made
 *   { kind: 'status', text }      — lifecycle (session started, result received)
 * Full assistant messages are NOT re-emitted as text: with --include-partial-messages their text
 * already arrived as deltas, and repeating it would print the reply twice.
 */
export function claudeEventToProgress(evt) {
  if (!evt || typeof evt !== 'object') return [];
  if (evt.type === 'system' && evt.subtype === 'init') {
    return [{ kind: 'status', text: `Claude Code session started${evt.model ? ` (${evt.model})` : ''}` }];
  }
  if (evt.type === 'stream_event') {
    const d = evt.event?.delta;
    if (d?.type === 'text_delta' && d.text) return [{ kind: 'text', text: d.text }];
    if (d?.type === 'thinking_delta' && d.thinking) return [{ kind: 'thinking', text: d.thinking }];
    return [];
  }
  if (evt.type === 'assistant') {
    return (evt.message?.content || [])
      .filter((c) => c?.type === 'tool_use')
      .map((c) => ({ kind: 'tool', name: c.name, detail: toolDetail(c.name, c.input) }));
  }
  if (evt.type === 'result') {
    const secs = evt.duration_ms != null ? ` in ${Math.round(evt.duration_ms / 1000)}s` : '';
    const cost = evt.total_cost_usd != null ? ` · $${Number(evt.total_cost_usd).toFixed(2)}` : '';
    return [{ kind: 'status', text: `${evt.is_error ? 'Model turn ended with an error' : 'Model reply received'}${secs}${cost}` }];
  }
  return [];
}

