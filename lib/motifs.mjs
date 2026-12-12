/**
 * motifs.mjs — cut ONE session into candidate procedures.
 *
 * This is the part cluster-intent.mjs said it could not do, and the reason nothing usable came out
 * of the pipeline: the unit being clustered was a whole session, and a session is a working day.
 * Measured on the live corpus, the largest captured session is 1,000 tool calls whose subgoal path
 * alternates explore→patch→verify for hundreds of cycles. Clustering that against another working
 * day asks "were these two days similar?", which is not a question a skill can be written from. The
 * answer is always the same shape — a project blob — and a skill authored from a project blob is a
 * restatement of the project.
 *
 * **The unit of a skill is a procedure window, not a session.** So: take the collapsed intent runs,
 * cut them where real work actually changes direction, and treat each window as the candidate.
 *
 * Every boundary rule below is derived from a signal already captured, and each is named on the
 * window it produced. Nothing here invents a cut it cannot justify — a window with no boundary
 * signal inside it is reported as `oversized` and REFUSED, rather than chopped at an arbitrary
 * midpoint to make the numbers look tidy. A fabricated boundary produces a fabricated procedure,
 * which is the exact failure mode this layer exists to prevent.
 *
 * Deterministic. No model call.
 */

import { collapseIntents, envelopeFromRuns, eligibility, INSPECT_ONLY, VERIFY_INTENTS, CHANGE_INTENTS, INTENTS } from './intents.mjs';
import { commandVerbs } from './cluster-evidence.mjs';
import {
  shortPath, writeBucket, writeBuckets, verificationSink, integrationSurface, transitionProfile, promptTerms,
} from './cluster-intent.mjs';
import { finalConclusiveRun } from './outcome.mjs';
import { classifySession } from '../classification/classify.mjs';
import { enrichSessionCached } from './transcript-turns.mjs';
import { cachedSummary, loadSummaryCache } from './window-summary.mjs';
import { windowFiles, windowSkills, changedRepos } from './window-files.mjs';
import { windowFacets } from './window-facets.mjs';
import { ticketKeyRe, TICKET_KEY_SOURCE, PLACEHOLDER_TICKET_RE } from './ticket-key.mjs';

/**
 * A window shorter than this is a fragment, not a procedure.
 *
 * Deliberately NOT the session-grain `MIN_INTENT_FRAGMENTS` of 3. Measured on the live corpus at
 * that floor, 46 of 190 windows were 3–4 runs and a sampled member of a 3-session cluster was
 * literally `sed -n '85,100p' <file>` → `Edit <file>` → `git stash && node --test` — three tool
 * calls, which reads as `explore → patch → deliver` and is not a procedure by any useful
 * definition. The median window is 6 runs / 10 tool calls, so the median is fine and the FLOOR was
 * the problem. Overridable via `clustering.motif.minWindowRuns`.
 */
export const MIN_WINDOW_RUNS = 6;
/**
 * Above this a window is back to being "an afternoon", not "a procedure". 20 is the top of the
 * brief's 4–20 target band; a window over it is re-cut at its strongest INTERNAL signal, and only
 * refused when it genuinely has none.
 */
export const MAX_WINDOW_RUNS = 20;
/** A gap this long between two tool calls is the developer having left. Minutes. */
export const IDLE_GAP_MINUTES = 20;
/** How many consecutive inspect-only runs make the next edit a fresh start rather than a continuation. */
export const EXPLORE_STREAK = 3;
/** Boundary strength at or above which a cut is made on the first pass. */
export const CUT_THRESHOLD = 0.5;

/** How close a hook-captured prompt timestamp must be to a transcript turn to be the same prompt. */
const FOLLOW_UP_MATCH_MS = 5000;

/** Ticket keys named in the text — the strongest available "this is a different job" signal. */
export function ticketKeys(text) {
  return [...new Set(String(text || '').toUpperCase().match(ticketKeyRe('g')) || [])];
}

function minutesBetween(aTs, bTs) {
  if (!aTs || !bTs) return null;
  const a = Date.parse(aTs); const b = Date.parse(bTs);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return (b - a) / 60000;
}

/**
 * How strongly the work changes direction between `runs[i-1]` and `runs[i]`, and why.
 *
 * Scores are ordinal, not probabilities: they rank which cut to make first when a window is too
 * long. The ONE rule that reads a capture-time fact rather than inferring from shape is
 * `turn-reset` — and it is only available for sessions captured after turn boundaries began being
 * persisted (see session.mjs). Its absence is reported as `turnBoundaries: 'unavailable'` on the
 * result rather than being silently treated as "no turns happened".
 */
