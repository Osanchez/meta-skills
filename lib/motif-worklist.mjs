/**
 * motif-worklist.mjs — which motif pairs are worth a human's attention, and the blind evidence to
 * judge them by.
 *
 * Shared by the `calibrate-motifs`/`calibrate-strategies`/`symbol-kinds` bench CLIs, deliberately.
 * (It also backed the Calibrate tab until that screen was retired 2026-08-26.) The selection rules
 * here are not cosmetic — they are the difference between a label set that measures something and
 * the one this pipeline already produced by accident:
 *
 *  - **Blind.** The evidence is the session prompt and the tool calls. It is NOT the score and NOT
 *    the facets the similarity function reads. The first version of the CLI listing printed both
 *    beside every pair, so a labeller was reading the answer off the instrument under test and the
 *    label set could only ever agree with it.
 *  - **Same split.** A pair whose two sessions land on opposite sides of the train/hold-out line is
 *    discarded by `partitionLabels` as a leak. Offering them anyway threw away 13 of the first 24
 *    labels.
 *  - **Evaluable.** Identity keys on a discriminating runner or an external surface. A pair without
 *    one on both sides cannot exercise the rule at all — measured, only 8 of 41 early pairs could,
 *    and a 0% on the rest reads as "the rule fails" when it means "this set cannot test it".
 *  - **Not both-sides harness self-work.** Two `.ai-shared` windows that each curled localhost share
 *    an `http` surface and nothing else. They pass the evaluable test on a technicality and
 *    recreate the same mirage.
 *
 * Two readers of these rules would drift. One module cannot.
 */

import { loadFinalizedSessions } from './cluster.mjs';
import { HARNESS_REPO_NAMES } from './pre-author-gates.mjs';
import { segmentCorpus } from './motifs.mjs';
import { partitionRealSessions } from './session-provenance.mjs';
import { motifSimilarity } from './cluster-motif.mjs';
import { SIMILARITY_THRESHOLD } from './cluster-intent.mjs';
import { signatureOf, signaturesMatch } from './procedure-signature.mjs';
import { loadLabels, splitOf, labelsForEvidence, EVIDENCE_VERSION as LABEL_EVIDENCE_VERSION } from './motif-labels.mjs';
import { windowTurns } from './transcript-turns.mjs';
import { cachedSummary, loadSummaryCache } from './window-summary.mjs';

/**
 * The version of the evidence `windowEvidence` builds — stamped onto every label recorded from it.
 *
 * Declared HERE, beside the builder, so the two cannot drift: a label must never claim to have been
 * made from evidence the labeller was not actually shown. Phase E of the semantic-facets plan
 * changes this to `semantic-v1` in the same commit that changes the payload.
 */
export const EVIDENCE_VERSION = 'commands-v2';
if (EVIDENCE_VERSION !== LABEL_EVIDENCE_VERSION) {
  throw new Error(`evidence version mismatch: worklist builds ${EVIDENCE_VERSION}, motif-labels `
    + `records ${LABEL_EVIDENCE_VERSION} by default — a label would claim evidence it was not shown`);
}

export const MAX_EVIDENCE_STEPS = 14;
const MAX_CMD_CHARS = 150;

/** The corpus, segmented into eligible windows, with the sessions they were cut from. */
export async function loadMotifCorpus() {
  const { real } = partitionRealSessions(await loadFinalizedSessions());
  const sessions = real;
  const seg = segmentCorpus(sessions);
  return {
    motifs: seg.motifs,
    index: new Map(seg.motifs.map((m) => [m.motifId, m])),
    sessions: new Map(sessions.map((s) => [s.sessionId, s])),
  };
}

/**
 * One window as a labeller needs to read it: what was asked, and what was run.
 *
 * Structured rather than pre-formatted so the CLI and the UI render the SAME facts differently
 * instead of showing different facts. Nothing here is a facet the similarity function reads.
 */
