/**
 * evalTerms.js — plain-English definitions for the Tier-3 evaluation metrics, in one place.
 *
 * The numbers this layer produces are meaningless to anyone who has not read the design docs:
 * "regression +0pp" tells a newcomer nothing, and worse, it *looks* like good news. Every term is
 * defined once here and reused by every view, so the explanation cannot drift from the number.
 *
 * The wording rules are the same ones the readers enforce:
 *   - never let an absent measurement read as a passing one;
 *   - never state a proxy as if it were the thing itself;
 *   - say what a number CANNOT tell you when that is the load-bearing fact (weak probes, low N).
 */

export const TERMS = {
  harness: {
    label: 'Harness',
    short: 'The agent program that ran the trials (Claude Code or Kiro).',
    long: 'Claude Code and Kiro load skills in different ways and bill in different units (dollars '
      + 'vs credits), so a result on one tells you nothing about the other. Each harness keeps its '
      + 'own results. They are never averaged together or compared, and a new run on one never '
      + 'replaces an older run on the other. A skill passes on a given harness, not everywhere.',
  },
  lift: {
    label: 'Lift',
    short: 'Did the skill help with its own task?',
    long: 'The same task runs twice: once with only this skill installed, and once with no skills '
      + 'at all. Lift is how much better the run with the skill did. Both runs get the exact same '
      + 'prompt, and the agent is never told a skill exists, so the skill has to prove itself.',
  },
  regression: {
    label: 'Regression (negative transfer)',
    short: 'Does carrying this skill make the agent worse at unrelated work?',
    long: 'A skill sits in the agent\'s context even on work it was not written for, and it can get '
      + 'in the way. This test runs a set of unrelated control tasks (called probes) with this skill '
      + 'installed and with nothing installed, and reports the difference. A skill can help its own '
      + 'task and still do more harm than good overall. This test can only find problems; a clean '
      + 'result here never counts as a benefit.',
  },
  passRate: {
    label: 'Pass rate',
    short: 'How often the whole task passed.',
    long: 'A task passes only when every check passes: the right files exist, no forbidden file was '
      + 'touched, every required pattern is there, and no forbidden pattern is. Differences are '
      + 'shown in percentage points (pp). +25pp means the task passed in 25 more runs out of every 100 '
      + 'with the skill.',
  },
  content: {
    label: 'Content score',
    short: 'How many of the individual content checks the run hit.',
    long: 'A finer measure than pass/fail. It helps when a task fails both ways but one attempt got '
      + 'noticeably further. Shown as an average, like 3.5 of 7.',
  },
  gated: {
    label: 'Gated vs raw',
    short: 'Gated scores a rule-breaking run as zero; raw does not.',
    long: 'A run that produced the wrong files or broke a forbidden rule gets 0 for content, no '
      + 'matter how many patterns it matched. Otherwise a run that, say, hardcoded a tenant ID could '
      + 'look like a win. The raw number stays visible because when BOTH runs break a rule, the gate '
      + 'zeroes both and hides any real difference between them.',
  },
  weakProbe: {
    label: 'Weak probe',
    short: 'The task already failed without the skill, so a drop could not show up here.',
    long: 'If the run with no skill already fails a task, the pass rate is at zero and cannot drop '
      + 'any further. A "+0pp" on that task means the test could not have seen a problem. It does not '
      + 'mean there is no problem. Look at the content score instead, and prefer probes that pass '
      + 'without any skill.',
  },
  smoke: {
    label: 'Smoke test only',
    short: 'Fewer than 3 runs per side. Worth a look, not a conclusion.',
    long: 'Agent runs vary from one try to the next. With only one or two runs per side, a '
      + 'difference can easily be luck. These numbers are worth looking at but not worth acting on.',
  },
  conditions: {
    label: 'Conditions',
    short: 'skill = only this skill installed. noskill = nothing installed.',
    long: 'Each run happens in a throwaway copy of the repo with every project skill folder removed. '
      + 'Afterwards the runner checks what was actually installed. A baseline that quietly had a '
      + 'skill in it would produce a believable but wrong number, which is the worst thing this '
      + 'test can do.',
  },
  measuredTrials: {
    label: 'Measured trials',
    short: 'Trials where an agent actually ran.',
    long: 'Runs started with --skip-agent only test the setup, against an untouched copy of the repo. '
      + 'They are kept in the record but add no tokens, cost, or result.',
  },
  incomplete: {
    label: 'Incomplete',
    short: 'The run was interrupted before it wrote its end record.',
    long: 'The plan is written down before any work starts, so a run that dies partway shows as '
      + 'unfinished. It never looks like a smaller run that completed.',
  },
  consistency: {
    label: 'Consistency (pass-all-K)',
    short: 'Did it pass EVERY run, or only some?',
    long: 'Agent runs vary, so one pass does not prove a skill works. Each side is run K times. '
      + 'pass-all-K asks whether all K runs passed, and that is the bar that counts. The research '
      + 'term pass@k means something weaker ("at least one of k passed"), so it is shown separately '
      + 'as pass-any-K and the two should never be swapped. A side that passed some runs and failed '
      + 'others is FLAKY. Treat that as unmeasured, not as half a pass. With fewer than 3 runs '
      + 'there is no consistency reading at all, and it shows as not measurable, never as 100%.',
  },
  tokens: {
    label: 'Tokens',
    short: 'All the text the run sent through the model, cached text included.',
    long: 'Cache reads and cache writes count as input: they are billed and they take up room in '
      + 'the context window. Leaving them out would make the run look cheaper on context than it was.',
  },
  verdict: {
    label: 'Verdict',
    short: 'The skill must not make results worse, and it must help in some way: quality or cost.',
    long: 'Two rules, applied in order and never traded off. (1) Correctness comes first. A skill '
      + 'that lowers the pass rate is a regression, no matter how much cheaper it was. (2) The skill '
      + 'has to help somehow. Either the task passes more often (capability lift), or it passes just '
      + 'as often for less (efficiency lift: at least 15% lower spend, or at least 15% fewer turns '
      + 'without spend rising more than 5%). An efficiency lift needs 3+ runs per side and a '
      + 'difference that stands out from run-to-run noise. Tokens are shown for context but do not '
      + 'decide anything. Equal results with no real cost change means the skill is not worth the '
      + 'context it takes up.',
  },
};