export function boundaryAt(runs, i, { turnBoundaryMs = [], promptBoundaryMs = [], followUpPromptMs = [], idleGapMinutes = IDLE_GAP_MINUTES, exploreStreak = EXPLORE_STREAK } = {}) {
  const prev = runs[i - 1];
  const next = runs[i];
  if (!prev || !next) return { score: 0, reasons: [] };
  const reasons = [];
  let score = 0;
  const bump = (s, reason) => { if (s > score) score = s; reasons.push(reason); };

  const prevEnd = Date.parse(prev.endTs || '');
  const nextStart = Date.parse(next.startTs || '');
  const between = (t) => !Number.isNaN(prevEnd) && !Number.isNaN(nextStart) && t > prevEnd && t <= nextStart;

  // 1. A user prompt arrived here — the developer actually typed. The strongest signal there is,
  //    because it is the human's own boundary rather than one inferred from tool shape — or from
  //    the agent's own stopping, which is what rule 3 reads and why it ranks below this.
  //    EXCEPT a follow-up ("yes", "go ahead", "just option 1"): the human spoke, but to continue the
  //    ask already in flight, not to start a new one. Cutting there split one procedure into a
  //    window that did the work and a window whose "ask" was the word "yes". It stays a signal —
  //    below the cut threshold, available to size pressure — never a first-pass cut. A boundary
  //    where a NEW ask also arrived still cuts at full strength.
  const prompts = promptBoundaryMs.filter(between);
  if (prompts.length) {
    const followUps = new Set(followUpPromptMs);
    if (prompts.some((t) => !followUps.has(t))) bump(1, 'user-turn');
    else bump(0.3, 'user-turn-followup');
  }

  // 2. A long idle gap. Nobody carries a procedure across a lunch break.
  const gap = minutesBetween(prev.endTs, next.startTs);
  if (gap !== null && gap >= idleGapMinutes) bump(0.9, `idle-gap:${Math.round(gap)}m`);

  // 2b. The agent finished a turn here (a `Stop` seal). This scored 1.0 under the name
  //     `turn-reset` until it was measured apart from user prompts: Stop also fires when the
  //     agent stops and machinery re-invokes it — a background task completing, a scheduled
  //     wakeup, a task notification — with nobody at the keyboard. Where user turns ARE
  //     observable for this session, an unmatched seal is therefore evidence of exactly that,
  //     and scores below the cut threshold: still a signal splitOversized may use under size
  //     pressure, never a first-pass cut. Where no user-turn source exists, the seal is the best
  //     proxy available and keeps a cutting score at the commit tier.
  if (turnBoundaryMs.some(between)) bump(promptBoundaryMs.length ? 0.4 : 0.7, 'agent-turn-end');

  // 3. Handoff. Reaching an external system (a PR, a ticket) ENDS a procedure by definition; a
  //    local commit is weaker but still the natural close of one.
  if (prev.intent === INTENTS.DELIVER) bump(0.8, 'handoff');
  else if (prev.intent === INTENTS.VCS_MUTATE) bump(0.7, 'commit');
  // A commit that rode along inside a compound command. Since the intent ranking put proving above
  // the git atoms, `pytest && git commit` types as a test run — correct for the sink, and it would
  // have silently lost the boundary the commit marks if the flag were not carried separately.
  else if (prev.handoffs > 0) bump(0.7, 'commit');

  // 4. A verify burst that PASSED, followed by looking around again: the loop closed and something
  //    new started. An errored verify followed by exploring is diagnosis — the same procedure
  //    continuing — which is why the `errors === 0` condition is load-bearing.
  if (VERIFY_INTENTS.has(prev.intent) && prev.errors === 0 && INSPECT_ONLY.has(next.intent)) {
    bump(0.6, 'verified-then-explore');
  }

  // 5. The first change after a long explore-only streak. Reading your way into a problem is the
  //    preamble to the procedure, not part of it.
  if (CHANGE_INTENTS.has(next.intent)) {
    let streak = 0;
    for (let k = i - 1; k >= 0 && INSPECT_ONLY.has(runs[k].intent); k--) streak += 1;
    if (streak >= exploreStreak) bump(0.55, `explored-${streak}-then-changed`);
  }

  return { score, reasons };
}

