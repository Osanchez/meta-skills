/**
 * eval-state.mjs — where a skill currently sits in the evaluation process.
 *
 * The evaluation of a skill is a sequence of named steps, each answering a question the previous
 * one cannot. Reporting the raw results ("lift +0.5", "regression unmeasured") makes a reader
 * assemble the state in their head, and the thing they most need to know — *how far has this
 * actually been checked* — is exactly the thing that never appears. So the steps are named, ordered,
 * and a skill occupies exactly one state at a time.
 *
 * The states, weakest evidence first:
 *
 *   unscreened  Nothing could be read. Not a result, a broken file.
 *   screened    The free static tiers ran (structure, budget, safety, anti-patterns). No agent has
 *               ever exercised this skill. This is where the whole library starts, and where most
 *               of it still is — a state that must never read as "fine".
 *   piloted     ONE empirical half has been run. Indicative, not proof: the other half is unknown,
 *               and the half that exists may be a single trial.
 *   measured    BOTH halves have been run — it helps its own task, and it was checked against tasks
 *               it was not written for. Still not repeatable evidence if K < 3.
 *   confirmed   Both halves at K >= 3, so consistency is measurable rather than assumed.
 *   stale       It WAS measured, and then the skill was edited. The old numbers describe text that
 *               no longer exists. This is a demotion, and it is reachable from any measured state.
 *
 * Two design points worth stating, because both are places this could quietly lie:
 *
 * 1. The two empirical halves are INDEPENDENT experiments, not consecutive ones. A skill can have
 *    negative-transfer results and no lift results (`report-view` is exactly that). So `piloted` does
 *    not mean "lift done, transfer next" — it means one of the two exists, and `missing` names
 *    which. A strictly linear machine would have reported that skill as `screened` and buried the
 *    regression run that really happened.
 *
 * 2. `stale` outranks nothing. It is not progress, it is invalidation, and it is deliberately a
 *    STATE rather than a badge so that a skill edited after measurement cannot keep displaying
 *    `confirmed`. Editing a skill is supposed to cost you your evidence.
 */

import { TIER3_STATE } from './library-eval.mjs';
import { testsFolderText } from './skill-eval.mjs';

/** Ordered weakest-first. `rank` is what a UI sorts on; ids are stable and safe to store. */
export const EVAL_STATES = [
  {
    id: 'unscreened',
    rank: 0,
    label: 'Unscreened',
    short: 'Could not be read',
    long: 'The SKILL.md could not be read, so nothing about this skill has been checked. Fix the file first.',
    tone: 'bad',
  },
  {
    id: 'screened',
    rank: 1,
    label: 'Screened',
    short: 'Static checks only. No agent has run it yet',
    long: 'The free checks ran: structure, token budget, safety, and known bad patterns. They cannot '
      + 'tell you whether the skill helps, because no agent has used it yet. Most skills are here.',
    tone: 'muted',
  },
  {
    id: 'piloted',
    rank: 2,
    label: 'Piloted',
    short: 'One of two agent tests run. Early signal only',
    long: 'An agent has used this skill, but only one of the two tests has run. The other result is '
      + 'unknown. Treat it as unchecked, not as a pass.',
    tone: 'warn',
  },
  {
    id: 'measured',
    rank: 3,
    label: 'Measured',
    short: 'Both tests run, but fewer than 3 times each',
    long: 'Both tests have run: does it help its own task, and does it hurt other tasks. With fewer '
      + 'than 3 runs each, you cannot tell a steady result from a lucky one. Agents vary from run to run.',
    tone: 'accent',
  },
  {
    id: 'confirmed',
    rank: 4,
    label: 'Confirmed',
    short: 'Both tests run 3 or more times each',
    long: 'Both tests ran at least 3 times with and without the skill, so you can see whether it passes '
      + 'every time. This is the strongest result the evaluator can give today.',
    tone: 'ok',
  },
  {
    id: 'stale',
    rank: -1,
    label: 'Stale',
    short: 'Measured, then the skill was edited',
    long: 'The results are for an older version of the skill. Any edit throws out the old results on '
      + 'purpose, since they no longer describe the text. Run the tests again to get new ones.',
    tone: 'bad',
  },
];

export const EVAL_STATE_BY_ID = new Map(EVAL_STATES.map((s) => [s.id, s]));

/** The two empirical halves, named as steps so a run can say which one it was a recording of. */
export const EVAL_STEPS = [
  {
    id: 'lift',
    label: 'Lift',
    question: 'Does it help its own task?',
    command: (skill) => `node bench/run-skill-test.mjs ${skill} --runs 3`,
  },
  {
    id: 'regression',
    label: 'Transfer',
    question: 'Does it hurt tasks it was not written for?',
    command: (skill) => `node bench/run-skill-regression.mjs ${skill} --runs 3`,
  },
];