const pp = (x) => `${x >= 0 ? '+' : ''}${Math.round(x * 100)}pp`;
const sd = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;

/** One sentence on whether a pass-rate difference can be told apart from noise (lib/stats.mjs). */
export function explainInterval(ci) {
  if (!ci) return '';
  const p = (x) => `${x > 0 ? '+' : ''}${Math.round(x * 100)}`;
  return ci.significant
    ? ` The likely range (95% interval) is ${p(ci.lo)} to ${p(ci.hi)}pp, which does not include zero, so the difference is unlikely to be luck.`
    : ` The likely range (95% interval) is ${p(ci.lo)} to ${p(ci.hi)}pp. That includes zero, so with this few runs the difference could just be luck.`;
}

/** One plain sentence for a lift result — or an honest sentence about its absence. */
export function explainLift(t) {
  if (!t || t.liftMeasured === false) return 'Lift has not been measured for this skill yet.';
  const dir = t.outcomePassRateDelta > 0 ? 'more often' : t.outcomePassRateDelta < 0 ? 'less often' : 'exactly as often';
  const base = `With the skill installed, the task passed ${dir} `
    + `(${Math.round(t.skill.outcomePassRate * 100)}% vs ${Math.round(t.noskill.outcomePassRate * 100)}% of runs).`
    + explainInterval(t.passRateInterval);
  if (t.lift == null) return base;
  const grad = t.lift > 0
    ? `It also hit ${sd(t.lift)} more content checks per run (out of ${t.contentTotal}).`
    : t.lift < 0
      ? `It hit ${sd(t.lift)} content checks per run (out of ${t.contentTotal}), fewer than without it.`
      : 'Content checks came out the same either way.';
  return `${base} ${grad}`;
}

const VERDICT_COPY = {
  REGRESSION: 'REGRESSION: the task passed LESS often with the skill than without it.',
  CAPABILITY_LIFT: 'CAPABILITY LIFT: the task passed MORE often with the skill than without it.',
  EFFICIENCY_LIFT: 'EFFICIENCY LIFT: the task passed just as often either way, and the skill got '
    + 'there for clearly less (lower spend, fewer turns, or both).',
  NO_BENEFIT: 'NO BENEFIT: the task passed just as often either way, and spend and turns did not '
    + 'clearly improve. On this task the skill is not worth the context it takes up.',
  EFFICIENCY_REGRESSION: 'EFFICIENCY REGRESSION: the task passed just as often either way, but the '
    + 'skill made it clearly more expensive (more spend, more turns, or both).',
  UNMEASURED_BENEFIT: 'BENEFIT UNMEASURED: the task passed just as often either way, but there is '
    + 'not enough evidence yet to say whether the skill made it cheaper. Either too few runs have '
    + 'cost data, or the cost change is too small to tell apart from noise. More runs would settle it.',
};

