/**
 * transcript-turns.mjs — recover the prompt that actually preceded each captured step, from the
 * harness's own transcript on disk.
 *
 * WHY THIS EXISTS, measured:
 *
 *  - `session.mjs` keeps only the FIRST prompt of a session ("later prompts are ignored"), which
 *    was right when a session was the unit of work and is wrong now that a procedure WINDOW is.
 *    Measured on the live corpus: **112 of 119 windows display a prompt typed before that window's
 *    work began**, because only 7 are the first window of their session. One session's opening
 *    "Context Handoff: PROJ-10002" was shown on all 36 of its windows — including one that was
 *    probing LDAP in a container some 900 steps later.
 *  - `turn-seal` records timestamps only, no prompt text, and lands on **1 of 73** sessions.
 *  - Kiro-imported sessions stamp every step with the IMPORT INSTANT: all four span under 0.25
 *    seconds across up to 1,000 steps, while the real work spanned 2026-07-29 → 08-03. So their
 *    step timestamps cannot order anything, the ≥20-minute idle-gap boundary can never fire, and
 *    `day` — which `distinct-days` blocks auto-draft on — is the day of the import.
 *
 * The join is EXACT, not heuristic. Captured steps carry `tool_use_id`; both transcript formats
 * carry the same id against the tool call. Walking the transcript in order and holding the current
 * prompt gives every tool use its turn. Measured on the 1,000-step kiro session: **1000/1000 steps
 * joined**, recovering 82 prompts where the corpus had stored one, with their real timestamps.
 *
 * Read-only with respect to the transcripts. Nothing here writes to `~/.claude` or `~/.kiro`.
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { redactText } from './redact.mjs';
import { omitLong, storeText } from './capture/store-text.mjs';

/** Claude Code stores one JSONL per session under a directory named for the cwd. */
const CLAUDE_PROJECTS = join(homedir(), '.claude', 'projects');
/** Kiro CLI stores one JSONL per session, flat. */
const KIRO_SESSIONS = join(homedir(), '.kiro', 'sessions', 'cli');

/** Strip the `kiro-` prefix the importer adds; the file on disk is the bare uuid. */
export const bareSessionId = (sessionId) => String(sessionId || '').replace(/^kiro-/, '');

/**
 * Where a session's transcript lives, or null.
 *
 * Claude's project directories are named for the cwd, and a session may have been started from a
 * different one, so every project directory is searched rather than only the one that matches this
 * repo. A transcript found under another project is still this session's transcript.
 */
export function findTranscript(sessionId, { claudeRoot = CLAUDE_PROJECTS, kiroRoot = KIRO_SESSIONS } = {}) {
  const bare = bareSessionId(sessionId);
  const kiro = join(kiroRoot, `${bare}.jsonl`);
  if (existsSync(kiro)) return { path: kiro, format: 'kiro' };
  if (existsSync(claudeRoot)) {
    for (const project of readdirSync(claudeRoot)) {
      const p = join(claudeRoot, project, `${bare}.jsonl`);
      if (existsSync(p)) return { path: p, format: 'claude' };
    }
  }
  return null;
}

function readJsonl(path) {
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a truncated tail is not a reason to lose the rest */ }
  }
  return out;
}

/**
 * Slash-command envelopes and caveat blocks the harness injects as "user" messages.
 *
 * These are not the person asking for something, and treating one as a turn prompt would label a
 * window with `/clear`. Dropped rather than kept-and-flagged: no reader wants them, and a window
 * whose only preceding "prompt" was one of these is better described as having none.
 */
export const NOT_A_PROMPT = new RegExp([
  // Slash-command envelopes and their output. `local-command-stdout` carries things like
  // "Set model to Opus 5" — the harness reporting a setting change, not a person asking for work.
  '^\\s*(?:<(?:local-command-caveat|local-command-stdout|local-command-stderr',
  '|command-name|command-message|command-args',
  // The output of a command the person ran themselves.
  '|bash-stdout|bash-stderr',
  // Marks text that other people wrote.
  '|artifact-content-authored-by-others',
  // Hook and reminder injections.
  '|user-prompt-submit-hook|system-reminder',
  // Background-task completion events, delivered as user turns by the harness.
  '|task-notification)',
  // Written when the person stops the agent.
  '|\\[Request interrupted)\\b',
].join(''), 'i');