const MIN_K = 3;

/**
 * Resolve one skill's state from its library snapshot record (see `snapshotSkill`).
 *
 * Returns the state id plus what is missing and what to run next, because a state with no exit is a
 * label rather than a process. `missing` lists step ids, never a vague count.
 */
export function evaluationState(snap) {
  if (!snap) {
    return {
      state: 'unscreened', missing: EVAL_STEPS.map((s) => s.id), stale: [], underpowered: [],
      nextStep: null, nextCommand: null, nextBlockedReason: null, k: { lift: 0, regression: 0 }, minK: MIN_K,
    };
  }

  const t = snap.tier3 ?? {};
  const halves = [
    { id: 'lift', measured: !!t.liftMeasured, vintage: t.liftVintage, k: t.liftK ?? 0 },
    { id: 'regression', measured: !!t.regressionMeasured, vintage: t.regressionVintage, k: t.regressionRunsPerCondition ?? 0 },
  ];

  const missing = halves.filter((h) => !h.measured).map((h) => h.id);
  // Only a half that was actually measured can be stale; an unmeasured one is simply missing.
  const stale = halves.filter((h) => h.measured && h.vintage === TIER3_STATE.STALE).map((h) => h.id);
  // A half that is measured but under-sampled is also unfinished work. Without this, `measured`
  // was a state with no exit — the reader could see it was not confirmed but not what to do, which
  // is how a process board turns back into a label.
  const underpowered = halves.filter((h) => h.measured && h.vintage !== TIER3_STATE.STALE && h.k < MIN_K).map((h) => h.id);
  const nextStep = EVAL_STEPS.find((s) => missing.includes(s.id))
    ?? EVAL_STEPS.find((s) => stale.includes(s.id))
    ?? EVAL_STEPS.find((s) => underpowered.includes(s.id))
    ?? null;

  // A skill with no tests of its own cannot be lift-tested, so suggesting the run command is worse
  // than suggesting nothing: `run-skill-test.mjs <skill>` exits with "no lift tests for <skill>".
  // Measured on this corpus, only 4 of 36 skills carry tests — so for 32 of them the UI was
  // handing out a command that could only fail, which reads as a broken tool rather than as
  // missing work. The real next step there is to WRITE a test, and it is named as such.
  //
  // Regression is deliberately still offered: it runs a skill against OTHER skills' probes, so it
  // is meaningful even for a skill with none of its own.
  const hasTests = (snap.testSpecs ?? 0) > 0;
  const blockedOnTests = !hasTests && nextStep?.id === 'lift';
  const nextCommand = blockedOnTests ? null : (nextStep ? nextStep.command(snap.name) : null);
  const nextBlockedReason = blockedOnTests
    ? 'This skill has no tests yet, so the "does it help" run has nothing to run. Write one under '
      + `${testsFolderText(snap.name)} with a good example answer and a bad one.`
    : null;

  // Order matters: staleness is checked before any measured state can be claimed, so an edited
  // skill can never keep showing the state its old numbers earned.
  let state;
  if (stale.length) state = 'stale';
  else if (missing.length === EVAL_STEPS.length) state = 'screened';
  else if (missing.length) state = 'piloted';
  else if (halves.every((h) => h.k >= MIN_K)) state = 'confirmed';
  else state = 'measured';

  return {
    state,
    missing,
    stale,
    underpowered,
    nextStep: nextStep?.id ?? null,
    nextCommand,
    nextBlockedReason,
    // Per-half K, so "measured" can show WHY it is not confirmed rather than just not being it.
    k: { lift: halves[0].k, regression: halves[1].k },
    minK: MIN_K,
  };
}

/**
 * The evaluation state of a skill that has results but is NOT in the library.
 *
 * Two different situations used to share one answer ("Unscreened: could not be read"):
 *  - an in-review candidate, whose SKILL.md exists in its staging dir. It is read from there (`snap`)
 *    so the stage comes from its actual results, and it is marked `inReview` with the candidate id
 *    so the UI can link to its Review entry.
 *  - a skill that is neither in the library nor in review. Nothing can be read, and the honest
 *    label is "not in the library", not a claim that a file is broken.
 *
 * `candidate` is `{ id, status }` or null; `snap` is a `snapshotSkill` record or null.
 */
export function evaluationStateOutsideLibrary(snap, candidate = null) {
  if (candidate && snap) {
    return { ...evaluationState(snap), inReview: { id: candidate.id, status: candidate.status ?? null }, notInLibrary: false };
  }
  return {
    ...evaluationState(null),
    inReview: candidate ? { id: candidate.id, status: candidate.status ?? null } : null,
    notInLibrary: !candidate,
  };
}
