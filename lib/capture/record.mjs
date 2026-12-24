/**
 * record.mjs — turn one agent session's event stream into a stored session record.
 *
 * One path for every agent: an adapter only translates its own format into events, and everything
 * that decides what may be stored happens here, in a fixed order:
 *
 *   order and trim -> replace oversized strings -> REDACT -> cut to length -> verify again -> admit
 *
 * Redaction comes before the cut because a cut can split a secret into two halves no rule
 * recognises. The check after the cut exists because cutting makes new text. Anything that fails, or
 * throws, is dropped and counted; it is never stored as it was.
 *
 * Events, all plain objects, `ts` in epoch milliseconds:
 *   { k:'turn', id, ts, text, followUp? }
 *   { k:'said', ts, turnId, text }
 *   { k:'step', id, ts, seq, turnId, cwd|null, name, input, stdout, stderr, exitCode|null }
 *   { k:'child', childId, ts, seq }
 *   { k:'unmapped', type }   { k:'bad' }
 */

import { realpathSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { getConfig } from '../config.mjs';
import { redactStep, redactText, verifyNoCredentials } from '../redact.mjs';
import { syntheticCwdReason } from '../session-provenance.mjs';
import { REPLY_CHARS, SAID_CHARS, storePrompt } from '../transcript-turns.mjs';
import { admitRecord, leftovers, logDropped, loggableId } from './admit.mjs';
import { cutMiddle, omitLong, storeText } from './store-text.mjs';

/** Raise when a change here should make already recorded sessions be recorded again. */
export const RECORDER_VERSION = 2;

export const DEFAULT_LIMITS = {
  maxStepsPerSession: 2000,
  maxTurnsPerSession: 500,
  maxInputChars: 4000,
  maxOutputChars: 2000,
};

/** redactDeep stops at this depth and returns what lies below it unredacted, so nothing may. */
const MAX_DEPTH = 12;
/** Entries kept of one list or object: each costs a pass of every rule, however short it is. */
const MAX_ENTRIES = 2000;
/** The job runs inside the web process: hand control back this often. */
const YIELD_EVERY = 50;
const MAX_UNMAPPED_TYPES = 50;

/** Rebuild a value with every string passed through `fn`, keeping the first `max` entries of each list or
 *  object and saying how many were left out. */
function mapStrings(value, fn, { depth = 0, max = Infinity } = {}) {
  if (typeof value === 'string') return fn(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[omitted: nested too deep]';
  const each = (v) => mapStrings(v, fn, { depth: depth + 1, max });
  if (Array.isArray(value)) {
    const kept = value.slice(0, max).map(each);
    return value.length > max ? [...kept, `[omitted: ${value.length - max} more entries]`] : kept;
  }
  const entries = Object.entries(value);
  const kept = entries.slice(0, max).map(([k, v]) => [k, each(v)]);
  if (entries.length > max) kept.push(['[omitted]', `${entries.length - max} more entries`]);
  return Object.fromEntries(kept);
}

/** Redact, cut, verify one step: `{ step }`, or `{ reason, ruleIds }` when it must be dropped. */
function storeStep(ev, limits) {
  try {
    const raw = {
      type: 'step',
      ts: new Date(ev.ts).toISOString(),
      tool_name: ev.name,
      tool_use_id: typeof ev.id === 'string' ? ev.id : null,
      tool_input: ev.input,
      tool_response: { stdout: ev.stdout, stderr: ev.stderr, ...(ev.exitCode === null ? {} : { exit_code: ev.exitCode }) },
    };
    const redacted = redactStep(raw);
    if (redacted.dropped) return { reason: redacted.reason, ruleIds: redacted.ruleIds };
    const { tool_response: response, ...rest } = redacted.step;
    const step = {
      ...mapStrings(rest, (s) => cutMiddle(s, limits.maxInputChars)),
      tool_response: mapStrings(response, (s) => cutMiddle(s, limits.maxOutputChars)),
    };
    const ruleIds = leftovers(step);
    return ruleIds.length ? { reason: 'verify-failed', ruleIds } : { step };
  } catch {
    return { reason: 'redact-error' }; // the error may quote the content, so it is not kept
  }
}

/** `capture.matcher` as the hooks apply it: the whole tool name must match; empty or `*` is every tool. */
function toolFilter(matcher) {
  if (!matcher || matcher === '*') return () => true;
  const re = new RegExp(`^(?:${matcher})$`);
  return (name) => re.test(name);
}

/** Is a step's working directory inside the start directory or a recording folder? */
function folderCheck(startCwd, allowedRoots) {
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const start = typeof startCwd === 'string' && isAbsolute(startCwd) ? resolve(startCwd) : null;
  const roots = [start, ...allowedRoots].filter(Boolean).flatMap((r) => [resolve(r), real(resolve(r))]);
  const known = new Map();
  return (cwd) => {
    if (cwd == null) return true;
    if (typeof cwd !== 'string' || (!isAbsolute(cwd) && !start)) return false;
    if (!known.has(cwd)) {
      const path = isAbsolute(cwd) ? resolve(cwd) : resolve(start, cwd);
      known.set(cwd, [path, real(path)].some((p) => roots.some((r) => p === r || p.startsWith(r.endsWith('/') ? r : `${r}/`))));
    }
    return known.get(cwd);
  };
}

const byTime = (a, b) => a.ts - b.ts || a.seq - b.seq || a.n - b.n;

/** Append while keeping only the newest `max`, without holding more than twice that many. */
function newest(max) {
  let items = [];
  let trimmed = 0;
  const trim = () => {
    items.sort(byTime);
    if (items.length > max) { trimmed += items.length - max; items = items.slice(-max); }
  };
  return {
    push(item) { items.push(item); if (items.length >= max * 2) trim(); },
    done() { trim(); return { items, trimmed }; },
  };
}

function usableLimits(limits) {
  return Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([k, v]) => [k, Number.isInteger(limits?.[k]) && limits[k] > 0 ? limits[k] : v]));
}

