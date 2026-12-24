/**
 * usage.mjs — summarize what THIS app has spent across every harness, from state/llm-usage.jsonl.
 *
 * Cost regimes, kept apart because conflating them misreports spend:
 *   claude-code  reports a REAL measured `costUsdReported` per call. A row without one falls back
 *                to tokens x a configured rate — an ESTIMATE, labelled as one.
 *   kiro-cli     bills CREDITS with no published $ conversion. Never rendered as dollars, and
 *                never as 0 — a credit spend is real spend in a different unit.
 *   claude-cli,  run on the owner's subscription PLAN. No dollar is charged, so none is counted: the
 *   codex-cli    calls are counted apart, beside what they would have cost at API list prices.
 * The card labels which regime produced a number.
 *
 * The meter is built from the log each provider appends on every completion, so it is what the
 * meta-skills pipeline spent, NOT account-wide spend across every tool you use.
 */

import { readNdjson } from './store.mjs';
import { LLM_USAGE_LOG_PATH, SKILL_EVAL_LOG_PATH } from './paths.mjs';
import { getConfig } from './config.mjs';
import { PROVIDERS, canonicalProviderId, describeRunner } from './providers/registry.mjs';

/** Runners billed to a subscription plan, never per call. Not registry providers, so named here. */
const PLAN_PROVIDERS = ['claude-cli', 'codex-cli'];

/** Usage payloads vary by provider; accept both token-name shapes and fall back to total_tokens
 *  when the split isn't given. */
function tokensOf(entry) {
  const u = entry.usage || {};
  const input = u.prompt_tokens ?? u.input_tokens ?? 0;
  const output = u.completion_tokens ?? u.output_tokens ?? 0;
  const total = u.total_tokens ?? (input + output);
  return { input, output, total };
}

function monthKey(iso) {
  return typeof iso === 'string' ? iso.slice(0, 7) : '';
}

/**
 * Estimated USD for one call that reported no cost of its own, derived from tokens x a rate in
 * `authoring.rates` ({ "<model>": { inputPer1M, outputPer1M } }). With no rate for a model, cost is
 * null rather than 0: an unpriced call is unknown, not free, and showing 0 would understate spend.
 */
function costOf({ input, output }, model, rates) {
  const split = costSplitOf({ input, output }, model, rates);
  return split ? split.total : null;
}

/**
 * How one row's dollar cost is known. `reported` (the provider's own figure, e.g. OpenRouter's
 * usage.cost) and `computed` (tokens x registry rates at call time) are the registry providers'
 * dollars; `measured` is the same idea for a LEGACY claude-code row. `estimated` is tokens x a
 * configured rate for a row that carried no cost; `credits` is a different unit entirely and
 * `unknown` is the honest answer when nothing priced it. `plan` is a call on a subscription: no
 * dollars, plus `listUsd`, the API list price the program reported (null when it gave none).
 */
export function costBasisOf(entry, rates) {
  // Before every other rule: `authoring.rates` lists the same models, so a plan row that fell
  // through would be priced as an estimate and shown as money spent.
  if (entry.costBasis === 'plan' || PLAN_PROVIDERS.includes(providerOf(entry))) {
    return { basis: 'plan', usd: null, listUsd: Number.isFinite(entry.listPriceUsd) ? entry.listPriceUsd : null };
  }
  if (typeof entry.costUsdReported === 'number') {
    const cid = canonicalProviderId(entry.provider);
    const registry = typeof cid === 'string' && Object.hasOwn(PROVIDERS, cid);
    return { basis: registry || entry.costBasis === 'reported' ? 'reported' : 'measured', usd: entry.costUsdReported };
  }
  // Written by the registry providers: tokens priced at call time from the rates table.
  if (typeof entry.costUsdComputed === 'number') {
    return { basis: 'computed', usd: entry.costUsdComputed };
  }
  if (typeof entry.creditsUsed === 'number') {
    return { basis: 'credits', usd: null, credits: entry.creditsUsed };
  }
  const { input, output } = tokensOf(entry);
  const est = costOf({ input, output }, entry.model, rates);
  return est === null ? { basis: 'unknown', usd: null } : { basis: 'estimated', usd: est };
}

/** Which provider produced a row (the legacy id `api` reads as `anthropic`). A row that does not
 *  say is `unknown`, never a guess. */
export function providerOf(entry) {
  return canonicalProviderId(entry.provider) || 'unknown';
}