/** Cut `runs` into index ranges at every boundary at or above `CUT_THRESHOLD`. */
function initialWindows(runs, opts) {
  const cuts = [];
  for (let i = 1; i < runs.length; i++) {
    const b = boundaryAt(runs, i, opts);
    if (b.score >= CUT_THRESHOLD) cuts.push({ i, ...b });
  }
  const windows = [];
  let start = 0;
  for (const cut of cuts) {
    windows.push({ start, end: cut.i, endReason: cut.reasons });
    start = cut.i;
  }
  windows.push({ start, end: runs.length, endReason: ['session-end'] });
  return windows;
}

/**
 * Re-cut an over-long window at its strongest INTERNAL signal, recursively.
 *
 * Under size pressure the sub-threshold signals are allowed to become cuts — a 0.2 boundary is
 * still a real observation, it just was not enough on its own. What is never allowed is cutting
 * where there is no signal at all: such a window is returned whole and marked `oversized`, and the
 * eligibility gate below refuses it. Splitting it anyway would manufacture two procedures that
 * nothing in the trace says are procedures.
 */
function splitOversized(runs, win, opts, depth = 0) {
  const len = win.end - win.start;
  if (len <= MAX_WINDOW_RUNS || depth > 8) {
    return [{ ...win, oversized: len > MAX_WINDOW_RUNS }];
  }
  let best = null;
  for (let i = win.start + 1; i < win.end; i++) {
    const b = boundaryAt(runs, i, opts);
    if (b.score > 0 && (!best || b.score > best.score)) best = { i, ...b };
  }
  if (!best) return [{ ...win, oversized: true, endReason: win.endReason }];
  return [
    ...splitOversized(runs, { start: win.start, end: best.i, endReason: best.reasons }, opts, depth + 1),
    ...splitOversized(runs, { start: best.i, end: win.end, endReason: win.endReason }, opts, depth + 1),
  ];
}

/**
 * Absorb fragments (< MIN_WINDOW_RUNS) into a neighbour across the WEAKEST adjacent boundary.
 *
 * Direction matters: merging every fragment forward (or every one backward) would routinely
 * dissolve the strongest boundary in the session — a two-run window sitting right after a PR
 * handoff would be glued back onto the thing that was handed off. Merging across the weaker seam
 * keeps the strong one.
 */
function absorbFragments(runs, windows, opts) {
  const minRuns = opts.minWindowRuns ?? MIN_WINDOW_RUNS;
  const out = windows.map((w) => ({ ...w }));
  const strength = (idx) => (idx <= 0 || idx >= out.length ? Infinity : boundaryAt(runs, out[idx].start, opts).score);
  for (;;) {
    const i = out.findIndex((w) => w.end - w.start < minRuns && !w.strandedFragment);
    if (i === -1 || out.length === 1) break;

    // A TRAILING fragment behind a strong seam is left alone rather than merged.
    //
    // There is no forward neighbour to absorb it into, so the only merge available is backwards —
    // across the very boundary that says the previous procedure ENDED. A four-run job, a PR handoff,
    // then two runs of tidying came back as one six-run window whose evidence spans a boundary the
    // trace is explicit about. Left stranded, it is simply too short, and `eligibility` refuses it
    // for that with a reason a reader can check. Losing two runs of tidying is cheaper than
    // contaminating the window that actually contains the procedure.
    if (i === out.length - 1 && i > 0 && strength(i) >= CUT_THRESHOLD) {
      out[i] = { ...out[i], strandedFragment: true };
      continue;
    }
    const before = strength(i);          // seam between i-1 and i
    const after = strength(i + 1);       // seam between i and i+1
    const mergeBack = i > 0 && (i === out.length - 1 || before <= after);
    if (mergeBack) {
      out[i - 1] = {
        start: out[i - 1].start, end: out[i].end, endReason: out[i].endReason,
        oversized: out[i - 1].oversized || out[i].oversized,
        absorbed: [...(out[i - 1].absorbed || []), 'fragment-merged-back'],
      };
      out.splice(i, 1);
    } else {
      out[i + 1] = {
        start: out[i].start, end: out[i + 1].end, endReason: out[i + 1].endReason,
        oversized: out[i].oversized || out[i + 1].oversized,
        absorbed: [...(out[i + 1].absorbed || []), 'fragment-merged-forward'],
      };
      out.splice(i, 1);
    }
  }
  return out;
}

