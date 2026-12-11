/**
 * window-summary.mjs — say what a procedure window actually DID, in language a person can judge.
 *
 * The labelling surface showed a turn prompt and fourteen truncated shell commands, and a human
 * asked to compare two of those is being handed the raw material the facets are computed from
 * rather than a description of the work. The commands are the evidence a machine reads; they are
 * not what "was this the same procedure?" is answered from.
 *
 * A worked example of why this matters — the first pair in the live worklist:
 *
 *     A  web-app/tests    role test  pytest              explore>patch>explore>verify
 *     B  web-app/orders  role fix   pytest + container  explore>patch>verify>…>patch
 *     score 0.270 (threshold 0.270) · identity: refused, different write-area families
 *
 * That is a real borderline, and NOTHING in either command list conveys it. A summary can.
 *
 * Three properties this has to keep:
 *
 *  - **It goes through `resolveProvider`**, the same path `authorCandidate` uses, so
 *    `assertEgressSafe` runs on every request body. Window transcripts carry JWTs and credential
 *    shapes; sending them to an inference endpoint unguarded is not an option.
 *  - **It is cached** on the window's content, not its id. A window whose steps change gets a new
 *    summary; one that has not is never paid for twice.
 *  - **An absent summary reads as `unsummarised`**, never as an empty string or a plausible guess.
 *    The standing rule in this pipeline is that "not measured" must never render as "measured and
 *    fine", and a fabricated summary on a labelling screen is worse than no summary at all.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { STATE_DIR } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { getConfig } from './config.mjs';
import { checkEgressSafe } from './egress-guard.mjs';
import { windowShape } from './window-shape.mjs';
import { buildWindowSummarySchema } from './schemas/window-summary.mjs';

export const SUMMARY_CACHE_PATH = join(STATE_DIR, 'window-summaries.json');

/** How many windows go in one model call. Batched because 119 separate CLI invocations is twenty
 *  minutes of process spawning for work the model can do in a dozen requests. */
export const BATCH_SIZE = 8;
/** Steps shown per window in the prompt. Enough to see the shape; short enough that eight windows
 *  fit in one request without truncation. */
const STEPS_PER_WINDOW = 22;
const CMD_CHARS = 130;

/**
 * The cache key is the window's CONTENT, not its id.
 *
 * Motif ids are positional (`<session>#<n>`), so re-segmenting — which a boundary-rule change does
 * — renumbers every window in a session. Keyed by id, a summary would then be served for a window
 * it does not describe, which is exactly the class of error this module was written to fix.
 */
/**
 * The summary CONTRACT version. Bumped whenever the prompt or the returned fields change.
 *
 * Folded into the fingerprint below, because a cached summary is only valid for the question it was
 * asked. Without this a prompt change leaves every existing summary in place, and the tab renders
 * old answers to a question nobody asks any more — the same defect the `asked` half of the key was
 * added to fix, arriving from the other direction.
 *
 * v2 adds `covers`: WHERE IN THE SESSION this slice sits. A reader deciding whether two windows are
 * the same procedure needs to know they are comparing two "first pass, mapping the problem" slices
 * and not one of those against a "fix it and prove it" slice — and the model could not say so
 * before, because `renderWindow` never told it the window's position.
 */
/**
 * v3 replaces `did` with `moves`, and it is the whole point of the field.
 *
 * `did` asked what CHANGED — "the files, the component, the kind of edit" — and the model answered
 * exactly that. A real v2 output, from the pair at the top of the live worklist:
 *
 *     did: "Read billing/models.py, billing/views.py, the frontend
 *           scheduleValidation.js, and rewrote test_autoschedule_conflicts.py"
 *
 * That is a file list in prose. It is a fact about the SUBJECT of the work, and the reader is being
 * asked about its SHAPE. Three of the four v2 fields answered "what was this about"; only `proved`
 * described a move. `moves` asks for the sequence — "reproduced the failure as a test, then patched
 * until it passed" — which is the thing two windows of one procedure have in common when their
 * files, repos and feature areas have nothing in common at all.
 */
export const SUMMARY_CONTRACT = 'v3';