/** Count one plan call on an aggregate. A call with no list price is counted as such, so a partial
 *  list total is never mistaken for the whole. */
function addPlanCall(agg, cb) {
  agg.planCalls += 1;
  if (cb.listUsd === null) agg.planUnlistedCalls += 1;
  else agg.planListUsd += cb.listUsd;
}

/** The list-price total of an aggregate's plan calls, or null when none of them had one. */
function planListOf(agg) {
  return agg.planCalls > agg.planUnlistedCalls ? Number(agg.planListUsd.toFixed(4)) : null;
}

/**
 * Per-call cost split into its input and output halves. Worth separating because output is
 * typically 5x input (Anthropic: $3 vs $15 per 1M), so a skill that drafts long SKILL.md files
 * costs far more than its token count alone suggests — the split is what makes that visible.
 */
function costSplitOf({ input, output }, model, rates) {
  const rate = rates?.[model];
  if (!rate) return null;
  const inPer = Number(rate.inputPer1M) || 0;
  const outPer = Number(rate.outputPer1M) || 0;
  const inputCost = (input * inPer) / 1_000_000;
  const outputCost = (output * outPer) / 1_000_000;
  return { inputCost, outputCost, total: inputCost + outputCost, inputPer1M: inPer, outputPer1M: outPer };
}

/**
 * The selectable reporting periods.
 *
 * Calendar-aligned, not rolling: "this month" means the 1st onward, which is what a reader
 * comparing against a bill expects. `day` is midnight UTC today, `week` is the last 7 days because
 * there is no unambiguous calendar week across locales — and that difference is labelled rather
 * than hidden, since a rolling window presented as a calendar one is a quiet lie about what the
 * number covers.
 */
export const PERIODS = {
  day: { label: 'Today', calendar: true },
  week: { label: 'Last 7 days', calendar: false },
  month: { label: 'This month', calendar: true },
  year: { label: 'This year', calendar: true },
  all: { label: 'All time', calendar: true },
};

/** The inclusive ISO lower bound for a period. `all` has none. */
export function periodStart(period, nowIso) {
  const d = new Date(Date.parse(nowIso));
  switch (period) {
    case 'day': return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
    case 'week': return new Date(Date.parse(nowIso) - 7 * 24 * 3600_000).toISOString();
    case 'year': return new Date(Date.UTC(d.getUTCFullYear(), 0, 1)).toISOString();
    case 'all': return null;
    case 'month':
    default: return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  }
}

/**
 * @param {object} opts
 * @param {string} [opts.now] ISO timestamp treated as "now" (tests pass a fixed one).
 * @param {string} [opts.period] day | week | month | year | all. Default month.
 * @param {number} [opts.windowDays] rolling window for the byDay series.
 */
/**
 * One dollar budget row per registry provider (anthropic and gemini price tokens at call time,
 * openrouter reports its own cost), plus the LEGACY rows: claude-code in dollars it measured and
 * Kiro in credits (never converted to dollars, never summed into them). A budget of 0 means none.
 */
export const BUDGETS = [
  ...Object.values(PROVIDERS).map((p) => ({
    harness: p.id, unit: 'usd', key: `budgets.${p.id}.monthlyUsd`,
    basis: p.costSource === 'reported' ? 'reported' : 'computed', legacy: false,
  })),
  { harness: 'claude-code', unit: 'usd', key: 'budgets.claude-code.monthlyUsd', basis: 'measured', legacy: true },
  { harness: 'kiro-cli', unit: 'credits', key: 'budgets.kiro-cli.monthlyCredits', basis: 'credits', legacy: true },
];

/** The ids a usage row's provider can be filtered by: every registry provider, then the legacy ones. */
export function usageProviderIds() {
  return BUDGETS.map((b) => b.harness);
}

/**
 * Spend against each harness's budget for the CURRENT CALENDAR MONTH — always, whatever period or
 * harness the usage card is filtered to, because a budget is monthly.
 */