/**
 * Motif-level eligibility: the session gate, plus the two rules that only exist at window grain.
 *
 * Everything refused is returned with its reason. A queue that silently shrank is indistinguishable
 * from a segmenter that stopped working.
 */
export function motifEligibility(envelope, win, facets = {}) {
  const base = eligibility(envelope);
  const reasons = [...base.reasons];
  const minRuns = facets.minWindowRuns ?? MIN_WINDOW_RUNS;
  if (envelope.runs.length < minRuns) {
    reasons.push(`${envelope.runs.length} steps, below the window floor of ${minRuns}. `
      + 'One edit and one test run is too short to be worth writing up as a procedure');
  }
  if (win.oversized) {
    reasons.push(`window of ${envelope.runs.length} steps with no boundary signal inside it. `
      + 'There is no clear place to split it, and it will not guess one');
  }

  // The SUBSTANCE rule, and the one place the motif gate is deliberately stricter than the session
  // gate it wraps. `eligibility()` accepts a session that "changed nothing but proved something",
  // because at session grain running the suite is real work. At window grain that same condition
  // matches the most common thing in any transcript: run a command, read the output, run another.
  // Measured on the live corpus, waving it through produced windows of pure `explore>reproduce`
  // with no writes, no test runner and no external system — 224 eligible motifs, most of them the
  // agent looking around. A window earns the name procedure by leaving a mark somewhere.
  const surface = facets.integrationSurface || [];
  const sink = facets.verificationSink || [];
  const substantial = envelope.changed
    || envelope.handedOff
    || sink.length > 0
    || (surface.length > 0 && envelope.runs.length >= 4);
  if (!substantial) {
    reasons.push('no change, no handoff, no test/build runner and no external system. '
      + 'Commands were run and their output was read, and that alone is not a procedure');
  }
  return { eligible: reasons.length === 0, reasons };
}

/**
 * Turn one captured session into motif records.
 *
 * User-turn boundaries come from two sources, in this order of preference: `promptBoundaries`
 * (the UserPromptSubmit hook's timestamp line, captured live) and the user turns recovered from
 * the harness's own transcript (transcript-turns.mjs) — which also covers sessions captured
 * before either field existed. `turnBoundaries` (Stop seals) are kept as the weaker
 * agent-turn-end signal. A session with neither user-turn source is cut from shape and timing
 * alone — reported on the result as `userTurnSource: 'unavailable'`, never as if the user-turn
 * rule had run and found nothing.
 */