export function windowFingerprint(motif, session, turns = null) {
  const steps = (session?.steps || []).slice(motif.startStep ?? 0, (motif.endStep ?? -1) + 1);
  const body = steps.map((s) => `${s.tool_name}:${s.tool_input?.command || s.tool_input?.file_path || ''}`).join('\n');
  // The ASK is part of the input, so it belongs in the key.
  //
  // A summary is a function of (what was run, what was asked). Keying on the steps alone meant that
  // correcting the ask — which happened when 30 harness-injected turns were found masquerading as
  // prompts — left the old summary in place, written against a question the window was never asked.
  const asked = turns?.asked ?? '';
  return createHash('sha256').update(`${SUMMARY_CONTRACT}\n${body}\n--asked--\n${asked}`).digest('hex').slice(0, 16);
}

export function loadSummaryCache() {
  const data = readJson(SUMMARY_CACHE_PATH, null);
  return data && typeof data === 'object' ? data : {};
}

export function saveSummaryCache(cache) {
  writeJsonAtomic(SUMMARY_CACHE_PATH, cache);
  return cache;
}

/** The cached summary for a window, or null. Never a guess. */
export function cachedSummary(motif, session, cache = loadSummaryCache(), turns = null) {
  const entry = cache[windowFingerprint(motif, session, turns)];
  // `covers` and `moves` are REQUIRED, not optional. An entry written under an older contract has
  // no such field, and a card that renders goal-plus-blank is indistinguishable from a card whose
  // model answered fully — the standing rule is that "not measured" must never read as "measured
  // and fine". `moves` is the field the verdict is actually about, so an entry without it is the
  // OLD card wearing the new contract's version number.
  return entry && entry.goal && entry.covers && entry.moves ? entry : null;
}

const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();

/** One window rendered for the model: what was asked, and what was run. */
export function renderWindow(motif, session, turns) {
  const all = (session?.steps || []).slice(motif.startStep ?? 0, (motif.endStep ?? -1) + 1);
  // Position in the session. Without this the model is shown a slice with no idea whether it is the
  // opening survey or the last verification, and `covers` cannot be answered honestly.
  const total = (session?.steps || []).length;
  const minutes = motif.startTs && motif.endTs
    ? Math.max(1, Math.round((new Date(motif.endTs) - new Date(motif.startTs)) / 60000)) : null;
  const position = [
    `window ${(motif.index ?? 0) + 1} of ${motif.ofWindows ?? '?'} in this session`,
    total ? `covering steps ${motif.startStep}–${motif.endStep} of ${total}` : null,
    minutes ? `${minutes} min` : null,
    motif.endReason ? `window ended because: ${motif.endReason}` : null,
  ].filter(Boolean).join(' · ');
  // The SPINE, not the raw subgoal array. `moves` asks the model to render the sequence in plain
  // language, and handing it a flat list of names loses exactly what makes the sequence worth
  // describing — which step failed, what it was run with, and whether the window recovered.
  const shape = windowShape(motif, session);
  const spine = [
    `shape: ${shape.spineText}`,
    shape.runners ? `proved with: ${shape.runners.join(', ')}` : 'proved with: nothing was run',
    shape.redThenGreen ? 'a verification FAILED and a later one PASSED — this window recovered' : null,
    `outcome: ${Object.entries(shape.outcome).filter(([, v]) => v).map(([k]) => k).join(', ') || 'nothing closed'}`,
  ].filter(Boolean).join(' · ');
  const lines = all.slice(0, STEPS_PER_WINDOW).map((s) => {
    const raw = s.tool_input?.command || s.tool_input?.file_path || s.tool_input?.pattern || '';
    const c = clean(raw);
    return `  [${s.tool_name}] ${c.length > CMD_CHARS ? `${c.slice(0, CMD_CHARS)}…` : c}`;
  });
  const asked = turns?.asked ? clean(turns.asked).slice(0, 300) : null;
  return [
    `### ${motif.motifId}`,
    `asked: ${asked ? `"${asked}"` : '(no turn recoverable)'}`,
    `position: ${position}`,
    `procedure: ${spine}`,
    `steps ${motif.startStep}–${motif.endStep} (${all.length} total${all.length > STEPS_PER_WINDOW ? `, first ${STEPS_PER_WINDOW} shown` : ''}):`,
    ...lines,
  ].join('\n');
}

