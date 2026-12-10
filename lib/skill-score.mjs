/**
 * skill-score.mjs — ONE number across every gate, weighted by what it actually tells you.
 *
 * The problem it fixes, measured on the live corpus: 34 of 36 skills score Structure gate = 100/100, all 36
 * fail at least one advisory check, and 32 have no usable test. Structure gate is the number on screen, and
 * it asks eleven structural questions — is the description long enough, are there two tags, is there
 * a "use when" — none of which is whether the skill works. Everything that would contradict it is
 * advisory and rolls up nowhere. So a skill with no evidence behind it displays 100/100.
 *
 * That is exactly the trap the steering doc names: "structural gates are not quality gates — never
 * cite a Structure gate pass as evidence a skill is good." Until now the scoring said the opposite.
 *
 * ─── The weights, and why ──────────────────────────────────────────────────────────────────────
 *
 * Deliberately EVIDENCE-DOMINANT. Structure is cheap to satisfy and nearly everything satisfies it,
 * so it cannot be worth much or the score means what Structure gate already meant. The empirical half is
 * expensive, is the only thing that answers the actual question, and is therefore worth the most.
 *
 *   structure  25   the structure rubric — shape, routability, no machine paths
 *   tests      25   ships a real, non-template test (the precondition for measuring anything)
 *   empirical  50   Tier 3 actually run: lift measured, and a verdict that is not a regression
 *
 * A perfectly-shaped skill with no test therefore tops out at 25/100. That is the honest answer, and
 * it is the point: the number should only move when real evidence arrives.
 *
 * SAFETY IS NOT IN THE SCORE AT ALL. It is a RELEASE CONDITION, reported beside the number and
 * never folded into it.
 *
 * It was briefly a hard zero, and that was wrong in both directions. Measured: exactly 2 of 36
 * skills trip a blocking pattern, and BOTH are true positives on legitimate documented procedure —
 * `load-local-dump`'s `DROP DATABASE IF EXISTS` teardown and `setup-context-mcp`'s nvm
 * `curl | bash`. Zeroing them marked two good skills 0/100, while safety did not actually block
 * approval (`advisory.safety` is not part of overallPass). So it maximally distorted the number
 * and protected nothing.
 *
 * Weighting it low is worse still: it would price harm at a few points, which invites trading it
 * against structure. A quality score and a go/no-go are different kinds of statement, and mixing
 * them makes both unreadable. So the score answers "how good is this?" and `safety` answers "may it
 * ship?", separately — and approval consults the second directly.
 *
 * ─── What it does NOT do ───────────────────────────────────────────────────────────────────────
 *
 * It does not retro-fail the shipped library. `passes()` is advisory for an installed skill and
 * blocking only for a NEW candidate under review: 32 of 36 shipped skills have no test, and a check
 * that fails what already ships wedges the pipeline on findings nobody can act on. The score is
 * still shown honestly for them — that is the difference between reporting a gap and blocking on it.
 */

// The K floor for calling a correctness drop proven, shared with `consistency()` so the score and
// the consistency report can never disagree about what counts as measurable.
import { MIN_CONSISTENCY_RUNS } from './skill-eval.mjs';

export const WEIGHTS = Object.freeze({ structure: 25, tests: 25, empirical: 50 });

/** The bar a NEW candidate must clear. Chosen, not derived — say so rather than let a round number
 *  look like a measurement. It is reachable only with a real test AND a real Tier-3 result, which
 *  is the intent: those are the two things the old scoring let a skill skip. */
export const PASS_THRESHOLD = 70;

/**
 * @param {object} gateResult  from runGates()
 * @param {object|null} tier3  from readTier3Result(), or null when never run
 * @returns {{ score, components, safetyBlocked, reasons, weights, threshold }}
 */