/**
 * One plain sentence for the scoring rule: correctness absolute, benefit required either way. Pass
 * @param t the Tier-3 result object (readTier3Result's return, as served in `outcome`).
 * Returns null when there is no verdict to explain (lift itself unmeasured/uncalibrated) — the
 * caller renders nothing rather than a confusing "REGRESSION" label for a case that was never run.
 */
export function explainVerdict(t) {
  if (!t || !t.verdict) return null;
  const label = VERDICT_COPY[t.verdict] || t.verdict;
  const cc = t.costComparison;
  const pct = (x) => (x == null ? 'n/a' : `${x >= 0 ? '+' : ''}${Math.round(x * 100)}%`);
  let s = label;
  if (cc?.measured) {
    // COST FIRST, and tokens marked as context rather than listed as a peer. `total_cost_usd` is
    // the billed figure and is cache-aware; the token count folds cache reads, cache writes and
    // fresh input at 1:1, so it can move opposite to the bill. Printing them as a matching pair is
    // how a reader concludes the cheaper run used fewer tokens, which is not what either says.
    s += cc.verdictMeasurable
      ? ` Cost ${pct(cc.costDeltaPct)} and turns ${pct(cc.turnsDeltaPct)} with the skill; these two `
        + `decide the verdict. Tokens ${pct(cc.tokensDeltaPct)} (shown for context only). `
        + `Runs with usage data: ${cc.skillRuns} with the skill, ${cc.noskillRuns} without.`
      : ` Cost ${pct(cc.costDeltaPct)} and turns ${pct(cc.turnsDeltaPct)} with the skill, but only `
        + `${Math.min(cc.skillRuns, cc.noskillRuns)} run(s) have usage data. That is under the 3 per `
        + 'side needed, so treat it as a hint only.';
    const forms = cc.benefitForms;
    if (forms && (forms.spend || forms.turns)) {
      s += ` Where the saving came from: ${[forms.spend && 'lower spend', forms.turns && 'fewer turns']
        .filter(Boolean).join(' and ')}.`;
    }
    // Where a spend change came from. Only when both sides recorded the split — a condition whose
    // runs predate the cache fields is unknown, not uncached, and must not be described either way.
    if (cc.cacheComparable) {
      s += ` Cache reads ${pct(cc.cacheReadDeltaPct)}, cache writes ${pct(cc.cacheCreationDeltaPct)}, `
        + `fresh input ${pct(cc.freshInputDeltaPct)}. Cache reads cost much less than fresh input, `
        + 'so a change in spend usually shows up here.';
    }
  } else {
    s += ' No cost data was recorded for one or both sides.';
  }
  if (t.headroom?.none) {
    s += ' Without the skill this task already passes every run, so pass-rate lift can only ever '
      + 'be +0% here. This task cannot show a capability lift, only an efficiency one at best.';
  }
  return s;
}

/** One plain sentence for a regression result, including what it could NOT have detected. */
export function explainRegression(g) {
  if (!g) {
    return 'Not measured. Nobody has run this skill against the unrelated probe tasks yet. That is '
      + 'an absence of evidence, not a clean result.';
  }
  const n = g.casesMeasured;
  const cases = `${n} unrelated task${n === 1 ? '' : 's'}`;
  let s = g.outcomePassRateDelta === 0
    ? `Across ${cases}, having this skill installed changed the pass rate by ${pp(0)}, so no measured effect.`
    : `Across ${cases}, having this skill installed changed the pass rate by ${pp(g.outcomePassRateDelta)}.`;
  if (g.contentRegressed?.length) {
    s += ` Content quality dropped on ${g.contentRegressed.length} of them`
      + (g.rawContentDelta != null ? ` (${sd(g.rawContentDelta)} checks per run on average)` : '') + '.';
  }
  if (g.efficiencyRegressed?.length) {
    s += ` On ${g.efficiencyRegressed.length} of them the answer was just as good, but clearly more expensive to reach (more spend or turns).`;
  }
  if (g.weakProbes?.length === n) {
    s += ' Every task here is a weak probe: it already failed without the skill, so a pass-rate drop '
      + 'could not have shown up even if one existed.';
  } else if (g.weakProbes?.length) {
    s += ` ${g.weakProbes.length} of them are weak probes (they already fail without the skill), so a pass-rate drop there cannot be seen.`;
  }
  s += explainInterval(g.passRateInterval);
  if (g.runsPerCondition < 3) {
    s += ` Only ${g.runsPerCondition} run per side, so this is indicative, not a verdict.`;
  }
  return s;
}