const SYSTEM = `You summarise one PROCEDURE WINDOW — a slice of an engineering session — for a human
who has to decide whether two such windows are the same procedure.

A session is a working day. It has been cut into windows, and you are shown ONE of them with its
position in the session. The reader is comparing two windows side by side and cannot see the rest of
either session, so your job is to make this slice legible on its own.

For each window return four short fields:
  goal   — what the ENGINEER was trying to achieve, in their terms. One sentence.
  covers — which PART of that work this slice is. One sentence, and it must be concrete about the
           phase: mapping the problem, reproducing it, making the change, verifying it, handing it
           off, or diagnosing a failure. Use the position line you were given. Good: "the opening
           survey — reading how agent version strings are parsed across three modules before changing
           anything". Bad: "part of the session".
  moves  — the SEQUENCE of moves, as a procedure someone could follow. This is the field the
           reader is actually comparing, so it must describe SHAPE, not subject matter. You are
           given the window's subgoal spine — turn it into plain moves in order.
           Good: "reproduced the failure as a failing test, patched the validator, re-ran the same
           test until it passed".
           Good: "read three call sites to find where the field was dropped, added it at the layer
           that lost it, proved with that layer's own test".
           Bad:  "read models.py and views.py and rewrote test_autoschedule_conflicts.py" — that is
           a file list, and the file list is already on the card.
  proved — how it was verified, or "not verified" if nothing was run to check it. One clause. Name
           the RUNNER, and say if it failed before it passed.

Rules:
- Describe the WORK, not the tooling. "ran grep and sed" is worthless; "traced how agent version
  strings are parsed" is what a reader needs.
- Name the concrete thing: the component, the file, the ticket, the failure. Never "the code".
- The ask is the whole session's ask, not necessarily this window's. If this slice is one step of a
  larger request, SAY which step in \`covers\` rather than restating the request as the goal.
- If the window is mostly the agent looking around without resolving anything, say so plainly —
  "surveying, nothing resolved" is a real and useful answer.
- Do NOT speculate about intent the steps do not support. An honest "unclear from these steps" is
  correct and useful; an invented goal is not.
- No preamble, no markdown, no commentary.

Respond with a JSON object:
{ "<motifId>": { "goal": "...", "covers": "...", "moves": "...", "proved": "..." }, ... }
containing exactly one entry per window you were given, keyed by its motifId.`;

/**
 * Summarise a batch of windows in one call.
 *
 * @param batch  [{ motif, session, turns }]
 * @returns Map<motifId, {goal, covers, moves, proved}> — missing entries are NOT filled in.
 */
export async function summariseBatch(batch, { chatCompletion, config } = {}) {
  if (!batch.length) return new Map();
  const chatFn = chatCompletion ?? (await (await import('./author.mjs')).resolveProvider(config ?? getConfig(), 'summaries'));
  const prompt = batch.map((b) => renderWindow(b.motif, b.session, b.turns)).join('\n\n');
  const res = await chatFn({
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
    responseFormat: { type: 'json_schema', schema: buildWindowSummarySchema(batch.map((b) => b.motif.motifId)) },
  }, { config: config ?? getConfig(), job: 'summaries' });

  // The provider contract is OpenAI-shaped — `choices[0].message.content` — for every provider in
  // author.mjs. Reading `res.content` got `undefined` for all 119 windows on the first run; the
  // batch reported FAILED rather than writing anything, which is the behaviour that made the bug
  // visible instead of filling the cache with empty summaries.
  const text = typeof res === 'string'
    ? res
    : (res?.choices?.[0]?.message?.content ?? res?.content ?? res?.text ?? '');
  let parsed;
  try {
    parsed = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
  } catch {
    // A response that will not parse yields NO summaries rather than partial guesses. The caller
    // reports the gap; every unsummarised window stays visibly unsummarised.
    return new Map();
  }
  const out = new Map();
  const dropped = [];
  for (const b of batch) {
    const e = parsed?.[b.motif.motifId];
    // A response missing `covers` is INCOMPLETE under the v2 contract and is dropped rather than
    // stored three-quarters filled: `cachedSummary` would then treat it as absent forever, and the
    // window would be re-sent on every run while looking cached on disk.
    //
    // WHY it was dropped is recorded, not just THAT it was. The first v2 run lost 24 of 151 windows
    // and the log could not say whether the model had omitted them entirely or returned them without
    // the new field — which are a prompt problem and a contract problem respectively, and call for
    // different fixes. A silent miss that could mean either is the bug-shape this pipeline keeps
    // finding in itself.
    if (e && (typeof e.goal !== 'string' || !e.goal.trim())) {
      dropped.push({ motifId: id, why: 'no goal returned' });
    } else if (e && (typeof e.covers !== 'string' || !e.covers.trim())) {
      dropped.push({ motifId: id, why: 'goal returned but `covers` was missing — the model answered the v1 contract' });
    } else if (e && (typeof e.moves !== 'string' || !e.moves.trim())) {
      dropped.push({ motifId: id, why: 'goal and covers returned but `moves` was missing — the model answered the v2 contract, and `moves` is the field the verdict is about' });
    }
    if (e && typeof e.goal === 'string' && e.goal.trim()
        && typeof e.covers === 'string' && e.covers.trim()
        && typeof e.moves === 'string' && e.moves.trim()) {
      out.set(b.motif.motifId, {
        goal: clean(e.goal), covers: clean(e.covers), moves: clean(e.moves), proved: clean(e.proved),
      });
    }
  }
  // Attached rather than returned separately so no caller can take the Map and lose the reasons.
  out.dropped = dropped;
  return out;
}

