/**
 * claude.mjs — Claude Code sessions, read from the transcripts it keeps.
 *
 * One file per session, and one per subagent in a folder named after the session that launched it.
 * The file's path is its identity: a subagent's own rows carry the parent's session id. The format
 * and the rules below are described in schemas/claude.md.
 */

import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { COMPACTION, NOT_A_PROMPT } from '../../transcript-turns.mjs';
import { readRows } from '../jsonl.mjs';

const HEADER_BYTES = 1024 * 1024;
const OPENING_CHARS = 200;

const projectsDir = (home) => join(home, '.claude', 'projects');
const childId = (sessionId, agentId) => `${sessionId}-agent-${agentId}`;
const isMissing = (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR';

/** Hub ids from the path: a subagent is `<project>/<sessionId>/subagents/agent-<agentId>.jsonl`. */
function identify(path) {
  const name = basename(path, '.jsonl');
  const dir = dirname(path);
  if (basename(dir) !== 'subagents') return { sessionId: name, rootId: name, parentId: null };
  const rootId = basename(dirname(dir));
  return { sessionId: childId(rootId, name.replace(/^agent-/, '')), rootId, parentId: rootId };
}

/** Entries of a folder; none when it is missing or closed, so one bad folder does not hide the rest. */
function entries(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

/**
 * Most of a transcript is bookkeeping, some of it very large, so only rows that can hold a message are
 * parsed. A line does not end like an object was cut short; it is let through so that it is counted as bad.
 */
const MESSAGE_ROW = /"type"\s*:\s*"(?:user|assistant|queued_command)"/;
const accept = (line) => MESSAGE_ROW.test(line) || !line.trimEnd().endsWith('}');

const blocksOf = (row) => (Array.isArray(row.message?.content) ? row.message.content.filter((b) => b && typeof b === 'object') : []);

/** The text of a string or of a list of blocks; images and tool references have none. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

/** A user row that holds a message, not a tool's result and not something the harness added. */
const isMessage = (row) => row.type === 'user' && !row.isMeta && !blocksOf(row).some((b) => b.type === 'tool_result');

/** A message sent while the agent was working is an attachment; no user row was seen to repeat one. */
const queuedIn = (row) => (row.type === 'attachment' && row.attachment?.type === 'queued_command' ? row.attachment : null);

/** Did a person send this row? In a subagent's file nobody does: its messages come from an agent. */
function isHuman(row) {
  if (row.isSidechain) return false;
  const queued = queuedIn(row);
  if (queued) return !queued.isMeta && queued.origin?.kind === 'human';
  return isMessage(row) && (row.origin == null || row.origin.kind === 'human');
}

const contentOf = (row) => queuedIn(row)?.prompt ?? row.message?.content;

const OTHERS = 'artifact-content-authored-by-others';
const OTHERS_BLOCK = new RegExp(`<${OTHERS}\\b[^>]*(?<!/)>[\\s\\S]*?</${OTHERS}\\s*>`, 'gi');
const OTHERS_REST = new RegExp(`^[\\s\\S]*</${OTHERS}\\s*>|<${OTHERS}\\b[\\s\\S]*$`, 'gi');

/**
 * Take out text other people wrote. The tag also comes without an end (`<tag/>`), and then nothing
 * tells where that text stops, so everything after it goes; so does all before an end with no start.
 */
const withoutOthers = (text) => text.replace(OTHERS_BLOCK, '').replace(OTHERS_REST, '');

/** The prompt in this row, or null. A subagent's prompt is its task. */
function promptIn(row, isChild) {
  if (!(isChild ? isMessage(row) : isHuman(row))) return null;
  const text = withoutOthers(textOf(contentOf(row)));
  if (!text.trim()) return null;
  return isChild || !(NOT_A_PROMPT.test(text) || COMPACTION.test(text)) ? text : null;
}

/** What a call returned. Only shell tools report their two streams apart. */
function outputOf(block, result) {
  if (result && typeof result === 'object' && 'stdout' in result) {
    const text = (s) => (typeof s === 'string' ? s : '');
    return { stdout: text(result.stdout), stderr: text(result.stderr) };
  }
  const text = textOf(block.content);
  return block.is_error ? { stdout: '', stderr: text } : { stdout: text, stderr: '' };
}

export const adapter = {
  id: 'claude',
  label: 'Claude Code',
  installId: 'claude-code',
  status: 'ready',

  presence(home) {
    try {
      readdirSync(projectsDir(home));
      return 'found';
    } catch (err) {
      return isMissing(err) ? 'absent' : 'unreadable';
    }
  },

  async files(home) {
    const found = [];
    const add = (path) => {
      try {
        const st = statSync(path);
        if (st.isFile()) found.push({ path, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* deleted since it was listed */ }
    };
    for (const project of entries(projectsDir(home))) {
      const dir = join(projectsDir(home), project);
      for (const name of entries(dir)) {
        if (name.endsWith('.jsonl')) { add(join(dir, name)); continue; }
        const subagents = join(dir, name, 'subagents');
        for (const file of entries(subagents)) if (/^agent-.+\.jsonl$/.test(file)) add(join(subagents, file));
      }
    }
    return found;
  },

  /** Reads up to the first row with a working directory: that is where the session started. */
  async header(path) {
    const { sessionId, parentId } = identify(path);
    let startedAt = null;
    for await (const { row } of readRows(path, { end: HEADER_BYTES })) {
      if (!row) continue;
      startedAt ??= Date.parse(row.timestamp) || null;
      if (typeof row.cwd !== 'string' || !row.cwd) continue;
      return {
        sessionId,
        cwd: row.cwd,
        startedAt,
        version: row.version ?? null,
        parentId,
        opening: promptIn(row, Boolean(parentId))?.slice(0, OPENING_CHARS) ?? null,
      };
    }
    return { undecided: true };
  },

  async *events(path, { end } = {}) {
    const { rootId, parentId } = identify(path);
    const isChild = Boolean(parentId);
    const open = new Map(); // calls waiting for their result
    const seen = new Set(); // a transcript can repeat a call, with its result, under the same id
    const launched = new Set();
    const queuedIds = new Set();
    let hasTask = false;
    let turnId = null;
    let seq = 0;
    let rowNo = 0;

    for await (const { row, bad } of readRows(path, { end, accept })) {
      if (bad) { yield { k: 'bad' }; continue; }
      rowNo += 1;
      const ts = Date.parse(row.timestamp);

      if (row.type === 'assistant') {
        for (const block of blocksOf(row)) {
          if (block.type === 'text') {
            yield { k: 'said', ts, turnId, text: block.text };
          } else if (block.type === 'tool_use') {
            if (seen.has(block.id)) continue;
            seen.add(block.id);
            seq += 1;
            open.set(block.id, { k: 'step', id: block.id, ts, seq, turnId, cwd: row.cwd ?? null, name: block.name, input: block.input });
          } else {
            yield { k: 'unmapped', type: block.type };
          }
        }
        continue;
      }
      const queued = queuedIn(row);
      if (row.type !== 'user' && !queued) continue;

      const results = blocksOf(row).filter((b) => b.type === 'tool_result');
      for (const block of results) {
        // `toolUseResult` describes the row, so it can only be trusted when the row has one result.
        const detail = results.length === 1 ? row.toolUseResult : null;
        const call = open.get(block.tool_use_id);
        if (call) {
          open.delete(block.tool_use_id);
          yield { ...call, ...outputOf(block, detail), exitCode: null };
        }
        const agentId = detail?.agentId;
        if (typeof agentId === 'string' && agentId && !launched.has(agentId)) {
          launched.add(agentId);
          // Placed at the call, not at its result: other calls may have run while the agent worked.
          yield { k: 'child', childId: childId(rootId, agentId), ts: call?.ts ?? ts, seq: call?.seq ?? (seq += 1) };
        }
      }
      if (results.length) continue;

      if (isChild) {
        if (hasTask || !isMessage(row)) continue; // later messages to a subagent are not its task
        hasTask = true;
      } else if (queued && isHuman(row) && queued.source_uuid) {
        queuedIds.add(queued.source_uuid);
      } else if (queuedIds.has(row.uuid) || queuedIds.has(row.source_uuid)) {
        continue; // the same queued message again; equal text is not enough, people repeat "yes"
      }
      const text = promptIn(row, isChild);
      if (text !== null) {
        turnId = row.uuid ?? `row-${rowNo}`;
        yield { k: 'turn', id: turnId, ts, text };
      } else if (!isChild && isHuman(row) && !textOf(contentOf(row)).trim()) {
        turnId = null; // only an image was sent: what follows does not belong to the prompt before it
      }
    }
    // A call with no result was still made: the session was stopped, or is still running.
    for (const call of open.values()) yield { ...call, stdout: '', stderr: '', exitCode: null };
  },
};