/** A short label from the transcript (an item type, a version), or null when it is anything else. */
function safeLabel(value) {
  const s = String(value ?? '');
  return /^[\w.:+-]{1,64}$/.test(s) && redactText(s).text === s && verifyNoCredentials(s).clean ? s : null;
}

/**
 * Build one record and pass it through the admission check.
 *
 * `folder` is the matched folder (`{ key, path }`), `allowedRoots` the paths of every folder that
 * records, `harness` the adapter id, `sourceFp` the fingerprint of the file read.
 *
 * Returns `{ record, children }`, where each child is `{ childId, anchorToolUseId }`, or
 * `{ record: null, reason, children: [] }` with reason `no-steps`, `verify-failed` or `unreadable`.
 */
export async function buildRecord({
  header, events, folder, allowedRoots = [], limits, matcher = getConfig().capture.matcher, harness, sourceFp = null,
}) {
  const max = usableLimits(limits);
  const wanted = toolFilter(matcher);
  const inside = folderCheck(header.cwd, allowedRoots);
  const logId = loggableId(header.sessionId);
  const isChild = Boolean(header.parentId);

  const kept = newest(max.maxStepsPerSession);
  const keptTurns = newest(max.maxTurnsPerSession);
  const marks = []; // every tool call, stored or not: what the agent said is placed against all of them
  const said = [];
  const launches = [];
  const unmapped = new Map();
  let childPrompt = null;
  let badLines = 0;
  let outsideSteps = 0;
  let droppedText = 0;
  let lastTs = typeof header.startedAt === 'number' ? header.startedAt : Date.parse(header.startedAt);
  let n = 0;
  let work = 0;
  const breathe = async () => { work += 1; if (work % YIELD_EVERY === 0) await nextTick(); };

  try {
    for await (const ev of events) {
      if (ev.k === 'bad') { badLines += 1; continue; }
      if (ev.k === 'unmapped') {
        const label = safeLabel(ev.type) ?? 'other';
        const type = unmapped.has(label) || unmapped.size < MAX_UNMAPPED_TYPES ? label : 'other';
        unmapped.set(type, (unmapped.get(type) || 0) + 1);
        continue;
      }
      // An event with no usable time takes its predecessor's, which keeps it in file order.
      const ts = typeof ev.ts === 'number' && !Number.isNaN(new Date(ev.ts).getTime()) ? ev.ts : lastTs;
      if (!Number.isFinite(ts)) { badLines += 1; continue; }
      lastTs = ts;
      n += 1;
      // Text with no `seq` sorts before a call at the same instant: it announced that call.
      const at = { ts, seq: Number.isFinite(ev.seq) ? ev.seq : -1, n };

      if (ev.k === 'step') {
        const mark = { ...at, turnId: ev.turnId ?? null, step: null };
        marks.push(mark);
        if (!inside(ev.cwd)) { outsideSteps += 1; continue; }
        if (typeof ev.name !== 'string' || !wanted(ev.name)) continue;
        const text = (s) => (typeof s === 'string' ? omitLong(s) : '');
        kept.push({
          ...at,
          mark,
          id: ev.id,
          name: ev.name,
          input: ev.input && typeof ev.input === 'object' ? mapStrings(ev.input, omitLong, { depth: 1, max: MAX_ENTRIES }) : {},
          stdout: text(ev.stdout),
          stderr: text(ev.stderr),
          exitCode: Number.isFinite(ev.exitCode) ? ev.exitCode : null,
        });
      } else if (ev.k === 'turn' && typeof ev.text === 'string') {
        // A subagent's first message is its task, not a person speaking: a prompt, and no turn.
        if (isChild && childPrompt) continue;
        const prompt = storePrompt(ev.text);
        await breathe();
        if (!prompt) continue;
        const turn = { ...prompt, id: ev.id ?? null, ts, followUp: ev.followUp === true || prompt.followUp };
        if (isChild) { childPrompt = turn; droppedText += turn.dropped; } else keptTurns.push({ ...at, turn });
      } else if (ev.k === 'said') {
        const { text, dropped } = storeText(typeof ev.text === 'string' ? ev.text.trim() : null, SAID_CHARS);
        await breathe();
        if (dropped) droppedText += 1;
        if (text) said.push({ ...at, turnId: ev.turnId ?? null, text });
      } else if (ev.k === 'child' && loggableId(ev.childId)) {
        launches.push({ ...at, childId: ev.childId });
      }
    }
  } catch {
    return { record: null, reason: 'unreadable', children: [] };
  }

  const { items: rawSteps, trimmed: trimmedSteps } = kept.done();
  const steps = [];
  const stepAt = []; // the ordering key of steps[i]
  let droppedSteps = 0;
  for (const raw of rawSteps) {
    const { step, reason, ruleIds } = storeStep(raw, max);
    await breathe();
    if (!step) {
      droppedSteps += 1;
      logDropped({ sessionId: logId, kind: 'step', reason, ruleIds });
      continue;
    }
    raw.mark.step = step;
    steps.push(step);
    stepAt.push(raw);
  }
  if (steps.length === 0) return { record: null, reason: 'no-steps', children: [] };

  const replies = placeSaid(said, marks);

  // Index RUNS over the steps that were kept, so a reader finds exactly the calls a turn made.
  const turns = keptTurns.done().items.map((t) => t.turn);
  const runsById = new Map();
  stepAt.forEach(({ mark }, i) => {
    if (mark.turnId === null) return;
    const runs = runsById.get(mark.turnId) || [];
    const last = runs[runs.length - 1];
    if (last && last[1] === i - 1) last[1] = i; else runs.push([i, i]);
    runsById.set(mark.turnId, runs);
  });
  const storedTurns = turns.map((t, i) => {
    const runs = (t.id !== null && runsById.get(t.id)) || [];
    const reply = storeText(((t.id !== null && replies.get(t.id)) || []).join('\n\n'), REPLY_CHARS);
    droppedText += t.dropped + Number(reply.dropped);
    return {
      turn: i + 1,
      ms: t.ts,
      ask: t.ask,
      pastedTail: t.pastedTail,
      pasted: t.pasted,
      followUp: t.followUp,
      stepStart: runs.length ? runs[0][0] : null,
      stepEnd: runs.length ? runs[runs.length - 1][1] : null,
      stepRuns: runs,
      reply: reply.text,
    };
  });

  const recordedAt = new Date().toISOString();
  const endedAt = steps[steps.length - 1].ts;
  const synthetic = syntheticCwdReason(header.cwd, {});
  const prompt = isChild ? childPrompt?.ask : storedTurns[0]?.ask;
  const record = {
    sessionId: header.sessionId,
    source: harness,
    repoName: folder?.path ? basename(folder.path) || null : null,
    ...(synthetic ? { synthetic } : {}),
    ...(isChild ? { parentSessionId: header.parentId, parentAnchorToolUseId: null } : {}),
    startedAt: steps[0].ts,
    endedAt,
    // When the work ended, not when it was scanned: clustering windows and usage dates read this,
    // and the scan time would make month-old work look new.
    finalizedAt: endedAt,
    trigger: 'scan',
    endReason: null,
    stepCount: steps.length,
    turnCount: storedTurns.length,
    turnBoundaries: [],
    promptBoundaries: turns.map((t) => new Date(t.ts).toISOString()),
    steps,
    outcome: 'unknown', // filled in by outcome.mjs
    ...(prompt ? { prompt } : {}),
    turns: storedTurns,
    agentText: {
      source: harness,
      capturedAt: recordedAt,
      texts: said.length,
      dropped: droppedText,
      stepsWithText: steps.filter((s) => s.said).length,
      turns: storedTurns.length,
    },
    capture: {
      by: 'scan',
      rv: RECORDER_VERSION,
      harness,
      version: safeLabel(header.version),
      folder: folder?.key ?? null,
      recordedAt,
      sourceFp,
      badLines,
      outsideSteps,
      trimmedSteps,
      droppedSteps,
      unmapped: Object.fromEntries(unmapped),
    },
  };
  if (!admitRecord(record).admitted) return { record: null, reason: 'verify-failed', children: [] };

  const children = launches.map((launch) => {
    const before = stepAt.findLastIndex((s) => byTime(s, launch) < 0);
    return { childId: launch.childId, anchorToolUseId: before < 0 ? null : steps[before].tool_use_id };
  });
  return { record, children };
}

/**
 * Put each text on the call it came before in its turn, or, when no call followed, on the turn's last
 * one. A text whose call was not stored joins no step: moving it to a neighbour would claim the agent
 * said it about something else. Returns the texts no call followed, by turn: that turn's reply.
 */
function placeSaid(said, marks) {
  const callsByTurn = new Map();
  for (const m of marks.sort(byTime)) {
    if (!callsByTurn.has(m.turnId)) callsByTurn.set(m.turnId, []);
    callsByTurn.get(m.turnId).push(m);
  }
  const cursor = new Map();
  const replies = new Map();
  for (const s of said.sort(byTime)) {
    const calls = callsByTurn.get(s.turnId) || [];
    let i = cursor.get(s.turnId) ?? 0;
    while (i < calls.length && byTime(calls[i], s) < 0) i += 1;
    cursor.set(s.turnId, i);
    const follows = i >= calls.length;
    if (follows) replies.set(s.turnId, [...(replies.get(s.turnId) || []), s.text]);
    const step = (follows ? calls[calls.length - 1] : calls[i])?.step;
    if (!step) continue;
    step.said ??= { before: [], after: [] };
    step.said[follows ? 'after' : 'before'].push(s.text);
  }
  return replies;
}