export function combinedScore(gateResult, tier3 = null) {
  const rows = gateResult?.rows ?? [];
  const row = (id) => rows.find((r) => r.id === id);
  const reasons = [];

  // ── Safety: reported beside the score, never inside it ───────────────────
  const safety = row('advisory.safety');
  const safetyBlocked = safety ? safety.pass === false && (safety.blocking?.length ?? 0) > 0 : false;
  // Named, not just flagged. Two of the corpus's hits are TRUE POSITIVES on legitimate documented
  // procedure (an nvm `curl | bash`, a `DROP DATABASE IF EXISTS` teardown), so a bare "unsafe" is
  // unjudgeable — the reader needs to see which pattern fired to tell those apart from a real one.
  const safetyPatterns = (safety?.blocking ?? []).map((b) => b.label);

  // ── Structure (25) — the structure rubric, scaled ───────────────────────────
  const structureScore = typeof gateResult?.structureScore === 'number' ? gateResult.structureScore : 0;
  const structure = (structureScore / 100) * WEIGHTS.structure;
  if (structureScore < 100) reasons.push(`structure ${structureScore}/100`);

  // ── Tests (25) — all or nothing, because half a test measures nothing ────
  // Tests gate already treats an unfilled starter template as absent; this inherits that judgement
  // rather than re-deriving it, so the two can never disagree about what counts as a test.
  const testsGate = row('tests');
  const hasTest = testsGate ? testsGate.pass === true : false;
  const tests = hasTest ? WEIGHTS.tests : 0;
  if (!hasTest) {
    reasons.push(testsGate?.templateCount ? 'test is still the starter template' : 'ships no usable test');
  }

  // ── Empirical (50) — the only part that says whether it helps ────────────
  // Split so a run that happened but went badly is not scored the same as one that never ran:
  // half for having been measured at all, half for the verdict being good.
  // A TEST IS A PRECONDITION for crediting evidence. Tier 3 runs the skill's own test, so a stored
  // result with no test behind it describes an experiment that can no longer be re-run or checked —
  // a stale number with its ruler deleted. Scoring it would let a skill keep credit for evidence
  // nobody can reproduce. Found by a test asserting the combination could not pass; it could.
  let empirical = 0;
  let regressed = false;
  let provisionalRegression = false;
  const measured = !!tier3 && tier3.liftMeasured !== false;
  if (measured && !hasTest) {
    reasons.push('measured earlier, but the test behind that result is gone, so the result does not count');
  } else if (!measured) {
    reasons.push('never measured by a real agent run');
  } else {
    empirical += WEIGHTS.empirical / 2;
    const verdict = tier3.verdict ?? null;
    if (verdict === 'CAPABILITY_LIFT' || verdict === 'EFFICIENCY_LIFT') empirical += WEIGHTS.empirical / 2;
    else if (verdict === 'REGRESSION') {
      // A hard zero is a claim that harm was DEMONSTRATED, so it needs a K that can demonstrate it.
      //
      // `consistency()` already refuses to call anything below MIN_CONSISTENCY_RUNS measurable, and
      // the efficiency verdict already refuses to fire below MIN_COST_RUNS — but the correctness
      // verdict had no floor at all, so ONE run per arm could zero a skill outright. That is not
      // hypothetical: `write-db-tests` sat at 0/100 on a single stale kiro-cli run where the
      // content score was identical (4/4) in both arms and only the outcome flag differed. The
      // system knew the run proved nothing — `consistencyMeasurable: false` — and zeroed on it
      // anyway. An asymmetry where good news needs three runs and bad news needs one is not
      // conservatism; it is just a different way of trusting a single run.
      //
      // Below the floor the observation is kept and stated, and it still earns NO evidence credit —
      // a run that went badly is not a run that showed benefit. It simply is not called proof.
      const k = Math.min(tier3.noskill?.runs ?? 0, tier3.skill?.runs ?? 0);
      if (k >= MIN_CONSISTENCY_RUNS) {
        // Zeroed outright, not merely denied the empirical half. Otherwise a skill MEASURED to make
        // things worse scores exactly the same as one nobody has measured (both 50 with structure
        // and tests), which says proven harm is no worse than an unknown. It is worse: it is the
        // one thing here that has actually been demonstrated. Mirrors scoreVerdict's own rule that
        // correctness is absolute and cannot be bought back.
        regressed = true;
        reasons.push(`measured over ${k} runs with and without the skill, and the task passed less often `
          + 'with it than with no skill at all');
      } else {
        provisionalRegression = true;
        empirical = 0;
        reasons.push(`a run showed the task passing less often with the skill, but that was only ${k} run(s) `
          + `each way, below the ${MIN_CONSISTENCY_RUNS} needed to tell real harm from `
          + 'bad luck. It is not scored as proven harm, and it earns no evidence points either. Run it again '
          + `${MIN_CONSISTENCY_RUNS} or more times each way to settle it`);
      }
    }
    else reasons.push(`measured, verdict ${String(verdict ?? 'unknown').replace(/_/g, ' ').toLowerCase()}`);
  }

  // A provisional regression zeroes the EVIDENCE half but not the halves it says nothing about —
  // structure and a shipped test are facts about the skill, unaffected by one inconclusive run.
  const raw = structure + tests + (provisionalRegression ? 0 : empirical);
  return {
    // Only a proven regression zeroes the score, because that IS a quality statement: a real run
    // measured the skill making things worse. A safety hit is not a quality statement — it is a
    // release condition, carried alongside so it can block without distorting the measurement.
    score: regressed ? 0 : Math.round(raw),
    safetyBlocked,
    regressed,
    // Reported separately so a reader (and `passes()`) can tell "shown to be harmful" from "one run
    // hinted at harm and nobody has re-run it". Collapsing them would make the weaker claim
    // unreadable in exactly the direction that matters.
    provisionalRegression,
    components: {
      structure: { earned: Math.round(structure), of: WEIGHTS.structure },
      tests: { earned: tests, of: WEIGHTS.tests },
      empirical: { earned: Math.round(empirical), of: WEIGHTS.empirical },
    },
    safetyPatterns,
    reasons: safetyBlocked
      ? [`blocking safety pattern: ${safetyPatterns.join('; ') || 'unnamed'}`, ...reasons]
      : reasons,
    weights: WEIGHTS,
    threshold: PASS_THRESHOLD,
  };
}