export function monthlyBudgets(entries, config, nowIso) {
  const thisMonth = monthKey(nowIso);
  const rates = config.authoring?.rates || {};
  const spent = new Map(BUDGETS.map((b) => [b.harness, { amount: 0, calls: 0, unknownCalls: 0 }]));
  for (const entry of entries) {
    if (monthKey(entry.ts) !== thisMonth) continue;
    const row = spent.get(providerOf(entry));
    if (!row) continue;
    const cb = costBasisOf(entry, rates);
    if (cb.basis === 'plan') continue; // no dollars and no credits: not this budget's call
    row.calls += 1;
    if (cb.basis === 'credits') row.amount += cb.credits;
    else if (cb.basis === 'measured' || cb.basis === 'estimated' || cb.basis === 'computed' || cb.basis === 'reported') row.amount += cb.usd;
    else row.unknownCalls += 1;
  }
  return BUDGETS.map((b) => {
    // `api` was the id of the Anthropic provider before the rename; its stored budget still counts.
    const limit = Number(getPath(config, b.key)) || (b.harness === 'anthropic' ? Number(config.budgets?.api?.monthlyUsd) || 0 : 0);
    const { amount, calls, unknownCalls } = spent.get(b.harness);
    const spentRounded = Number(amount.toFixed(b.unit === 'usd' ? 4 : 2));
    return {
      harness: b.harness, label: describeRunner(b.harness).label, legacy: b.legacy,
      unit: b.unit, basis: b.basis, key: b.key, month: thisMonth,
      limit, spent: spentRounded, calls, unknownCalls,
      percent: limit > 0 ? Math.round((amount / limit) * 100) : null,
      over: limit > 0 ? amount > limit : null,
    };
  });
}