export const TERMS_CALIBRATION = {
  label: 'Calibration',
  short: 'Has the test shown it can tell a good answer from a bad one?',
  long: 'Each test ships with an example good answer and an example bad answer. The test is '
    + 'calibrated when the good one scores PASS and the bad one scores FAIL, using the same scorer '
    + 'that grades real runs. Until then nobody knows if the test measures anything, so its lift '
    + 'shows as UNCALIBRATED instead of a number.',
};

/** One plain sentence about a skill's calibration state — including the states that are NOT pass. */
export function explainCalibration(c) {
  if (!c || c.tests === 0) {
    return 'This skill has no tests, so there is no way to measure whether it helps. That is an '
      + 'absence of evidence, not a clean result.';
  }
  if (c.allCalibrated) {
    return `All ${c.total} test(s) are calibrated: each one passes its example good answer and has `
      + 'no dead checks, so running them measures something real. (A test can also include an '
      + 'example bad answer to prove its checks can fail. That part is optional.)';
  }
  return `${c.calibrated} of ${c.total} test(s) are calibrated. The others have not shown they can `
    + 'tell a right answer from a wrong one, so their results will read UNCALIBRATED, never as a '
    + 'number. Fix their example answers before paying for a run.';
}

/** Why a specific test is not calibrated, in words rather than field names. */
export function explainDeadChecks(r) {
  if (!r?.deadChecks?.length) return null;
  return `${r.deadChecks.length} check(s) are DEAD: even the example good answer fails them, so no `
    + 'correct answer could pass. The check is asking for something a right answer does not have.';
}

/**
 * Overlap, in words a reader who has never heard of Jaccard can act on.
 *
 * The raw value (IDF-weighted Jaccard, 0..1) rendered as "0.078" told a non-specialist nothing.
 * It DOES have a plain reading — roughly the share of the two descriptions' distinctive wording
 * that is the same — so it is shown as "≈8% shared wording", with the raw value kept in a hover
 * tooltip for anyone comparing against logs.
 *
 * The ONLY threshold used is the duplicate gate's own operating point (0.6, DUPLICATE_THRESHOLD in
 * lib/skill-overlap.mjs): above it the pipeline itself would flag a new draft as a duplicate, so
 * saying that is reporting, not judgement. No invented high/medium/low bands — the scale is an
 * uncalibrated proxy and the RANKING is the usable part.
 */
export const OVERLAP_FLAG_THRESHOLD = 0.6;

export function describeOverlap(overlap) {
  if (overlap == null || Number.isNaN(overlap)) return null;
  const pct = Math.round(overlap * 100);
  return {
    pct: `\u2248${pct}%`,
    words: `\u2248${pct}% shared wording`,
    raw: overlap.toFixed(3),
    flagged: overlap >= OVERLAP_FLAG_THRESHOLD,
  };
}

/** A CHANGE in overlap, as percentage points with a direction word — "+0.014" reads as noise,
 *  "≈1pp closer" reads as what happened. */
export function describeOverlapDelta(delta) {
  if (delta == null || Number.isNaN(delta)) return null;
  const pp = Math.abs(Math.round(delta * 100));
  if (pp === 0) return 'unchanged';
  return `\u2248${pp}pp ${delta > 0 ? 'closer to its nearest neighbour' : 'further from its nearest neighbour'}`;
}

/**
 * The one-line "what is this stage waiting on" text for an evaluation row. Pure so the wording is
 * testable. A row with recorded runs can never say "no agent has run it": that sentence is only
 * true when runCount is 0, and printing it next to "4 runs" contradicts itself.
 */
export function stageDetail(row, stepLabel = (id) => id, stepCount = 2) {
  const runs = Number(row.runCount) || 0;
  if (row.notInLibrary) return runs > 0 ? `not in the library · ${runs} run(s) recorded` : 'not in the library';
  if (row.stale?.length) return `${row.stale.map(stepLabel).join(' + ')} measured on an older version`;
  if (row.missing?.length === stepCount) {
    return runs > 0 ? `${runs} run(s) recorded, no complete result yet` : 'no agent has run it';
  }
  if (row.missing?.length) return `${row.missing.map(stepLabel).join(' + ')} never run`;
  if (row.underpowered?.length) {
    return `${row.underpowered.map(stepLabel).join(' + ')} has ${Math.min(...row.underpowered.map((id) => row.k[id]))} run(s) per side, needs ${row.minK}`;
  }
  return `runs per side: ${row.k.lift} lift, ${row.k.regression} regression`;
}