export function segmentSession(session, opts = {}) {
  const runs = collapseIntents(session.steps, { commandVerbs });
  // `Stop` seals — the agent finished a turn. A WEAK boundary; see boundaryAt rule 2b.
  const turnBoundaryMs = (session.turnBoundaries || [])
    .map((t) => Date.parse(t)).filter((n) => !Number.isNaN(n));

  // Transcript enrichment is loaded BEFORE cutting: besides supplying each window's own prompt
  // below, the transcript's user turns are the backfill source for user-turn boundaries on
  // sessions captured before the prompt hook recorded them.
  let enrichment = null;
  try {
    enrichment = enrichSessionCached(session);
  } catch {
    // A missing or unreadable transcript must not stop segmentation. Terms fall back to empty,
    // which is the same honest "no prompt" the re-weighting already handles.
    enrichment = null;
  }

  // WHEN A HUMAN TYPED. Captured live by the UserPromptSubmit hook (`promptBoundaries`), and
  // recovered from the harness's own transcript for sessions that predate that line. The
  // transcript side arrives pre-filtered: NOT_A_PROMPT drops task notifications, hook
  // injections and slash-command envelopes, so an agent re-invoked by machinery cannot
  // manufacture a "user" turn by either route.
  const capturedPromptMs = (session.promptBoundaries || [])
    .map((t) => Date.parse(t)).filter((n) => !Number.isNaN(n));
  const transcriptPromptMs = (enrichment?.turns || [])
    .map((t) => t.ms).filter((n) => typeof n === 'number' && !Number.isNaN(n));
  const promptBoundaryMs = [...new Set([...capturedPromptMs, ...transcriptPromptMs])].sort((a, b) => a - b);
  // Which of those prompts only CONTINUED the previous ask. Known from the turn TEXT, so only from
  // the transcript or the turns stored at finalize. A hook-captured timestamp has no text: it is a
  // follow-up when it lands within FOLLOW_UP_MATCH_MS of one, since the hook and the transcript
  // stamp the same keystroke with two different clock reads.
  const followUpTurnMs = (enrichment?.turns || [])
    .filter((t) => t.followUp && typeof t.ms === 'number').map((t) => t.ms);
  const followUpPromptMs = promptBoundaryMs.filter((ms) => followUpTurnMs.some((f) => Math.abs(f - ms) <= FOLLOW_UP_MATCH_MS));
  // `transcript` covers both the live transcript and the turns stored from it at finalize; which one
  // answered is `turnsSource` on the result, so a stored reading is never quoted as a live one.
  const userTurnSource = capturedPromptMs.length && transcriptPromptMs.length ? 'captured+transcript'
    : capturedPromptMs.length ? 'captured'
      : transcriptPromptMs.length ? 'transcript' : 'unavailable';

  const cutOpts = { ...opts, turnBoundaryMs, promptBoundaryMs, followUpPromptMs };

  // Cut, split what is over the cap, absorb what is under the floor — then MARK anything still over
  // the cap rather than splitting again.
  //
  // Absorption runs after splitting and merges a fragment into a neighbour, so raising the window
  // floor made it possible to rebuild a window larger than the cap out of pieces that were each
  // fine: measured, a 41-run window came back eligible under a cap of 20. Iterating split→absorb to
  // a fixed point does respect the cap, and was tried — but each extra split pass re-cuts windows
  // at different places, and on the live corpus it churned a genuine two-session PR-review pairing
  // apart into two singletons. Marking is the cheaper honest option and matches the rule
  // splitOversized already follows: a window the trace gives no way to cut is refused, not chopped.
  const windows = absorbFragments(
    runs,
    initialWindows(runs, cutOpts).flatMap((w) => splitOversized(runs, w, cutOpts)),
    cutOpts,
  // The post-absorption ceiling carries a tolerance of one floor's worth of runs. Absorption can
  // only ever add fewer than `minWindowRuns` to a window — that is what makes a fragment a fragment
  // — so a window that clears the cap by less than that was inside it before the merge, and
  // refusing it would discard real evidence over an accounting artifact. Beyond the tolerance the
  // window really is an afternoon again, and is marked rather than chopped.
  ).map((w) => (w.end - w.start > (cutOpts.maxWindowRuns ?? MAX_WINDOW_RUNS) + (cutOpts.minWindowRuns ?? MIN_WINDOW_RUNS)
    ? { ...w, oversized: true } : w));

  const tickets = ticketKeys(session.prompt);

  // WHAT THIS WINDOW WAS ASKED, recovered from the harness transcript.
  //
  // `promptTerms(session)` reads `session.prompt`, which is the session's FIRST prompt and the only
  // one capture keeps. Measured: all 12 multi-window sessions had byte-identical terms on every
  // window, so the `terms` facet — 17% of the similarity score — was a session-level constant
  // describing work that 112 of 119 windows were not doing. It manufactured agreement between
  // windows that happened to share an opening message.
  //
  // A window with no recoverable turn gets an EMPTY set rather than the session's prompt.
  // `similarity()` already re-weights the other four facets when either side has no terms, so an
  // absent prompt scores as absent instead of as a stale one.
  // Summaries, read once per session rather than once per window.
  const summaryCache = loadSummaryCache();

  // The work-type family, from the session's own classifier. Every window of a session inherits it:
  // the classifier reads the whole transcript and there is nothing finer to read at window grain.
  // Used only as a small prior in motifSimilarity, never as a blocking key.
  const taskType = classifySession(session).workType?.type || 'unknown';
  const motifs = windows.map((win, n) => {
    const windowRuns = runs.slice(win.start, win.end);
    const env = envelopeFromRuns(windowRuns);
    const sink = verificationSink(env.verifications);
    const surface = integrationSurface(windowRuns);
    const gate = motifEligibility(env, win, {
      verificationSink: sink, integrationSurface: surface, minWindowRuns: opts.minWindowRuns,
    });
    // The first turn any step of this window belongs to — the window's own ask.
    const windowStep = enrichment
      ? enrichment.steps
        .slice(windowRuns[0]?.startIndex ?? 0, (windowRuns[windowRuns.length - 1]?.endIndex ?? -1) + 1)
        .find((st) => st.promptText)
      : null;
    // A turn that is mostly pasted build output contributes no terms. It is a real message and a
    // real ask, but tokenising 2,500 characters of yarn warnings puts a hundred noise terms against
    // a typical prompt's fifteen, and two windows that both pasted CI output would agree on them.
    const windowPrompt = windowStep && !windowStep.promptPasted ? windowStep.promptText : null;
    // Fallback ONLY for a window that opens its session.
    //
    // The staleness this guards against is a window inheriting a prompt typed before its work
    // began. A window starting at step 0 has no earlier turn to inherit from — the session's first
    // prompt IS its ask. Windows 2..n get an empty set instead, and `similarity()` re-weights.
    const opensSession = (windowRuns[0]?.startIndex ?? 0) === 0;
    const spanStart = windowRuns[0]?.startIndex ?? null;
    const spanEnd = windowRuns[windowRuns.length - 1]?.endIndex ?? null;
    // The window's cached summary, looked up on the same (steps, ask) key it was written under.
    const summary = cachedSummary(
      { startStep: spanStart, endStep: spanEnd },
      session,
      summaryCache,
      { asked: windowStep?.promptText ?? '' },
    );
    const summaryTerms = summary
      ? promptTerms({ prompt: [summary.goal, summary.did, summary.proved].filter(Boolean).join(' ') })
      : new Set();
    const effectivePrompt = windowPrompt ?? (opensSession ? session.prompt : null);
    const windowTerms = effectivePrompt ? promptTerms({ prompt: effectivePrompt }) : new Set();

    // WHAT THIS WINDOW TOUCHED AND WHICH SUBSYSTEM IT WAS, computed from the window's own steps.
    //
    // Both modules take `(motif, session)` and read only `startStep`/`endStep`, so the span is
    // handed over on its own — the motif does not exist yet here, and the same minimal shape is
    // what `cachedSummary` above is already called with.
    //
    // Why these are per-window and not inherited from the session, measured on the live corpus
    // (119 eligible windows from 13 real successful sessions):
    //  - the changed-repo view and the cwd anchor DISAGREE on 63 of 119 windows, and web-app is 23
    //    windows by what was written against 14 by cwd. `repoName` is `basename(cwd)`, i.e. where
    //    the shell sat, not where the work landed.
    //  - 43 of 119 windows changed nothing, so an empty `changedRepos` is a real answer and must be
    //    distinguishable from "not computed" — two windows that both changed nothing must not read
    //    as agreeing about a repo.
    //  - 112 of 119 windows carry primary areas that differ from their own session's, which a
    //    session-grain label stamped downward (`taskType`, above) cannot represent at all.
    //
    // Each call is wrapped for the same reason `enrichSessionCached` is: a malformed command string
    // or an unreadable taxonomy must not stop segmentation. The fallback is an EMPTY ARRAY, never
    // undefined — `similarity()` drops an absent facet and renormalises, and it cannot tell an
    // absent facet from a missing property.
    const windowSpan = { startStep: spanStart, endStep: spanEnd };
    let files = null;
    try {
      files = windowFiles(windowSpan, session);
    } catch {
      files = null;
    }
    let windowRepos = null;
    try {
      // Hand it the files just computed above: without this, changedRepos re-parses every command
      // string in the span, which measured at 106 ms of the 405 ms this block adds corpus-wide.
      windowRepos = changedRepos(windowSpan, session, files);
    } catch {
      windowRepos = null;
    }
    let skills = [];
    try {
      skills = windowSkills(windowSpan, session);
    } catch {
      skills = [];
    }
    let semantic = null;
    try {
      semantic = windowFacets(windowSpan, session);
    } catch {
      semantic = null;
    }
    const startTs = windowRuns[0]?.startTs || session.startedAt || null;
    const endTs = windowRuns[windowRuns.length - 1]?.endTs || session.endedAt || null;
    return {
      motifId: `${session.sessionId}#${n + 1}`,
      sessionId: session.sessionId,
      repoName: session.repoName || 'unknown-repo',
      // Distinct-DAY support is displayed beside distinct-session support: three windows out of one
      // afternoon is one day of evidence, however many sessions it is spread over.
      day: startTs ? String(startTs).slice(0, 10) : null,
      startTs,
      endTs,
      index: n,
      ofWindows: windows.length,
      startRun: win.start,
      endRun: win.end,
      // The window's span in ORIGINAL step indices, so a downstream reader (the author prompt) can
      // slice the actual steps out of the session. Without it the prompt fell back to "the first 20
      // steps of the session", which for a 1,000-step working day is reliably the wrong 20 — the
      // procedure the candidate was distilled from was never the part the model got to see.
      startStep: windowRuns[0]?.startIndex ?? null,
      endStep: windowRuns[windowRuns.length - 1]?.endIndex ?? null,
      // Last conclusive test verdict inside this window only (a green session can end a window red).
      finalRun: spanStart == null || spanEnd == null ? null : finalConclusiveRun(session.steps, spanStart, spanEnd),
      // Why this window ends where it does, and whether it swallowed a fragment. Printed verbatim
      // in the UI: a reader has to be able to argue with the cut.
      endReason: win.endReason,
      absorbed: win.absorbed || [],
      oversized: Boolean(win.oversized),

      // The facets the similarity function reads. Same helpers as the session-level profile.
      writeDirs: env.writeDirs.map(shortPath),
      writeBucket: writeBucket(env.writeDirs),
      writeBuckets: writeBuckets(env.writeDirs),
      taskType,
      verificationSink: sink,
      integrationSurface: surface,
      transitions: transitionProfile(env.subgoalPath),
      // A COPY per window, not the shared Set. Every motif of a session derives its terms from the
      // same prompt, so one instance was being handed to all of them by reference — safe for every
      // current reader and a silent cross-window mutation waiting for the first one that isn't.
      terms: windowTerms,
      // Terms from the window's SUMMARY — what it was for, in prose. The most semantic facet, and
      // the only one written in the language a person would use. Empty when the window has not been
      // summarised, which `similarity()` handles by renormalising rather than scoring it as zero.
      summaryTerms,
      tickets,

      // The semantic facets, flat and per-window. `writeDirs` above stays as it was: it comes from
      // `envelopeFromRuns`, which sees only `tool_input.file_path` on an Edit/Write step, while
      // these also see the paths that exist only inside a shell command string.
      readFiles: files?.readFiles ?? [],
      writeFiles: files?.writeFiles ?? [],
      changedRepos: windowRepos ?? [],
      // Skills the window INVOKED — a declared procedure name, not an inferred one. Sparse by
      // nature; see windowSkills for why it feeds identity rather than the weighted score.
      skills,
      primaryAreas: semantic?.primaryAreas ?? [],
      incidentalAreas: semantic?.incidentalAreas ?? [],

      subgoalPath: env.subgoalPath,
      intents: env.intents,
      intentRuns: windowRuns.length,
      toolCalls: env.toolCalls,
      changed: env.changed,
      verified: env.verified,
      delivered: env.delivered,
      handedOff: env.handedOff,
      recovered: env.recovered,
      errors: env.errors,
      longestRun: env.longestRun,
      eligible: gate.eligible,
      ineligibleReasons: gate.reasons,
    };
  });

  return {
    sessionId: session.sessionId,
    totalRuns: runs.length,
    motifs,
    // Where this session's USER-turn boundaries came from — the hook, the transcript, both, or
    // nowhere. Agent `Stop` seals are counted apart so shape-inferred and human boundaries can
    // never be conflated in a report.
    userTurnSource,
    turnsSource: enrichment?.turnsSource ?? 'none',
    followUpTurns: followUpPromptMs.length,
    agentSealCount: turnBoundaryMs.length,
  };
}

/** Every motif across a corpus, plus the refusals, plus how the boundaries were found. */
export function segmentCorpus(sessions, opts = {}) {
  const motifs = [];
  const refused = [];
  let captured = 0;
  let transcriptOnly = 0;
  for (const s of sessions) {
    const r = segmentSession(s, opts);
    if (r.userTurnSource === 'captured' || r.userTurnSource === 'captured+transcript') captured += 1;
    else if (r.userTurnSource === 'transcript') transcriptOnly += 1;
    for (const m of r.motifs) (m.eligible ? motifs : refused).push(m);
  }
  return {
    motifs,
    refused: refused.map((m) => ({ motifId: m.motifId, sessionId: m.sessionId, reasons: m.ineligibleReasons })),
    sessionsSegmented: sessions.length,
    // Stated so nobody reads shape-inferred boundaries as human-marked ones — and so backfilled
    // boundaries are never quoted as live-captured ones.
    turnBoundaryCoverage: `${captured + transcriptOnly}/${sessions.length} sessions carry user-turn boundaries `
      + `(${captured} captured, ${transcriptOnly} transcript-recovered)`,
  };
}