function getPath(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function summarizeUsage(opts = {}) {
  const config = opts.config ?? getConfig();
  const nowIso = opts.now ?? new Date().toISOString();
  const windowDays = opts.windowDays ?? 30;
  const thisMonth = monthKey(nowIso);
  const period = opts.period && opts.period in PERIODS ? opts.period : 'month';
  const since = periodStart(period, nowIso);
  // EVERY aggregate below is scoped to this one predicate. The module previously mixed a
  // calendar-month headline with a rolling-30-day byModel breakdown, which is how a reader ends up
  // dividing one scope by another — the same trap the Evals stat cards had.
  const inPeriod = (ts) => since === null || ts >= since;

  const entries = readNdjson(opts.path ?? LLM_USAGE_LOG_PATH).filter((e) => typeof e.ts === 'string');

  const rates = config.authoring.rates || {};
  const month = {
    calls: 0, input: 0, output: 0, total: 0, cost: 0, pricedCalls: 0, unpricedCalls: 0,
    measuredCost: 0, measuredCalls: 0, computedCost: 0, computedCalls: 0, estimatedCost: 0, estimatedCalls: 0,
    credits: 0, creditCalls: 0, unknownCalls: 0, planCalls: 0, planListUsd: 0, planUnlistedCalls: 0,
  };
  const byProvider = new Map();
  // Filter by harness. `all` (default) keeps every row; the counts below always describe the
  // rows actually included, so the card can never show a total that its own list contradicts.
  const providerFilter = opts.provider && opts.provider !== 'all' ? canonicalProviderId(opts.provider) : null;
  const byModel = new Map();
  const byDay = new Map();
  const truncated = [];

  for (const entry of entries) {
    const provider = providerOf(entry);
    if (providerFilter && provider !== providerFilter) continue;
    const { input, output, total } = tokensOf(entry);

    if (inPeriod(entry.ts)) {
      month.calls += 1;
      month.input += input;
      month.output += output;
      month.total += total;
      const cb = costBasisOf(entry, rates);
      if (cb.basis === 'measured') {
        month.measuredCost += cb.usd; month.measuredCalls += 1;
        month.cost += cb.usd; month.pricedCalls += 1;
      } else if (cb.basis === 'computed' || cb.basis === 'reported') {
        // Registry rows: dollars priced from token counts at call time (computed) or reported by the
        // provider (reported), kept apart from legacy CLI-measured dollars.
        month.computedCost += cb.usd; month.computedCalls += 1;
        month.cost += cb.usd; month.pricedCalls += 1;
      } else if (cb.basis === 'estimated') {
        month.estimatedCost += cb.usd; month.estimatedCalls += 1;
        month.cost += cb.usd; month.pricedCalls += 1;
      } else if (cb.basis === 'credits') {
        month.credits += cb.credits; month.creditCalls += 1;
        month.unpricedCalls += 1;
      } else if (cb.basis === 'plan') {
        // Neither priced nor unpriced: its dollar cost is known to be none.
        addPlanCall(month, cb);
      } else {
        month.unknownCalls += 1; month.unpricedCalls += 1;
      }

      const pv = byProvider.get(provider) || {
        provider, calls: 0, total: 0, usd: 0, pricedCalls: 0, credits: 0,
        creditCalls: 0, unknownCalls: 0, measuredCalls: 0, estimatedCalls: 0,
        planCalls: 0, planListUsd: 0, planUnlistedCalls: 0,
      };
      pv.calls += 1; pv.total += total;
      if (cb.basis === 'measured') { pv.usd += cb.usd; pv.pricedCalls += 1; pv.measuredCalls += 1; }
      else if (cb.basis === 'computed' || cb.basis === 'reported') { pv.usd += cb.usd; pv.pricedCalls += 1; }
      else if (cb.basis === 'estimated') { pv.usd += cb.usd; pv.pricedCalls += 1; pv.estimatedCalls += 1; }
      else if (cb.basis === 'credits') { pv.credits += cb.credits; pv.creditCalls += 1; }
      else if (cb.basis === 'plan') addPlanCall(pv, cb);
      else pv.unknownCalls += 1;
      byProvider.set(provider, pv);
      // A draft cut off at max_completion_tokens fails the gate later for no visible reason.
      // This is NOT a UI banner any more: a monthly count of truncations is not something a reader
      // can act on or clear, and a warning nobody can act on trains them to ignore the panel. The
      // actionable version is the truncation warning in the app log, emitted at the call with the cap
      // that caused it. Kept in the summary because it is real data about the month's spend.
      if (entry.finishReason && entry.finishReason !== 'stop') {
        truncated.push({ ts: entry.ts, model: entry.model, finishReason: entry.finishReason, requestId: entry.requestId ?? null });
      }
    }

    // byModel and byDay now follow the SELECTED PERIOD, not a separate rolling window. They used to
    // use `cutoff` (30 days) while the headline used the calendar month, so the two disagreed by
    // construction and a "cost by model" list could total more than the month above it.
    if (inPeriod(entry.ts)) {
      const day = entry.ts.slice(0, 10);
      const d = byDay.get(day) || { date: day, calls: 0, total: 0 };
      d.calls += 1; d.total += total;
      byDay.set(day, d);

      // Null model = the harness reported none. Named as such, never "unknown" (which reads like a
      // model that failed to resolve). The legacy literal "default" is mapped here too: it was the
      // config sentinel for "let the CLI choose", written before the resolved model was captured,
      // and it was never a model name.
      const name = !entry.model || entry.model === 'default' ? 'model not recorded' : entry.model;
      // Keyed by PROVIDER + MODEL. Keyed by model alone, claude-code's "default" rows and
      // kiro-cli's merged into one row and the last basis written won — a measured $2.79 displayed
      // as "credits". Two harnesses can legitimately use the same model name.
      const key = `${provider}:${name}`;
      const m = byModel.get(key) || {
        model: name, calls: 0, total: 0, input: 0, output: 0, resolvedModel: null,
        inputCost: 0, outputCost: 0, cost: 0, pricedCalls: 0, unpricedCalls: 0,
        inputPer1M: null, outputPer1M: null,
        provider, basis: null, credits: 0, creditCalls: 0,
        planCalls: 0, planListUsd: 0, planUnlistedCalls: 0,
      };
      m.calls += 1; m.total += total; m.input += input; m.output += output;
      // Measured cost wins outright: it is what the CLI charged, not what a table predicts.
      const mb = costBasisOf(entry, rates);
      if (mb.basis === 'measured') {
        m.cost += mb.usd; m.pricedCalls += 1; m.basis = 'measured';
        m.inputCost = null; m.outputCost = null;   // the CLI reports a total, not a split
      } else if (mb.basis === 'computed' || mb.basis === 'reported') {
        m.cost += mb.usd; m.pricedCalls += 1; m.basis = mb.basis;
        m.inputCost = null; m.outputCost = null;
      } else if (mb.basis === 'credits') {
        m.credits += mb.credits; m.creditCalls += 1; m.basis = 'credits'; m.unpricedCalls += 1;
      } else if (mb.basis === 'plan') {
        addPlanCall(m, mb); m.basis = 'plan';
      } else {
      const split = costSplitOf({ input, output }, entry.model, rates);
      if (split) {
        m.basis = 'estimated';
        m.inputCost += split.inputCost;
        m.outputCost += split.outputCost;
        m.cost += split.total;
        m.pricedCalls += 1;
        m.inputPer1M = split.inputPer1M;
        m.outputPer1M = split.outputPer1M;
      } else {
        // Unpriced stays null, never 0 — an unpriced model is unknown spend, not free spend, and
        // showing 0 would understate the total while looking authoritative.
        m.unpricedCalls += 1;
      }
      }
      // The resolved upstream id (a Bedrock inference-profile ARN) tells you what actually served
      // the alias; keep the most recent one seen.
      if (entry.resolvedModel) m.resolvedModel = entry.resolvedModel;
      byModel.set(key, m);
    }
  }

  // The budget is the meter's denominator and is user-set. 0 = no budget, in which case the UI
  // shows totals with no bar rather than an invented percentage.
  const budget = Number(config.authoring.monthlyTokenBudget) || 0;

  return {
    // Per-harness monthly budgets, each in its own unit. Ignores the period and harness filters.
    budgets: monthlyBudgets(entries, config, nowIso),
    // The combined cap and this month's true combined spend (providers, legacy Claude Code and
    // Tier-3 trials), with the count of trials that could not be priced. Not the same as the sum of
    // the per-provider rows above, which leave Tier-3 trials out.
    budgetTotalMonthlyUsd: Number(config.budgets?.totalMonthlyUsd) || 0,
    monthToDate: monthToDateSpend(config, nowIso),
    // `month` stays the calendar-month KEY (e.g. "2026-08") for the header; `period` is what the
    // numbers below actually cover, and they are different things whenever period !== 'month'.
    month: thisMonth,
    period,
    periodLabel: PERIODS[period].label,
    periodCalendarAligned: PERIODS[period].calendar,
    since,
    windowDays,
    calls: month.calls,
    inputTokens: month.input,
    outputTokens: month.output,
    totalTokens: month.total,
    budget,
    percentOfBudget: budget > 0 ? Math.min(100, Math.round((month.total / budget) * 100)) : null,
    overBudget: budget > 0 ? month.total > budget : null,
    // null when nothing this month had a configured rate — an honest "unknown", not 0.
    estimatedCostUsd: month.pricedCalls > 0 ? Number(month.cost.toFixed(4)) : null,
    // Split so the card never presents a measured number as an estimate or vice versa.
    measuredCostUsd: month.measuredCalls > 0 ? Number(month.measuredCost.toFixed(4)) : null,
    measuredCalls: month.measuredCalls,
    computedCostUsd: month.computedCalls > 0 ? Number(month.computedCost.toFixed(4)) : null,
    computedCalls: month.computedCalls,
    estimatedOnlyCostUsd: month.estimatedCalls > 0 ? Number(month.estimatedCost.toFixed(4)) : null,
    estimatedCalls: month.estimatedCalls,
    creditsUsed: month.creditCalls > 0 ? Number(month.credits.toFixed(4)) : null,
    creditCalls: month.creditCalls,
    unknownCostCalls: month.unknownCalls,
    // Calls on a subscription plan: in no dollar figure here. planListUsd is what they would have
    // cost at API prices, not billed; planUnlistedCalls is how many of them it leaves out.
    planCalls: month.planCalls,
    planListUsd: planListOf(month),
    planUnlistedCalls: month.planUnlistedCalls,
    provider: opts.provider || 'all',
    providerOptions: [...usageProviderIds(), ...PLAN_PROVIDERS].map((id) => ({ id, label: describeRunner(id).label, legacy: describeRunner(id).legacy })),
    byProvider: [...byProvider.values()]
      .map((p) => ({
        ...p,
        label: describeRunner(p.provider).label, legacy: describeRunner(p.provider).legacy,
        usd: p.pricedCalls ? Number(p.usd.toFixed(4)) : null,
        credits: p.creditCalls ? Number(p.credits.toFixed(4)) : null,
        planListUsd: planListOf(p),
      }))
      .sort((a, b) => b.calls - a.calls),
    pricedCalls: month.pricedCalls,
    unpricedCalls: month.unpricedCalls,
    truncatedCalls: truncated,
    // Sorted by COST, not tokens: the point of the breakdown is finding what the money went on,
    // and a cheap model can out-token an expensive one while costing a fraction as much.
    // Unpriced models fall to the bottom on cost 0 but are labelled, not presented as free.
    byModel: [...byModel.values()]
      .map((m) => ({
        ...m,
        providerLabel: describeRunner(m.provider, m.model).label,
        inputCost: m.inputCost == null || !m.pricedCalls ? null : Number(m.inputCost.toFixed(4)),
        outputCost: m.outputCost == null || !m.pricedCalls ? null : Number(m.outputCost.toFixed(4)),
        cost: m.pricedCalls ? Number(m.cost.toFixed(4)) : null,
        credits: m.creditCalls ? Number(m.credits.toFixed(4)) : null,
        planListUsd: planListOf(m),
      }))
      .sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.total - a.total),
    // Same scope as estimatedCostUsd now (both follow the selected period). Kept as a distinct key
    // because callers still read it, and because a single scope is the fix — not a second number.
    windowCostUsd: (() => {
      const priced = [...byModel.values()].filter((m) => m.pricedCalls > 0);
      return priced.length ? Number(priced.reduce((sum, m) => sum + m.cost, 0).toFixed(4)) : null;
    })(),
    windowUnpricedCalls: [...byModel.values()].reduce((n, m) => n + m.unpricedCalls, 0),
    byDay: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
    // Stated in the payload so the UI cannot quietly present this as account-wide spend.
    scope: 'this meta-skills hub only, not account-wide spend',
  };
}

