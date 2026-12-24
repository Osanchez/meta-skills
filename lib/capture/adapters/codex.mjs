/**
 * codex.mjs — translate a Codex session file into the events record.mjs stores.
 *
 * The steps come from `item_completed` rows, not from the model's own tool calls. Most of those calls
 * are one tool named `exec` whose input is a script, so one call can hide several commands, while the
 * items are the commands that really ran. A subagent's file also opens with a copy of its parent's
 * calls; items are never copied. See schemas/codex.md for the format.
 *
 * Nothing here decides what may be stored, and nothing is redacted yet: never log an event.
 */

import { readdirSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRows } from '../jsonl.mjs';

const MAX_HEADER_BYTES = 1024 * 1024;
/** Items held while their turn has no message yet. Small, because one item can be megabytes. */
const MAX_HELD = 20;

const sessionsDir = (home) => join(home, '.codex', 'sessions');
const hubId = (id) => `codex-${id}`;
const isId = (v) => typeof v === 'string' && v !== '';
const text = (v) => (typeof v === 'string' ? v : '');

// Both look for unescaped JSON, so the same words quoted inside a command or a message never match.
const ITEM_ROW = /"type"\s*:\s*"item_completed"/;
const CALL_ROW = /"type"\s*:\s*"(?:custom_tool_call|function_call|local_shell_call)"/;
const CALL_TYPES = new Set(['custom_tool_call', 'function_call', 'local_shell_call']);

const REPLY_TAG = /^\s*<send_user_message_question_reply\b[^>]*>/;
const REPLY_END = /<\/send_user_message_question_reply>\s*$/;

/** The joined text blocks of a message or an MCP result. The type is `text` in some items, `Text` in others. */
const blockText = (content, sep = '\n') => (Array.isArray(content) ? content : [])
  .filter((c) => /^text$/i.test(c?.type) && typeof c.text === 'string').map((c) => c.text).join(sep);

/** A plain path or a `file://` URI, or null when the item names no directory. */
function plainPath(cwd) {
  if (cwd == null) return null;
  if (typeof cwd === 'string' && !cwd.startsWith('file:')) return cwd;
  // One that cannot be decoded must not pass for "no directory", which is always kept: `/` is in no project.
  try { return fileURLToPath(cwd); } catch { return '/'; }
}

/** What went wrong, for an item with no error text of its own. */
const problem = (item) => (item.status === 'failed' || item.status === 'declined' ? item.status : '');

function commandStep(item) {
  const c = item.command;
  const parts = Array.isArray(c) ? c : [text(c)];
  const exitCode = Number.isFinite(item.exit_code) ? item.exit_code : null;
  return {
    id: item.id,
    cwd: plainPath(item.cwd),
    name: 'Bash',
    input: { command: parts.length === 3 && parts[1] === '-lc' ? parts[2] : parts.join(' ') },
    stdout: text(item.aggregated_output), // stdout and stderr, already merged by Codex
    stderr: exitCode === null ? problem(item) : exitCode === 0 ? '' : `exit code ${exitCode}`,
    exitCode,
  };
}

/** The two sides of a unified diff. Only what precedes the first `@@` is header: a removed line may start with `--` too. */
function diffSides(diff) {
  const lines = text(diff).split('\n');
  if (lines.at(-1) === '') lines.pop();
  const before = [];
  const after = [];
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk || line.startsWith('\\')) continue; // `\ No newline at end of file`
    if (!line.startsWith('+')) before.push(line.slice(1));
    if (!line.startsWith('-')) after.push(line.slice(1));
  }
  return { old_string: before.join('\n'), new_string: after.join('\n') };
}

function fileSteps(item) {
  return Object.entries(item.changes ?? {}).map(([path, change], i) => {
    const edit = change?.type === 'update' ? diffSides(change.unified_diff) : { old_string: '', new_string: '' };
    return {
      id: i === 0 ? item.id : `${item.id}_${i + 1}`,
      cwd: null,
      ...(change?.type === 'add'
        ? { name: 'Write', input: { file_path: path, content: text(change.content) } }
        : { name: 'Edit', input: { file_path: change?.move_path || path, ...edit } }),
      stdout: text(item.stdout),
      stderr: text(item.stderr) || problem(item),
      exitCode: null,
    };
  });
}

function mcpStep(item) {
  const out = blockText(item.result?.content);
  const failed = item.status === 'failed' || item.result?.isError === true;
  return {
    id: item.id,
    cwd: null,
    name: `mcp__${item.server}__${item.tool}`,
    input: item.arguments ?? {},
    stdout: failed ? '' : out,
    stderr: failed ? out || text(item.error?.message) || 'failed' : '',
    exitCode: null,
  };
}

/** The events of one item. `turnId` is Codex's own here, and is replaced by a message id in events(). */
function itemEvents({ payload, ordinal, timestamp }) {
  const item = payload.item;
  const ts = Number.isFinite(payload.started_at_ms) ? payload.started_at_ms : Date.parse(timestamp);
  const step = (s) => ({ k: 'step', ts, seq: ordinal, turnId: payload.turn_id, ...s });
  switch (item.type) {
    case 'UserMessage': {
      const raw = blockText(item.content);
      if (!raw.trim()) return []; // only images: no turn would be stored for the steps to join
      const answer = REPLY_TAG.test(raw);
      return [{
        k: 'turn', id: item.id, ts,
        text: answer ? raw.replace(REPLY_TAG, '').replace(REPLY_END, '').trim() : raw,
        ...(answer ? { followUp: true } : {}),
      }];
    }
    case 'AgentMessage': return [{ k: 'said', ts, turnId: payload.turn_id, text: blockText(item.content) }];
    case 'CommandExecution': return [step(commandStep(item))];
    case 'FileChange': return fileSteps(item).map(step);
    case 'McpToolCall': return [step(mcpStep(item))];
    case 'SubAgentActivity':
      return item.kind === 'started' && isId(item.agent_thread_id)
        ? [{ k: 'child', childId: hubId(item.agent_thread_id), ts, seq: ordinal }] : [];
    default: return [{ k: 'unmapped', type: item.type }];
  }
}