export function windowEvidence(motif, session, { steps: limit = MAX_EVIDENCE_STEPS, summaries } = {}) {
  const all = (session?.steps || []).slice(motif.startStep ?? 0, (motif.endStep ?? -1) + 1);
  const steps = all.slice(0, limit).map((st) => {
    const raw = st.tool_input?.command || st.tool_input?.file_path || st.tool_input?.pattern
      || JSON.stringify(st.tool_input || {});
    const cmd = String(raw).replace(/\s+/g, ' ').trim();
    return { tool: st.tool_name, command: cmd.length > MAX_CMD_CHARS ? `${cmd.slice(0, MAX_CMD_CHARS)}…` : cmd };
  });

  // WHAT WAS ASKED, recovered from the harness's own transcript.
  //
  // `session.prompt` is the session's FIRST prompt and nothing else — session.mjs keeps one and
  // ignores the rest. Measured, 112 of 119 windows are not the first of their session, so showing
  // it as "what was asked" was wrong for almost every window: one session's opening context handoff
  // appeared on all 36 of its windows, including work done 900 steps later. `windowTurns` joins on
  // `tool_use_id` and recovers the turn that actually opened this window.
  const turns = windowTurns(motif, session);

  // WHAT THE WINDOW DID, in language a person can judge.
  //
  // The commands are the raw material the facets are computed from, not a description of the work.
  // The live worklist's first pair makes the case: both run pytest in web-app, one writing to
  // `tests/` and one to `orders/`, scoring 0.270 against a 0.270 threshold while the identity rule
  // refuses — a real borderline that no reading of two command lists would ever surface.
  //
  // `null` when the window has not been summarised. Never a placeholder sentence: a fabricated
  // summary on a labelling screen is worse than an absent one, because it reads as evidence.
  const summary = cachedSummary(motif, session, summaries ?? loadSummaryCache(), turns);

  return {
    motifId: motif.motifId,
    // EVERY contract field, by name, and this list must be extended whenever the contract is.
    //
    // It has now silently dropped a new field TWICE — `covers` when the contract went to v2, and
    // `moves` when it went to v3 — each time producing the same symptom: the summariser is paid for,
    // the cache holds the field, `cachedSummary` requires it, and the card renders a blank. A
    // whitelist is right here (a spread would put `at` and any future internal on the wire) but it
    // is the kind of whitelist that has to be maintained, so the four fields are named together
    // rather than picked out individually and one forgotten.
    summary: summary
      ? { goal: summary.goal, covers: summary.covers, moves: summary.moves, proved: summary.proved }
      : null,
    sessionId: motif.sessionId,
    // The REAL day, from the turn's own clock. For a kiro-imported session every step carries the
    // import instant, so `motif.day` is the day the import ran, not the day the work happened.
    day: turns.day || motif.day,
    dayIsRecovered: Boolean(turns.day) && turns.day !== motif.day,
    asked: turns.asked,
    askedTurn: turns.askedTurn,
    // The ask is mostly pasted output (a CI log, a stack trace). Real, and not a description of
    // intent — rendered as a paste rather than as a wall of build warnings.
    askedIsPasted: turns.askedIsPasted,
    askedPastedTail: turns.askedPastedTail,
    // A window can cross several turns — motif boundaries cut on turn seals only where seals were
    // captured, which is 1 of 73 sessions. Reported rather than hidden behind the first prompt.
    turns: turns.turns.map((t) => ({ turn: t.turn, text: t.text })),
    spansTurns: turns.spansTurns,
    // Kept and clearly named so it can never be mistaken for the window's own ask again.
    sessionOpenedWith: String(session?.prompt || '').replace(/\s+/g, ' ').trim() || null,
    startStep: motif.startStep,
    endStep: motif.endStep,
    totalSteps: all.length,
    shownSteps: steps.length,
    steps,
  };
}

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Can this pair exercise the identity rule at all? */
export function identityEvaluable(a, b) {
  const x = a.workRole ? a : signatureOf(a);
  const y = b.workRole ? b : signatureOf(b);
  return Boolean((x.discriminatingSinks.length && y.discriminatingSinks.length)
    || (x.surfaceSet.length && y.surfaceSet.length));
}