/**
 * Summarise every window that has no current summary, writing through the cache.
 *
 * `dryRun` renders what WOULD be sent and calls nothing — the cheap way to see the prompt and the
 * batch count before spending anything.
 */
export async function summariseCorpus(windows, {
  chatCompletion, config, dryRun = false, batchSize = BATCH_SIZE, log = () => {},
} = {}) {
  const cache = loadSummaryCache();
  const uncached = windows.filter(({ motif, session, turns }) => !cachedSummary(motif, session, cache, turns));

  // QUARANTINE the windows the egress guard refuses, BEFORE batching.
  //
  // The guard runs on the whole request body, so a single window carrying a credential shape takes
  // its entire batch down with it. Measured on the first full run: 8 windows failed, and only ONE
  // of them was actually unsafe — the other seven were collateral. Checking per window first means
  // a blocked window costs only itself, and it is reported as BLOCKED rather than as a generic
  // failure, which are different problems: one is the guard working, the other is the tool broken.
  const blocked = [];
  const todo = [];
  for (const w of uncached) {
    const verdict = checkEgressSafe(renderWindow(w.motif, w.session, w.turns));
    if (verdict.safe) todo.push(w);
    else blocked.push({ motifId: w.motif.motifId, reasons: verdict.reasons });
  }
  for (const b of blocked) {
    log(`BLOCKED ${b.motifId}: ${b.reasons.join(', ')} — not sent, and not summarised`);
  }

  const batches = [];
  for (let i = 0; i < todo.length; i += batchSize) batches.push(todo.slice(i, i + batchSize));

  if (dryRun) {
    return {
      dryRun: true,
      cached: windows.length - uncached.length,
      toSummarise: todo.length,
      blocked,
      batches: batches.length,
      samplePrompt: batches[0] ? batches[0].map((b) => renderWindow(b.motif, b.session, b.turns)).join('\n\n') : null,
    };
  }

  let written = 0;
  let failed = 0;
  const failures = [];
  for (const [i, batch] of batches.entries()) {
    log(`summarising batch ${i + 1}/${batches.length} (${batch.length} window(s))`);
    let got;
    try {
      got = await summariseBatch(batch, { chatCompletion, config });
    } catch (err) {
      log(`  batch ${i + 1} failed: ${err.message}`);
      failed += batch.length;
      continue;
    }
    for (const d of got.dropped || []) failures.push(d);
    for (const b of batch) {
      const s = got.get(b.motif.motifId);
      if (!s) {
        failed += 1;
        if (!(got.dropped || []).some((d) => d.motifId === b.motif.motifId)) {
          failures.push({ motifId: b.motif.motifId, why: 'the model returned no entry for this window at all' });
        }
        continue;
      }
      cache[windowFingerprint(b.motif, b.session, b.turns)] = { ...s, at: new Date().toISOString() };
      written += 1;
    }
    saveSummaryCache(cache);
  }
  return {
    dryRun: false,
    failures,
    cached: windows.length - uncached.length,
    written,
    // Reported, never silently dropped: a window the model would not summarise is a window the
    // labelling screen has to show as unsummarised.
    failed,
    // Kept apart from `failed` on purpose. A blocked window is the egress guard doing its job on
    // content that looks like a credential; a failed one is this tool not getting an answer. Rolled
    // into one number, a working guard would read as a broken summariser.
    blocked,
    batches: batches.length,
  };
}