/** The latest message of the turn sent by `ts`, else its first. */
function joinedMessage(messages, ts) {
  let latest = null;
  for (const m of messages) if (m.ts <= ts && (!latest || m.ts >= latest.ts)) latest = m;
  return (latest ?? messages[0]).id;
}

function presence(home) {
  try {
    readdirSync(sessionsDir(home));
    return 'found';
  } catch (err) {
    return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'absent' : 'unreadable';
  }
}

/** Every `sessions/YYYY/MM/DD/rollout-*.jsonl`. A folder or file that cannot be read is left out. */
async function files(home) {
  const list = async (dir) => { try { return await readdir(dir, { withFileTypes: true }); } catch { return []; } };
  let dirs = [sessionsDir(home)];
  for (let depth = 0; depth < 3; depth++) {
    const next = [];
    for (const dir of dirs) {
      for (const e of await list(dir)) if (e.isDirectory() && /^\d+$/.test(e.name)) next.push(join(dir, e.name));
    }
    dirs = next;
  }
  const found = [];
  for (const dir of dirs) {
    for (const e of await list(dir)) {
      if (!e.isFile() || !/^rollout-.*\.jsonl$/.test(e.name)) continue;
      const path = join(dir, e.name);
      try {
        const { size, mtimeMs } = await stat(path);
        found.push({ path, size, mtimeMs });
      } catch { /* gone since it was listed */ }
    }
  }
  return found;
}

/** Row 1 only: a subagent's file holds a second header, its parent's. */
async function header(path) {
  for await (const { row } of readRows(path, { end: MAX_HEADER_BYTES })) {
    const meta = row?.type === 'session_meta' ? row.payload : null;
    if (!isId(meta?.id)) break;
    const startedAt = Date.parse(meta.timestamp);
    return {
      sessionId: hubId(meta.id),
      cwd: text(meta.cwd) || null,
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
      version: text(meta.cli_version) || null,
      // `session_id` is the root of the whole tree, which is not always the parent.
      parentId: meta.thread_source === 'subagent' && isId(meta.parent_thread_id) ? hubId(meta.parent_thread_id) : null,
      opening: null,
    };
  }
  return { undecided: true };
}

/**
 * Stream one session's events. After the last row it throws an error with code `unsupported-format`
 * when the session made tool calls and has no item: an older format that this adapter would otherwise
 * report as a session in which nothing happened.
 */
async function* events(path, { end, header: head } = {}) {
  let first = true;
  let threadId = head?.sessionId?.replace(/^codex-/, '');
  let ownFrom = 0; // rows below this ordinal are copied from the parent
  let hasItem = false;
  let hasCall = false;
  const messages = new Map(); // Codex turn id -> its messages, in file order
  let held = [];

  const accept = (line) => first || ITEM_ROW.test(line)
    || (!hasItem && !hasCall && CALL_ROW.test(line))
    || !line.trimEnd().endsWith('}'); // cut short: let the reader count it

  const join = (ev) => {
    const sent = messages.get(ev.turnId);
    return { ...ev, turnId: sent ? joinedMessage(sent, ev.ts) : null };
  };

  for await (const { row, bad } of readRows(path, { end, accept })) {
    const isFirst = first;
    first = false;
    if (bad) { yield { k: 'bad' }; continue; }
    const p = row.payload;
    if (isFirst && row.type === 'session_meta') {
      if (isId(p?.id)) threadId = p.id;
      if (Number.isFinite(p?.subagent_history_start_ordinal)) ownFrom = p.subagent_history_start_ordinal;
      continue;
    }
    if (row.type === 'response_item' && CALL_TYPES.has(p?.type)) {
      if (!(row.ordinal < ownFrom)) hasCall = true;
      continue;
    }
    if (row.type !== 'event_msg' || p?.type !== 'item_completed' || p.thread_id !== threadId) continue;
    hasItem = true;

    let out;
    try { out = itemEvents(row); } catch { out = [{ k: 'bad' }]; } // one malformed item is not the whole session
    // Items wait only for a message of their own turn, and a subagent's file has none.
    if (held.length && held[0].turnId !== p.turn_id) { yield* held.map(join); held = []; }
    for (const ev of out) {
      if (ev.k === 'turn') {
        if (!messages.has(p.turn_id)) messages.set(p.turn_id, []);
        messages.get(p.turn_id).push({ id: ev.id, ts: ev.ts });
        yield ev;
        yield* held.map(join);
        held = [];
      } else if (!('turnId' in ev)) {
        yield ev;
      } else if (messages.has(ev.turnId) || head?.parentId || held.length >= MAX_HELD) {
        yield join(ev);
      } else {
        held.push(ev);
      }
    }
  }
  yield* held.map(join);
  if (hasCall && !hasItem) throw Object.assign(new Error('unsupported session format'), { code: 'unsupported-format' });
}

export const adapter = {
  id: 'codex',
  label: 'Codex',
  installId: 'codex',
  status: 'ready',
  presence,
  files,
  header,
  events,
};
