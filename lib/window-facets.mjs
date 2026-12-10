/**
 * window-facets.mjs — WHERE a procedure window worked and WHICH subsystem it worked on, computed
 * from the window's own steps.
 *
 * WHY THIS EXISTS
 *
 * The corpus already carries a semantic classification of every session: `classifySession()`
 * returns repos, workType and featureAreas, matched off `classification/session-taxonomy.yaml`.
 * `similarity()` in `cluster-intent.mjs` — the function that decides whether two windows are the
 * same procedure — reads NONE of it. Its six facets are write buckets (0.21), summary terms (0.20),
 * verification sink (0.16), subgoal-transition shape (0.15), integration surface (0.14) and prompt
 * terms (0.14): four shapes and two token bags. Two windows that both grepped, edited and ran
 * `pytest` in `web-app` agree on every one of them whether one was DNS work and the other
 * was RBAC. The axis that can tell those apart is derived from the same evidence, is already
 * computed for every session in the corpus, and is not consulted.
 *
 * THE TWO THINGS THAT MAKE THIS MORE THAN A WRAPPER
 *
 * 1. `classifySession()` is SESSION grain, and a window is not a session. `motifs.mjs:321` does
 *    `classifySession(session).workType?.type` once and stamps the result on every window it cuts,
 *    so a 1,000-step working day hands its review window and its bugfix window the same
 *    `taskType` — the defect `procedure-signature.mjs` records in its `WORK_ROLES` doc comment and
 *    routes around with a window-grain `workRole`. Everything below is computed from a synthetic
 *    session holding only that window's slice of `session.steps`. `classifySession` is never called
 *    on the parent, and its output is never copied down.
 *
 * 2. `classifyFeatureAreas()` returns every area the transcript mentions. Taken whole it smears:
 *    `context-signals.mjs` measured `access-control::web-app` at 7 sessions with the area not even
 *    top-ranked in 6 of them, and one long session counting into six separate skill gaps — 16 gaps
 *    that became 3 once the bar was applied. That bar (top-2 rank AND more than one keyword hit) is
 *    reproduced here unchanged. Areas failing it are RETURNED as `incidentalAreas`, never dropped:
 *    "this window brushed past reporting once" is real context for a reader, and a filter that deletes
 *    its own input cannot be argued with.
 *
 * MEASURED, live corpus 2026-08-24 (119 eligible windows cut from 13 real successful sessions):
 * **112 of 119 windows carry primary areas that differ from their own session's**, and 10 of the 12
 * multi-window sessions contain two or more DIFFERENT primary-area sets inside one session. Those
 * are distinctions a session-grain label copied downward cannot represent at all. 95 windows carry
 * at least one primary area; the remaining 24 return empty arrays, which is an answer.
 */

import { deriveRepos } from './session-facets.mjs';
import {
  classifyFeatureAreas, classifyWorkType, loadSessionTaxonomy,
} from '../classification/classify.mjs';

/**
 * The PRIMARY bar, byte-identical to `context-signals.mjs`, which owns it and records the
 * measurement behind it. Re-declared rather than imported because `context-signals.mjs` keeps them
 * module-private; if that file ever exports them, delete these two lines and import instead — two
 * copies of a calibrated threshold is exactly the drift `motif-worklist.mjs` guards its evidence
 * version against.
 */
const PRIMARY_AREA_MAX_RANK = 2;
const PRIMARY_AREA_MIN_HITS = 2;

/**
 * Rank EVERY area the taxonomy defines, rather than the classifier's default `max: 4`.
 *
 * 4 is right for a skill gap, which groups on primary areas only. It is wrong here: at 4 an area
 * ranked 5th is discarded by the CLASSIFIER, so "matched weakly" and "never matched" arrive
 * indistinguishable and `incidentalAreas` under-reports the exact thing it exists to report.
 * Measured on the live corpus the widest window matches **12** areas, so any fixed cap under that
 * loses real matches. Lifting it cannot move `primaryAreas`: the bar is rank < 2 over a list sorted
 * by hits, and extending the tail never reorders the head.
 */
const areaRankLimit = (tax) => Object.keys(tax.featureAreas || {}).length || 4;

/** `area`, or `area/subArea` when a sub-area matched — the same key shape `context-signals.mjs`
 *  groups skill gaps on, so a window facet and a gap name can be compared without re-deriving. */
const areaKey = (fa) => (fa.subArea ? `${fa.area}/${fa.subArea}` : fa.area);

/**
 * The window's own steps, as a session the session-grain classifiers can be pointed at.
 *
 * `endStep ?? -1` reproduces the slice `motif-worklist.mjs` uses, so a window with no recorded span
 * yields NO steps here rather than quietly widening to the whole session — the failure this module
 * exists to prevent, arriving through the back door of a missing field.
 */
function windowSession(motif, session) {
  const steps = (session?.steps || []).slice(motif?.startStep ?? 0, (motif?.endStep ?? -1) + 1);
  return { ...session, steps };
}

/**
 * Classify one procedure window.
 *
 * @param {object} motif   a window from `motifs.mjs` — `startStep` / `endStep` index into `session.steps`
 * @param {object} session the session it was cut from
 * @returns {{repos: {anchor: string, related: string[]}, primaryAreas: string[],
 *            incidentalAreas: string[], workType: string}}
 */
export function windowFacets(motif, session) {
  const tax = loadSessionTaxonomy();
  const win = windowSession(motif, session);

  // The anchor is only PARTLY window-derived, and that limit is reported rather than patched
  // around: `deriveRepos` takes `session.repoName` as the anchor whenever the capture recorded one,
  // and falls back to the window's own detect-matched evidence only when it did not. Measured on
  // the live corpus, 1 of 119 windows therefore gets an anchor its session does not have. Deciding
  // the anchor here instead would fork repo detection away from the resolver every other consumer
  // reads, which costs more than it buys. `related` IS recomputed from the window's own text, and
  // varies across the windows of 8 of 13 sessions.
  const { anchorRepo, relatedRepos } = deriveRepos(win);

  const ranked = classifyFeatureAreas(win, tax, { max: areaRankLimit(tax) });
  const primaryAreas = [];
  const incidentalAreas = [];
  ranked.forEach((fa, rank) => {
    const primary = rank < PRIMARY_AREA_MAX_RANK && (fa.hits ?? 0) >= PRIMARY_AREA_MIN_HITS;
    (primary ? primaryAreas : incidentalAreas).push(areaKey(fa));
  });

  // An empty window has no shape to read, and `classifyWorkType` would still answer — `investigation`
  // at confidence 0.9 on the strength of "no file writes", which is true of a slice of zero steps
  // and says nothing about any work. A confident label over no evidence is the exact bug class
  // `skill-evaluation.md` names; `unknown` is the honest answer.
  const workType = win.steps.length ? (classifyWorkType(win, tax)?.type || 'unknown') : 'unknown';

  return {
    repos: { anchor: anchorRepo, related: relatedRepos },
    primaryAreas,
    incidentalAreas,
    workType,
  };
}