/**
 * Whether this score clears the bar. Blocking for a candidate, advisory for a shipped skill —
 * see the header. The caller says which it is rather than this guessing from context.
 */
export function passes(score, { blocking = false } = {}) {
  if (!blocking) return null; // advisory: report the number, assert nothing
  // Safety is consulted HERE rather than having been baked into the number. Same outcome for a
  // candidate — it cannot ship — without the score lying about its quality.
  // `provisionalRegression` blocks a CANDIDATE too. The score alone would already refuse it (no
  // evidence credit puts the ceiling at 50, under the threshold), but saying it explicitly means the
  // rule survives a future reweighting rather than depending on the arithmetic staying where it is.
  return score.score >= PASS_THRESHOLD && !score.safetyBlocked
    && !score.regressed && !score.provisionalRegression;
}

/** One sentence a reader can act on, including when the answer is "nothing measured it". */
export function explainScore(s) {
  if (!s) return 'Not scored.';
  if (s.regressed) return 'Scored 0. Real runs showed the task passing less often with this skill than with no skill at all.';
  const c = s.components;
  const parts = [
    `structure ${c.structure.earned}/${c.structure.of}`,
    `tests ${c.tests.earned}/${c.tests.of}`,
    `evidence ${c.empirical.earned}/${c.empirical.of}`,
  ];
  const tail = c.empirical.earned === 0
    ? ' Most of the score is reserved for evidence that the skill helps, which nothing has produced yet.'
    : '';
  // Stated after the score, not folded into it: it does not change how good the skill is, it
  // changes whether it may ship.
  const safety = s.safetyBlocked
    ? ` BLOCKED from shipping by a safety pattern: ${s.safetyPatterns.join('; ')}. Some matches are fine, documented steps, so the pattern is named here for you to judge.`
    : '';
  return `${s.score}/100 — ${parts.join(', ')}.${tail}${safety}`;
}
