/**
 * run-cost.mjs — what one live agent run of a skill has ACTUALLY cost, from that skill's own log.
 *
 * This replaced the budget cap. The cap asked the reader to name a dollar figure before a run they
 * had no basis to price, then halted the queue when measured spend reached it — a guess at the
 * front and a hard stop at the back, neither of them informative. What a reader actually wants
 * before spending is the one thing the system already knows: what this skill's runs have cost
 * before. That is a MEASUREMENT, and it is per-skill, which is the distinction that matters. The
 * flat `$2.25/trial` figure this project deleted was a mean of one model's runs applied to every
 * skill on every harness; a mean of THIS skill's own priced trials is the opposite of that.
 *
 * The unit is one TRIAL — one live agent invocation, one condition, one case — because that is
 * what the harness bills and what the eval log records. A whole lift or regression run is
 * `trials × this`, and the confirm dialog already states its trial count as a fact.
 *
 * Four rules keep the number honest, all of them this repo's standing ones:
 *
 *   - IT IS THIS SKILL'S OWN HISTORY OR IT IS NOTHING. A skill with no priced trial of its own
 *     returns `basis: 'none'` and a null figure. There is deliberately NO library-mean fallback:
 *     skills differ enormously in what one run costs — the live corpus spans $0.13 to $5.32 a
 *     trial, a 40x range — so a library mean is not an approximation of a particular skill's cost,
 *     it is a number about a different question. Filling the gap with it would be the flat
 *     `$2.25/trial` estimate this project already deleted, wearing a per-skill label. The surfaces
 *     say the figure will exist after a few runs, which is true, and say nothing else, which is
 *     the honest amount to say.
 *   - ONLY PRICED TRIALS COUNT. A trial with no parsed `usage.costUsd` (a `--skip-agent` plumbing
 *     check, an unparsed usage record, a harness that bills credits) contributes nothing to the
 *     mean AND is counted separately as `unpricedTrials`. It is never treated as a $0 trial —
 *     averaging in zeros for runs that cost real credits would drag the mean toward a number no
 *     run ever cost.
 *   - `n` AND THE SPREAD TRAVEL WITH THE MEAN. One trial is not an average, and a mean of $0.52
 *     over a $0.11–$1.80 range is a different fact than the same mean over $0.50–$0.54. Both are
 *     returned so no surface can show the mean alone.
 *   - THE MODELS ARE NAMED. Pooling two models' prices into one figure is precisely the deleted
 *     estimate's bug. The mean does not refuse to pool — with this corpus that would return
 *     nothing almost everywhere — but it reports every model that fed it, so a reader can see when
 *     the number spans two.
 */

import { readEvalSessions } from './skill-eval-log.mjs';

/** Enough history to call it an average rather than an anecdote. Below this the figure still ships — refusing to show two real trials helps nobody — but callers render `n` beside it and say so. */
export const THIN_HISTORY = 3;

/**
 * Every priced trial in a set of sessions, flattened.
 *
 * Session-level `costUsd` is a SUM over its trials, so averaging sessions would answer "what does
 * a session cost" — a number that moves with K and the case count and therefore describes no
 * repeatable unit. The trial is the unit that does not move.
 */
function pricedTrials(sessions) {
  const priced = [];
  let unpriced = 0;
  for (const s of sessions) {
    for (const t of s.trials || []) {
      // A trial the agent never ran is a plumbing check, not a measurement — it is not unpriced
      // work, it is no work, so it is not counted in either tally.
      if (t.agentRan === false) continue;
      const usd = t.usage?.costUsd;
      if (Number.isFinite(usd) && usd > 0) priced.push({ usd, model: t.model ?? s.model ?? null, kind: t.kind ?? s.kind ?? null });
      else unpriced += 1;
    }
  }
  return { priced, unpriced };
}

function summarise(priced, unpriced, basis, scope) {
  if (priced.length === 0) {
    return {
      basis: 'none',
      scope,
      costPerRunUsd: null,
      trials: 0,
      unpricedTrials: unpriced,
      minUsd: null,
      maxUsd: null,
      models: [],
      thin: false,
    };
  }
  const total = priced.reduce((a, t) => a + t.usd, 0);
  const amounts = priced.map((t) => t.usd);
  return {
    basis,
    scope,
    costPerRunUsd: total / priced.length,
    trials: priced.length,
    unpricedTrials: unpriced,
    minUsd: Math.min(...amounts),
    maxUsd: Math.max(...amounts),
    models: [...new Set(priced.map((t) => t.model).filter(Boolean))].sort(),
    thin: priced.length < THIN_HISTORY,
  };
}

/**
 * Mean measured cost of one live agent trial OF THIS SKILL.
 *
 * Scoped to the same experiment when that skill has priced trials of that kind — a lift trial runs
 * the skill's own task and a regression trial runs a foreign probe, and there is no reason to
 * assume the two cost the same. When the skill has priced trials but none of this kind, the mean
 * pools its kinds and `scope` says `skill:any-kind`, which is a weaker claim named on the record
 * rather than blended in silently.
 *
 * When the skill has no priced trial at all this returns `basis: 'none'` and a null figure, and
 * that is the END of it — there is no wider population to fall back to, by design. See the header.
 *
 * `limit` bounds the log read, not the answer — the log is append-only and a skill with hundreds of
 * sessions does not need all of them to have an average.
 */
export function costPerRun({ skill = null, kind = null, limit = 200, readSessions = readEvalSessions } = {}) {
  if (!skill) return summarise([], 0, 'none', 'none');

  const mine = readSessions({ skill, limit });
  if (kind) {
    const sameKind = mine.filter((s) => s.kind === kind);
    const { priced, unpriced } = pricedTrials(sameKind);
    if (priced.length > 0) return summarise(priced, unpriced, 'skill', `skill:${kind}`);
  }
  const { priced, unpriced } = pricedTrials(mine);
  if (priced.length > 0) return summarise(priced, unpriced, 'skill', 'skill:any-kind');

  // No priced trial of this skill. Nothing is substituted; the caller renders "not measured yet".
  return summarise([], unpriced, 'none', 'none');
}

/**
 * The same figure projected onto a planned run: `costPerRunUsd × trials`.
 *
 * Returned as `projectedUsd` and never as a cost. It is arithmetic on a measured mean, which makes
 * it an approximation of a total nobody can know until the run has happened, so the surfaces that
 * render it label it projected. With no measured history it is null — never a substituted figure.
 */
export function projectRunCost({ trials, ...opts }) {
  const cost = costPerRun(opts);
  const n = Math.max(0, Number(trials) || 0);
  return {
    ...cost,
    plannedTrials: n,
    projectedUsd: cost.costPerRunUsd == null ? null : cost.costPerRunUsd * n,
  };
}