/**
 * The context-compaction summary the harness injects when a conversation is continued.
 *
 * It arrives as a user turn and is often the LONGEST text in a transcript — up to 23,000 characters
 * here — so left in place it becomes the "ask" for every window after a compaction and dominates
 * the prompt-terms facet with a recap of the whole session.
 */
export const COMPACTION = /^\s*This session is being continued from a previous conversation/i;

/**
 * A turn that is mostly PASTED OUTPUT rather than an instruction.
 *
 * Kept as a prompt — the person really did send it, and "here is my failing CI run" is a real ask —
 * but flagged, because its text is build output. Displaying 2,500 characters of yarn warnings as
 * "what was asked" tells a reader nothing, and tokenising it contributes a hundred noise terms
 * against a typical prompt's fifteen.
 */
const PASTED_OUTPUT = /\b(?:yarn install|npm install|Resolving packages|Fetching packages|Linking dependencies|unmet peer dependency|GITHUB_WORKSPACE|npm ERR!|Traceback \(most recent|error TS\d|\[\d\/\d\])\b/;

export function looksPasted(text) {
  const t = String(text || '');
  return t.length > 800 && PASTED_OUTPUT.test(t);
}

/**
 * Normalise a prompt while KEEPING ITS LINE STRUCTURE.
 *
 * Collapsing every whitespace run to a single space — which this did — turned
 * "one of our pipelines is failing on line coverage.\nRun set -euo pipefail\nComparing against…"
 * into one run-on string, destroying the only signal that separates what the person ASKED from
 * what they PASTED underneath it. Spaces and tabs collapse; newlines survive.
 */
export const clean = (t) => String(t || '')
  .replace(/[ \t]+/g, ' ')
  .replace(/\n{3,}/g, '\n\n')
  .split('\n').map((l) => l.trim()).join('\n')
  .trim();

/**
 * Lines that are program OUTPUT rather than a person writing.
 *
 * Deliberately marker-based rather than a general "does this look like prose" heuristic: a false
 * positive truncates a real instruction, which is worse than leaving a few lines of noise in.
 */
const OUTPUT_LINE = new RegExp([
  '^(?:Run |\\$ |> |\\+ )',                              // CI step headers, shell echoes
  '|^set -euo\\b|^yarn install v|^npm install\\b',
  '|^\\[\\d+/\\d+\\]',                                     // [1/4] Resolving packages…
  '|^warning "|^npm ERR!|^error TS\\d|^Traceback \\(most recent',
  '|^\\s*at [\\w$.]+ \\(|^\\s*File "',                       // stack frames
  '|^(?:PASS|FAIL|ok|not ok)\\b',
  '|^(?:Resolving|Fetching|Linking) packages',
  '|^Comparing against\\b|^Coverage\\b|^-{5,}|^={5,}',
].join(''), 'i');

/**
 * Split a turn into the instruction and the output pasted beneath it.
 *
 * "one of our pipelines is failing on line coverage" IS the ask; the 2,000 characters of CI log
 * under it are context. Showing them as the ask tells a reader nothing, and tokenising them puts a
 * hundred noise terms against a typical prompt's fifteen — so the ask is what the terms facet and
 * the labelling screen use, and the paste is kept beside it rather than thrown away.
 */
/**
 * The same markers, matched MID-LINE.
 *
 * A paste is not always on its own line: "one of our pipelines is failing on line coverage. Run set
 * -euo pipefail Comparing against main…" arrives as a single line, so the line-level split leaves
 * the command glued to the sentence. Cutting at the marker recovers the sentence, which is the ask.
 */
const MID_LINE_OUTPUT = /\b(?:Run set -euo|Run git config|yarn install v|npm install\b|npm ERR!|Resolving packages|Comparing against|Traceback \(most recent|\[\d+\/\d+\])/i;

export function splitAsk(text) {
  const lines = String(text || '').split('\n');
  const at = lines.findIndex((l) => OUTPUT_LINE.test(l));
  if (at < 0) {
    // No output LINE, but the marker may sit inside one.
    const m = MID_LINE_OUTPUT.exec(String(text || ''));
    if (!m || m.index === 0) return { ask: text, pasted: null };
    const head = String(text).slice(0, m.index).trim();
    return head ? { ask: head, pasted: String(text).slice(m.index).trim() } : { ask: text, pasted: null };
  }
  let ask = lines.slice(0, at).join('\n').trim();
  let pasted = lines.slice(at).join('\n').trim();
  // The last line of the instruction may itself end with a marker.
  const inner = MID_LINE_OUTPUT.exec(ask);
  if (inner && inner.index > 0) {
    pasted = `${ask.slice(inner.index).trim()}\n${pasted}`.trim();
    ask = ask.slice(0, inner.index).trim();
  }
  // A paste with no instruction in front of it is still an ask — "here is my failing run" — so the
  // whole thing stays the ask rather than becoming an empty one.
  return ask ? { ask, pasted } : { ask: text, pasted: null };
}

/**
 * What the AGENT said — its prose replies, not its tool calls.
 *
 * Captured steps hold tool inputs and outputs only, so a contract's `must_mention` (the refusal, the
 * confirmation gate, the drafted commit message) could be calibrated on a hand-written trace but
 * never checked against a real run, and the authoring prompt saw what the agent DID without the
 * reasoning it gave for doing it. The transcript has both.
 *
 * Each text block is anchored to the tool call it came BEFORE (`beforeToolUse`) — the agent saying
 * what it is about to do — or, when no tool call follows in the same turn, to the one it came AFTER
 * (`afterToolUse`) — the final reply. A text with neither (a turn that ran no tool) is kept with its
 * turn but joins no step.
 *
 * Redacted HERE, at extraction, with the same rules capture applies to steps: the transcript on disk
 * is raw, and every reader downstream (skill-trace output, the authoring prompt) should never have to
 * remember to do it. A text that still looks credential-shaped after redaction is DROPPED and counted,
 * never passed through — the same fail-closed rule redactStep uses.
 */
export const SAID_CHARS = 4000;

function saidCollector() {
  const all = [];
  let pending = [];            // texts waiting for the next tool call in this turn
  let lastToolUse = null;
  let dropped = 0;
  return {
    text(raw, turn, ms) {
      const stored = storeText(String(raw || '').trim(), SAID_CHARS);
      if (stored.dropped) dropped += 1;
      if (!stored.text) return;
      const { text } = stored;
      const entry = { turn: turn?.turn ?? null, ms: ms ?? null, text, beforeToolUse: null, afterToolUse: lastToolUse };
      all.push(entry);
      pending.push(entry);
    },
    toolUse(id) {
      for (const e of pending) { e.beforeToolUse = id; e.afterToolUse = null; }
      pending = [];
      lastToolUse = id;
    },
    // A new human turn: text left pending was the closing reply of the previous turn; it stays
    // anchored AFTER that turn's last tool call.
    userTurn() { pending = []; lastToolUse = null; },
    done() { return { entries: all, dropped }; },
  };
}

/**
 * A turn that CONTINUES the previous ask rather than making a new one: "yes", "go ahead",
 * "just option 1", "yes push now". Measured in one session here: most turns after the first were
 * this shape, and each read as a new, empty request when cut on its own.
 *
 * Deliberately conservative — short AND led by a continuation word. A false positive glues two real
 * asks into one window; a false negative leaves today's behaviour (a cut) in place, so the error
 * this can make is the cheaper one only when the rule stays narrow.
 */
const FOLLOW_UP_MAX_WORDS = 8;
// The WHOLE turn is an assent or a nudge — nothing new is asked.
const FOLLOW_UP_WHOLE = /^(?:ok|okay|sure|please do|please do it|do it|do that|do both|both|all of them|approved?|approve|lgtm|sounds good|perfect|great|thanks|thank you|continue|proceed|go ahead|go for it|keep going|carry on|try again|retry|(?:just )?option \d+|the (?:first|second|third) one?)$/;
// Led by an assent, followed by at most a few words that point back at the proposal ("yes build all
// 3", "yes do it all"). `please`, `commit`, `push` and `ok` are NOT leaders: "please test the fix
// locally", "commit and push" and "okay lets fix it" were each a new instruction in the corpus.
const FOLLOW_UP_LEAD = /^(?:yes|yeah|yep|yup|continue|proceed|go ahead|try again|retry|do it)\b/;

export function isFollowUp(ask) {
  const t = String(ask || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.split(' ').length > FOLLOW_UP_MAX_WORDS) return false;
  return FOLLOW_UP_WHOLE.test(t) || FOLLOW_UP_LEAD.test(t);
}

/** Kiro: `{version, kind: 'Prompt'|'AssistantMessage'|'ToolResults', data}`. */
function parseKiro(rows) {
  const turns = [];
  const byToolUse = new Map();
  const said = saidCollector();
  let current = null;
  for (const row of rows) {
    if (row.kind === 'AssistantMessage') {
      for (const c of row.data?.content || []) {
        if (c?.kind === 'text') said.text(c.data, current, (row.data?.meta?.timestamp || 0) * 1000 || current?.ms || null);
        else if (c?.kind === 'toolUse' && c.data?.toolUseId) said.toolUse(c.data.toolUseId);
      }
      continue;
    }
    if (row.kind === 'Prompt') {
      said.userTurn();
      const text = clean((row.data?.content || []).filter((c) => c.kind === 'text').map((c) => c.data).join(' '));
      if (!text || NOT_A_PROMPT.test(text) || COMPACTION.test(text)) continue;
      // `meta.timestamp` is unix SECONDS and is the only real clock these sessions have — the
      // captured step timestamps are all the import instant.
      const ms = (row.data?.meta?.timestamp || 0) * 1000 || null;
      const split = splitAsk(text);
      current = {
        turn: turns.length + 1, text, ms, ask: split.ask, pastedTail: split.pasted,
        pasted: looksPasted(text) && !split.pasted,
      };
      turns.push(current);
      continue;
    }
    if (row.kind === 'ToolResults') {
      for (const c of row.data?.content || []) {
        const id = c?.data?.toolUseId;
        if (id && current) byToolUse.set(id, current);
      }
    }
  }
  return { turns, byToolUse, said: said.done() };
}

/** Claude Code: `{type: 'user'|'assistant', message, timestamp}`; tool calls are `tool_use` blocks. */
function parseClaude(rows) {
  const turns = [];
  const byToolUse = new Map();
  const said = saidCollector();
  let current = null;
  for (const row of rows) {
    if (row.type === 'user' && typeof row.message?.content === 'string') {
      const text = clean(row.message.content);
      if (!text || NOT_A_PROMPT.test(text) || COMPACTION.test(text)) continue;
      said.userTurn();
      const split = splitAsk(text);
      current = {
        turn: turns.length + 1,
        text,
        ms: Date.parse(row.timestamp) || null,
        ask: split.ask,
        pastedTail: split.pasted,
        pasted: looksPasted(text) && !split.pasted,
      };
      turns.push(current);
      continue;
    }
    if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
      for (const c of row.message.content) {
        if (c?.type === 'tool_use' && c.id) {
          if (current) byToolUse.set(c.id, current);
          said.toolUse(c.id);
        } else if (c?.type === 'text') {
          said.text(c.text, current, Date.parse(row.timestamp) || null);
        }
      }
    }
  }
  return { turns, byToolUse, said: said.done() };
}

const noTranscript = () => ({ found: false, turns: [], byToolUse: new Map(), said: { entries: [], dropped: 0 }, format: null, path: null });

/**
 * A record the scanner built already holds everything its transcript had, redacted. Reading the file
 * again would load it whole into one string, which fails outright on the largest ones (over 1 GB).
 */
const isScanRecord = (session) => session?.capture?.by === 'scan';

/**
 * Every turn of one session's transcript, and the map from tool-use id to the turn it belongs to.
 *
 * Returns `{ found: false }` rather than throwing when no transcript is on disk — a session whose
 * transcript has been cleaned up is not an error, and the caller reports the gap.
 */
export function loadTranscriptTurns(sessionId, opts = {}) {
  const located = opts.transcript || findTranscript(sessionId, opts);
  if (!located) return noTranscript();
  const rows = readJsonl(located.path);
  const parsed = located.format === 'kiro' ? parseKiro(rows) : parseClaude(rows);
  return { found: true, ...parsed, format: located.format, path: located.path };
}

/**
 * Attach the real turn to every step of a captured session.
 *
 * Returns the enrichment rather than mutating: `{ steps: [{turnIndex, promptText, turnMs}], joined,
 * total, turns }`. A step whose id is absent from the transcript gets `turnIndex: null` — never a
 * guessed neighbour, because a wrong prompt on a window is exactly the failure being fixed.
 */
/** Map each tool-use id to what the agent said before and after it. */
function saidMaps(said) {
  const before = new Map();
  const after = new Map();
  for (const e of said.entries) {
    const [map, id] = e.beforeToolUse ? [before, e.beforeToolUse] : [after, e.afterToolUse];
    if (!id) continue;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(e.text);
  }
  return { before, after };
}

/** The stored turns, shaped like parsed transcript turns, plus a step-index → turn map. */
function storedTurnView(session) {
  const turns = (session.turns || []).map((t) => ({
    turn: t.turn, text: t.ask, ask: t.ask, pastedTail: t.pastedTail, pasted: t.pasted, ms: t.ms, followUp: t.followUp,
  }));
  const byIndex = new Map();
  for (const t of session.turns || []) {
    const view = turns.find((x) => x.turn === t.turn);
    for (const [a, b] of t.stepRuns || []) for (let i = a; i <= b; i++) byIndex.set(i, view);
  }
  return { turns, byIndex };
}

export function enrichSteps(session, opts = {}) {
  const loaded = isScanRecord(session) ? noTranscript() : loadTranscriptTurns(session.sessionId, opts);
  const { byToolUse, said, format, path } = loaded;
  const found = loaded.found;
  // Transcript gone: the turns stored at finalize stand in for it. `source` says which answered, so
  // a stored reading is never reported as a live transcript join.
  const stored = !found && session.turns?.length ? storedTurnView(session) : null;
  const turns = found ? loaded.turns.map((t) => ({ ...t, followUp: isFollowUp(t.ask ?? t.text) })) : (stored?.turns ?? []);
  const { before, after } = saidMaps(said);
  const steps = (session.steps || []).map((st, i) => {
    const t = found ? byToolUse.get(st.tool_use_id) : (stored?.byIndex.get(i) ?? null);
    // What the agent said just before this call, and — for a turn's last call — the reply after it.
    // The transcript wins while it exists (a session can grow after finalize); once the harness has
    // deleted it, the copy stored on the step at finalize (`step.said`) is what remains.
    const saidBefore = found ? (before.get(st.tool_use_id) || []) : (st.said?.before || []);
    const saidAfter = found ? (after.get(st.tool_use_id) || []) : (st.said?.after || []);
    return t
      ? {
        turnIndex: t.turn,
        promptText: t.ask ?? t.text,
        promptPastedTail: t.pastedTail ?? null,
        turnMs: t.ms,
        promptPasted: Boolean(t.pasted),
        promptFollowUp: Boolean(t.followUp ?? isFollowUp(t.ask ?? t.text)),
        saidBefore, saidAfter,
      }
      : { turnIndex: null, promptText: null, promptPastedTail: null, turnMs: null, promptPasted: false, saidBefore, saidAfter };
  });
  const joined = steps.filter((s) => s.turnIndex !== null).length;
  const saidJoined = steps.filter((s) => s.saidBefore.length || s.saidAfter.length).length;
  return {
    found, format, path, turns, steps, joined, total: steps.length,
    // Where the turns came from: the live transcript, the copy stored at finalize, or nowhere.
    turnsSource: found ? 'transcript' : stored ? 'stored' : 'none',
    // Agent prose: how many texts the transcript held, how many were dropped as credential-shaped,
    // and how many steps carry any. Reported so "no text" can be told apart from "no transcript".
    said: {
      source: found ? 'transcript' : saidJoined ? 'stored' : 'none',
      texts: found ? said.entries.length : (session.agentText?.texts ?? null),
      dropped: found ? said.dropped : (session.agentText?.dropped ?? null),
      stepsWithText: saidJoined,
    },
    // Named so a partial join can never read as a complete one.
    coverage: steps.length ? joined / steps.length : 0,
  };
}

/** Caps for stored turn text. Storage, not display: long enough for any real instruction, short
 *  enough that a pasted build log cannot bloat every record. */
const ASK_CHARS = 8000;
const PASTE_CHARS = 4000;
export const REPLY_CHARS = 4000;

/**
 * One prompt, reduced to what is stored, or null when nothing is left of it. The whole text is redacted
 * before it is split into ask and pasted output, because the split is a cut too.
 */
export function storePrompt(raw) {
  let text = '';
  let dropped = 0;
  try { text = clean(redactText(omitLong(raw)).text); } catch { dropped = 1; }
  if (!text && !dropped) return null;
  const split = splitAsk(text);
  const ask = storeText(split.ask, ASK_CHARS);
  const paste = storeText(split.pasted, PASTE_CHARS);
  return {
    ask: ask.text,
    pastedTail: paste.text,
    pasted: looksPasted(text) && !split.pasted,
    followUp: isFollowUp(split.ask),
    dropped: dropped + Number(ask.dropped) + Number(paste.dropped),
  };
}

/**
 * The transcript, reduced to what the pipeline reads, stored on the session so it outlives the
 * harness's own retention (Claude Code deletes transcripts after `cleanupPeriodDays`, 30 by default:
 * measured, 18 of 35 real Claude sessions had already lost theirs).
 *
 *  - `steps[].said`  what the agent said before / after each tool call.
 *  - `turns[]`       one entry per user prompt, to the next: the ask (and any pasted output under
 *                    it), when it was sent, the steps it ran (`stepRuns`, index runs of the steps the
 *                    transcript joins — a reference, steps are not copied; `stepStart`/`stepEnd` are
 *                    its outer bounds, for reading), the agent's reply that no tool call followed (which is
 *                    the ONLY place a no-tool answer lives), and `followUp` when it continues the
 *                    previous ask. A session is a working day; a turn is one thing that was asked.
 *  - `agentText`     a summary of the above, and where it came from.
 *
 * All text is redacted here; a string still credential-shaped is stored as null and counted.
 * Returns null when the transcript is not on disk, and for a scan record, whose parts are stored already.
 */
export function withStoredTranscriptParts(session, opts = {}) {
  if (isScanRecord(session)) return null;
  const { found, turns, byToolUse, said, format } = loadTranscriptTurns(session.sessionId, opts);
  if (!found) return null;
  const { before, after } = saidMaps(said);
  let stepsWithText = 0;
  // The steps each turn ran, as index RUNS of steps the transcript actually joins. Not one
  // start..end range: subagent steps sit between a turn's own steps and do not join, and a range
  // would assign them a turn the live join never does — the stored view must read exactly as the
  // transcript did, never better by inference.
  const runsByTurn = new Map();
  const steps = (session.steps || []).map((st, i) => {
    const t = byToolUse.get(st.tool_use_id);
    if (t) {
      const runs = runsByTurn.get(t.turn) || [];
      const last = runs[runs.length - 1];
      if (last && last[1] === i - 1) last[1] = i; else runs.push([i, i]);
      runsByTurn.set(t.turn, runs);
    }
    const b = before.get(st.tool_use_id) || [];
    const a = after.get(st.tool_use_id) || [];
    const { said: _old, ...rest } = st;
    if (!b.length && !a.length) return rest;
    stepsWithText += 1;
    return { ...rest, said: { before: b, after: a } };
  });
  let droppedTurnText = 0;
  const storedTurns = turns.map((t) => {
    const prompt = storePrompt(t.text);
    // The reply is every text in this turn that no tool call came after: the closing answer, or the
    // whole answer of a turn that ran no tool. Already redacted at extraction.
    const replyText = said.entries.filter((e) => e.turn === t.turn && !e.beforeToolUse).map((e) => e.text).join('\n\n');
    const reply = storeText(replyText, REPLY_CHARS);
    droppedTurnText += (prompt?.dropped ?? 0) + Number(reply.dropped);
    const runs = runsByTurn.get(t.turn) || [];
    return {
      turn: t.turn,
      ms: t.ms ?? null,
      ask: prompt?.ask ?? null,
      pastedTail: prompt?.pastedTail ?? null,
      pasted: Boolean(prompt?.pasted),
      followUp: Boolean(prompt?.followUp),
      stepStart: runs.length ? runs[0][0] : null,
      stepEnd: runs.length ? runs[runs.length - 1][1] : null,
      stepRuns: runs,
      reply: reply.text,
    };
  });
  return {
    steps,
    turns: storedTurns,
    agentText: {
      source: format,
      capturedAt: new Date().toISOString(),
      texts: said.entries.length,
      dropped: said.dropped + droppedTurnText,
      stepsWithText,
      turns: storedTurns.length,
    },
  };
}

/**
 * Enrichment is CACHED per session: a transcript is up to 9 MB and a corpus pass asks for the same
 * session once per window. Keyed by session id and step count, so a re-captured session re-reads.
 */
const _cache = new Map();

export function enrichSessionCached(session, opts = {}) {
  // An explicit transcript is part of the key: a lookup with one must never be answered from a
  // cached default-root lookup of the same session that found nothing.
  const key = `${session.sessionId}:${(session.steps || []).length}:${opts.transcript?.path ?? ''}`;
  if (!_cache.has(key)) _cache.set(key, enrichSteps(session, opts));
  return _cache.get(key);
}

export function __resetTranscriptCache() { _cache.clear(); }

/**
 * The turns a procedure window actually spans.
 *
 * A window is a slice of steps, and those steps may cross more than one turn — a user turn cuts a
 * boundary only where its timestamp lands between two runs, and a window can still legitimately
 * span several turns (absorption, size-pressure re-cuts). So this reports every turn the window
 * touches, with the FIRST as the one that opened it, rather than pretending a window has exactly
 * one prompt.
 *
 * `asked` is the honest answer to "what was asked here": the prompt that opened the window. When no
 * step in the window joined to a turn it is `null` — never the session's opening prompt, which is
 * the substitution this module exists to stop.
 */
export function windowTurns(motif, session, opts = {}) {
  const enrichment = opts.enrichment || enrichSessionCached(session, opts);
  const from = motif.startStep ?? 0;
  const to = motif.endStep ?? -1;
  const slice = enrichment.steps.slice(from, to + 1).filter((s) => s.turnIndex !== null);
  const seen = new Map();
  for (const s of slice) {
    if (!seen.has(s.turnIndex)) {
      seen.set(s.turnIndex, {
        turn: s.turnIndex,
        text: s.promptText,
        pastedTail: s.promptPastedTail,
        ms: s.turnMs,
        pasted: s.promptPasted,
        followUp: Boolean(s.promptFollowUp),
      });
    }
  }
  const turns = [...seen.values()].sort((a, b) => a.turn - b.turn);
  // A window that opens on a follow-up ("yes", "go ahead") was asked by the turn that follow-up
  // continues. Reporting "yes" as what was asked is the exact failure a stored turn exists to fix.
  const first = turns[0];
  let asked = first?.text ?? null;
  let askedTurn = first?.turn ?? null;
  let continues = null;
  if (first?.followUp) {
    const prior = (enrichment.turns || []).filter((t) => t.turn < first.turn && !t.followUp).pop();
    if (prior) {
      asked = prior.ask ?? prior.text ?? null;
      askedTurn = prior.turn;
      continues = { turn: first.turn, text: first.text };
    }
  }
  return {
    turns,
    asked,
    askedTurn,
    // Set when the window opened on a follow-up: the words that continued the ask above.
    askedFollowUp: continues,
    // The ask is mostly pasted output. Shown compactly rather than as a wall, and excluded from the
    // prompt-terms facet, where a build log would contribute a hundred meaningless tokens.
    askedIsPasted: Boolean(turns[0]?.pasted),
    // Program output that came glued beneath the instruction. Kept beside the ask, never inside it.
    askedPastedTail: turns[0]?.pastedTail ?? null,
    // The real clock. For a kiro-imported session the captured step timestamps are all the import
    // instant, so this is the only true time the window has.
    startedMs: turns[0]?.ms ?? null,
    day: turns[0]?.ms ? new Date(turns[0].ms).toISOString().slice(0, 10) : null,
    spansTurns: turns.length,
    // Coverage of THIS window, not of the session: a window can sit entirely inside the subagent
    // steps that do not appear in the main transcript.
    joined: slice.length,
    total: Math.max(0, to - from + 1),
    // What the agent said inside the window, in step order, each tied to the step it was said
    // before or after. Already redacted at extraction.
    said: windowSaid(enrichment, from, to),
  };
}

/** The agent's prose across steps [from..to], in order: `{ step, when: 'before'|'after', text }`. */
export function windowSaid(enrichment, from, to) {
  const out = [];
  const steps = enrichment?.steps || [];
  for (let i = Math.max(0, from); i <= to && i < steps.length; i++) {
    for (const text of steps[i].saidBefore || []) out.push({ step: i, when: 'before', text });
    for (const text of steps[i].saidAfter || []) out.push({ step: i, when: 'after', text });
  }
  return out;
}