/** A window whose only proof is this repo's own suite, in this repo's own tree. */
function selfWorkOnly(sig) {
  return !sig.discriminatingSinks.length
    && (!sig.bucketFamily || HARNESS_REPO_NAMES.some((n) => sig.bucketFamily.startsWith(n)));
}

/**
 * The worklist, with every count it filtered on.
 *
 * The counts are returned rather than logged so both callers can show the same funnel. A listing
 * that silently narrows makes "the pool is small" and "the filter is tight" indistinguishable, and
 * those call for different responses — one is a cap to report, the other is a filter to loosen.
 */
export function buildWorklist({
  motifs, index, sessions, threshold = SIMILARITY_THRESHOLD,
  disagreement = false, evaluableOnly = false, anySplit = false, limit = 30,
  evidence = EVIDENCE_VERSION, requireSummary = true,
} = {}) {
  const pool = motifs || [...(index?.values() || [])];
  const sessionOf = (m) => sessions?.get(m.sessionId) ?? null;
  const sig = new Map(pool.map((m) => [m.motifId, signatureOf(m)]));
  // "Already labelled" is per EVIDENCE VERSION, not per pair.
  //
  // Keyed on the pair alone, a pair judged from the command listing would be excluded from the
  // worklist forever — including from the semantic one, which is precisely the re-judgement the
  // control set exists to collect. A verdict made from different evidence is a second observation.
  const labelled = new Set(labelsForEvidence(loadLabels(), evidence).map((p) => pairKey(p.a, p.b)));

  // A window with no summary is not offered.
  //
  // The summary IS the evidence now — the raw calls were removed from the labelling screen because
  // comparing two lists of `sed` invocations is not a judgement about procedures. Offering a window
  // that has none would put a person in front of a card reading "unsummarised" with nothing to
  // decide from. Counted, not silently dropped: an unsummarisable window (the egress guard refuses
  // one) is a real gap in the corpus and has to stay visible.
  const summaries = loadSummaryCache();
  const summarised = (m) => Boolean(cachedSummary(m, sessionOf(m), summaries, windowTurns(m, sessionOf(m))));

  const counts = {
    crossSession: 0, alreadyLabelled: 0, straddlingSplit: 0,
    notEvaluable: 0, bothSelfWork: 0, unsummarised: 0, agreeing: 0, worklist: 0,
  };
  const rows = [];

  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const a = pool[i]; const b = pool[j];
      if (a.sessionId === b.sessionId) continue;
      counts.crossSession += 1;
      if (labelled.has(pairKey(a.motifId, b.motifId))) { counts.alreadyLabelled += 1; continue; }
      if (splitOf(a.sessionId) !== splitOf(b.sessionId)) {
        counts.straddlingSplit += 1;
        if (!anySplit) continue;
      }
      const sa = sig.get(a.motifId); const sb = sig.get(b.motifId);
      if (!identityEvaluable(sa, sb)) {
        counts.notEvaluable += 1;
        if (evaluableOnly) continue;
      } else if (selfWorkOnly(sa) && selfWorkOnly(sb)) {
        counts.bothSelfWork += 1;
        if (evaluableOnly) continue;
      }
      if (requireSummary && !(summarised(a) && summarised(b))) {
        counts.unsummarised += 1;
        continue;
      }
      const score = motifSimilarity(a, b);
      const identity = signaturesMatch(sa, sb);
      const disagrees = identity.ok !== (score >= threshold);
      if (!disagrees) {
        counts.agreeing += 1;
        if (disagreement) continue;
      }
      counts.worklist += 1;
      rows.push({
        a, b, score, identity, disagrees,
        evaluable: identityEvaluable(sa, sb),
        distance: Math.abs(score - threshold),
        split: `${splitOf(a.sessionId)}/${splitOf(b.sessionId)}`,
      });
    }
  }

  // Nearest the threshold first: those are the pairs where a label moves the most.
  rows.sort((x, y) => x.distance - y.distance);
  return { rows: rows.slice(0, limit), counts, total: rows.length, threshold };
}
