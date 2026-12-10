/**
 * kiro/adapter.mjs — fold a Kiro CLI session into the SAME step payloads Claude capture produces.
 *
 * The whole point is parity: a Kiro tool event is mapped to the Claude-shaped payload
 * `{ session_id, cwd, tool_name, tool_use_id, tool_input, tool_response }` and handed to the exact
 * same `appendStepToSession` — so redaction, spooling, finalize, classify, and context-resolve are
 * one code path, not a fork. This module only translates; it stores nothing itself.
 *
 * Kiro's native transcript (~/.kiro/sessions/cli/<uuid>.jsonl) is line-delimited
 * `{version, kind, data}`. We care about ToolResults (the executed tools) and Prompt (the user's
 * message — a signal Claude capture never sees). See schemas/kiro.md for the schema.
 *
 * Tool names are mapped to their Claude equivalents (ExecuteCmd→Bash, FileWrite→Write, …) and MCP
 * calls to `mcp__<server>__<tool>`, so downstream classification/session-facets — which key off
 * tool names — behave identically for a Kiro session and a Claude one. Input/response field names
 * are chosen to match redact.mjs's TOOL_INPUT_TEXT_FIELDS / TOOL_RESPONSE_TEXT_FIELDS, so the live
 * hook path redacts Kiro output exactly as it redacts Claude's.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

export const KIRO_SESSIONS_DIR = join(homedir(), '.kiro', 'sessions', 'cli');

/** Map a Kiro BuiltIn tool name + its payload to { tool_name, tool_input, cwd }. Returns null for
 *  tools we deliberately don't fold (no BuiltIn kind, or a non-actionable meta tool). */
export function mapKiroTool(name, payload) {
  const p = payload || {};
  switch (name) {
    case 'ExecuteCmd':
      return { tool_name: 'Bash', tool_input: { command: p.command }, cwd: p.working_dir };
    case 'FileWrite':
      // command is create/append/replace; path + content are the redactable fields.
      return { tool_name: 'Write', tool_input: { file_path: p.path, content: p.content } };
    case 'FileRead': {
      const op = Array.isArray(p.operations) && p.operations[0] ? p.operations[0] : {};
      return { tool_name: 'Read', tool_input: { file_path: op.path } };
    }
    case 'Grep':
      return { tool_name: 'Grep', tool_input: { pattern: p.pattern ?? p.query, path: p.path } };
    case 'Mcp':
      // Match Claude's MCP tool naming so context_resolve etc. are recognised identically.
      return { tool_name: `mcp__${p.serverName}__${p.toolName}`, tool_input: p.params || {} };
    case 'Task':
      return { tool_name: 'Task', tool_input: { task: JSON.stringify(p.tasks ?? p) } };
    case 'Code':
      return { tool_name: 'Code', tool_input: { content: p.content ?? p.code } };
    default:
      // Summary, AgentCrew, and any unknown/non-BuiltIn kind carry no tool signal worth folding.
      return null;
  }
}

/** Pull the { tool_name, tool_input, cwd } out of one `results` entry, or null. */
function toolFromResult(entry) {
  const kind = entry?.tool?.kind || {};
  const builtIn = kind.BuiltIn;
  if (!builtIn) return null;
  const name = Object.keys(builtIn)[0];
  return mapKiroTool(name, builtIn[name]);
}

/** Flatten a Kiro result object into a Claude-shaped tool_response { stdout, stderr }. */
function responseFromResult(entry) {
  const result = entry?.result || {};
  if (result.Error != null) {
    const err = typeof result.Error === 'string' ? result.Error : JSON.stringify(result.Error);
    return { tool_response: { stderr: err }, ok: false };
  }
  const items = result.Success?.items || [];
  let stdout = '';
  let stderr = '';
  for (const it of items) {
    const j = it?.Json;
    if (j) { stdout += j.stdout || ''; stderr += j.stderr || ''; }
    else if (typeof it?.Text === 'string') { stdout += it.Text; }
  }
  return { tool_response: { stdout, stderr }, ok: true };
}

/** One ToolResults event → zero or more Claude-shaped payloads (an event can hold several tools). */
export function kiroResultsToPayloads(event, sessionId, { repoCwd = null } = {}) {
  const results = event?.data?.results || {};
  const payloads = [];
  for (const [toolUseId, entry] of Object.entries(results)) {
    const mapped = toolFromResult(entry);
    if (!mapped) continue;
    const { tool_response } = responseFromResult(entry);
    // Kiro's working_dir is often "." (relative to the session cwd); fall back to the detected repo
    // root so appendStepToSession records a meaningful repoName.
    const cwd = mapped.cwd && mapped.cwd !== '.' ? mapped.cwd : repoCwd;
    payloads.push({
      session_id: sessionId,
      cwd,
      tool_name: mapped.tool_name,
      tool_use_id: toolUseId,
      tool_input: mapped.tool_input,
      tool_response,
    });
  }
  return payloads;
}