/** Thrown when a spend would reach the combined monthly cap. */
export class BudgetExceededError extends Error {
  constructor(message, { spentUsd, plannedUsd, capUsd } = {}) {
    super(message);
    this.name = 'BudgetExceededError';
    this.code = 'budget-exceeded';
    this.spentUsd = spentUsd;
    this.plannedUsd = plannedUsd;
    this.capUsd = capUsd;
  }
}

/**
 * This calendar month's dollar spend, with what could not be priced. Sums llm-usage.jsonl rows from
 * every registry provider (basis computed or reported) and legacy claude-code (measured), plus
 * Tier-3 trial cost from the skill-eval log. Kiro credits are a different unit and are left out
 * (`credits` reports them separately), and so are calls on a subscription plan, which charge no
 * dollars and never move the cap. A Tier-3 trial whose cost is null or missing is UNPRICED, not
 * free: it adds nothing to the dollars and is counted in `unpricedTrials` so no surface reads it as $0.
 */
export function monthToDateSpend(config, nowIso = new Date().toISOString(), paths = {}) {
  const thisMonth = monthKey(nowIso);
  let usd = 0;
  let credits = 0;
  let unpricedTrials = 0;
  let pricedTrials = 0;
  for (const e of readNdjson(paths.usagePath ?? LLM_USAGE_LOG_PATH) || []) {
    if (!e || monthKey(e.ts) !== thisMonth) continue;
    const p = providerOf(e);
    const cb = costBasisOf(e, {});
    if (cb.basis === 'credits') { credits += cb.credits; continue; }
    const registry = Object.hasOwn(PROVIDERS, p);
    if ((registry && (cb.basis === 'computed' || cb.basis === 'reported'))
      || (p === 'claude-code' && cb.basis === 'measured')) usd += cb.usd;
  }
  for (const r of readNdjson(paths.evalLogPath ?? SKILL_EVAL_LOG_PATH) || []) {
    if (!r || r.event !== 'trial' || monthKey(r.ts) !== thisMonth) continue;
    const c = r.usage?.costUsd;
    if (typeof c === 'number' && Number.isFinite(c)) { usd += c; pricedTrials += 1; } else unpricedTrials += 1;
  }
  return { usd, credits, pricedTrials, unpricedTrials };
}

/** The dollar figure of `monthToDateSpend`, for the cap check. */
export function monthToDateSpendUsd(config, nowIso = new Date().toISOString(), paths = {}) {
  return monthToDateSpend(config, nowIso, paths).usd;
}

/** Refuse when spent + planned reaches `budgets.totalMonthlyUsd`. 0, missing or invalid = no cap. */
export function assertWithinBudget(config, { plannedUsd = 0, now, paths } = {}) {
  const cap = Number(config?.budgets?.totalMonthlyUsd);
  if (!Number.isFinite(cap) || cap <= 0) return;
  const planned = Number(plannedUsd) > 0 ? Number(plannedUsd) : 0;
  const spent = monthToDateSpendUsd(config, now ?? new Date().toISOString(), paths);
  if (spent + planned >= cap) {
    throw new BudgetExceededError(
      `Monthly spend cap reached: $${spent.toFixed(2)} spent this month + $${planned.toFixed(2)} planned `
      + `would reach the $${cap.toFixed(2)} cap (budgets.totalMonthlyUsd). Raise the cap in Settings or wait for next month.`,
      { spentUsd: spent, plannedUsd: planned, capUsd: cap },
    );
  }
}