/** The user's prompt text from a Prompt event (concatenated text parts), or null. */
export function promptText(event) {
  const parts = event?.data?.content || [];
  const text = parts.map((c) => (typeof c?.data === 'string' ? c.data : '')).join('').trim();
  return text || null;
}

/** Best-effort repo root for the session: the workspaceUri of the first MCP call that carries one.
 *  Used only to give relative working_dirs a real cwd; null when nothing indicates it. */
export function detectRepoCwd(events) {
  for (const e of events) {
    if (e?.kind !== 'ToolResults') continue;
    for (const entry of Object.values(e?.data?.results || {})) {
      const uri = entry?.tool?.kind?.BuiltIn?.Mcp?.params?.workspaceUri;
      if (typeof uri === 'string' && uri.startsWith('file://')) return uri.slice('file://'.length);
    }
  }
  return null;
}

/** The first prompt each child of one launch receives: one per stage, the stage's
 *  `prompt_template` with `{task}` filled in; a launch with no stages sends `task` as-is. */
function launchPrompts(crew) {
  const task = typeof crew?.task === 'string' ? crew.task : '';
  const stages = Array.isArray(crew?.stages) ? crew.stages : [];
  const rendered = stages
    .map((s) => (typeof s?.prompt_template === 'string' ? s.prompt_template.split('{task}').join(task) : null))
    .filter(Boolean);
  return rendered.length ? rendered : [task];
}

/**
 * Where each subagent was launched, in transcript order: the prompt a child of that launch starts
 * with, and the tool_use_id of the last folded step before it — the anchor its steps are spliced
 * after. The launch itself (`AgentCrew`) is not folded as a step, so the anchor is the step the
 * parent had run just before; null when the launch came before any folded step.
 *
 * One entry per CHILD, not per launch: a multi-stage launch (e.g. three repo-explorers) starts one
 * child per stage, each with its own rendered prompt. Launches are read from the assistant's tool
 * call as well as from the result, keyed by tool_use_id, because an interrupted launch can start
 * children without a result ever being written.
 */
export function subagentLaunches(jsonlText) {
  const launches = [];
  const seen = new Set();
  let lastFolded = null;
  const add = (toolUseId, crew) => {
    if (!crew || seen.has(toolUseId)) return;
    seen.add(toolUseId);
    for (const task of launchPrompts(crew)) launches.push({ task, afterToolUseId: lastFolded });
  };
  for (const line of jsonlText.split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (e?.kind === 'AssistantMessage') {
      for (const c of e?.data?.content || []) {
        if (c?.kind === 'toolUse' && c.data?.name === 'subagent') add(c.data.toolUseId, c.data.input);
      }
    } else if (e?.kind === 'ToolResults') {
      for (const [toolUseId, entry] of Object.entries(e?.data?.results || {})) {
        const crew = entry?.tool?.kind?.BuiltIn?.AgentCrew;
        if (crew) add(toolUseId, crew);
        else if (toolFromResult(entry)) lastFolded = toolUseId;
      }
    }
  }
  return launches;
}

/** The parent session uuid from Kiro's `<uuid>.json` sidecar, or null. `session_created_reason` is
 *  NOT used: it reads "subagent" on every session on a real install, top-level ones included. */
export function parentSessionUuid(sidecarText) {
  try {
    const id = JSON.parse(sidecarText)?.parent_session_id;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * Fold a whole Kiro transcript (used for on-disk backfill and by the tests). Returns the detected
 * repo cwd, the user prompts, and the ordered Claude-shaped step payloads. Storing them goes through
 * the shared appendStepToSession — this function does not touch disk.
 */
export function foldKiroTranscript(jsonlText, sessionId) {
  const events = jsonlText.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const repoCwd = detectRepoCwd(events);
  const prompts = [];
  const payloads = [];
  for (const e of events) {
    if (e?.kind === 'Prompt') { const t = promptText(e); if (t) prompts.push(t); }
    else if (e?.kind === 'ToolResults') payloads.push(...kiroResultsToPayloads(e, sessionId, { repoCwd }));
  }
  return { repoCwd, prompts, payloads };
}
