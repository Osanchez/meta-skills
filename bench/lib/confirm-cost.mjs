/**
 * confirm-cost.mjs — the one gate every Tier-3 runner goes through before it spends a real agent
 * call. Tier 3 is the one tier in this system that is not free: it costs real tokens/dollars. A
 * script that just ran would never warn about that twice a day; a human invoking it from a terminal,
 * or a web UI invoking it on a human's behalf, needs to see the cost and say yes before anything is
 * spent.
 *
 * The planned cost uses the registry's rates for the (provider, model) of the `agent` job. It is an
 * UPPER BOUND, not a forecast: each trial is capped by the loop's cumulative token budget, and every
 * token is priced at the dearer of the input and output rates. A run whose model has no rates, and
 * whose provider does not report the cost it charged, is UNPRICED: its spend is unknown, and unknown
 * is never treated as $0. Such a run is refused unless the caller confirmed the unknown cost
 * explicitly (an interactive "y", or `confirmUnpriced`); a bare `--yes` is not enough.
 *
 * Work on the program on this Mac (judge calibration) uses the owner's plan, not dollars, so it says that
 * and how many calls it makes; there is no unknown price to accept, and `--yes` alone is enough.
 *
 * `--skip-agent` runs are exempt — they spend nothing, so gating them here would just be noise in
 * front of a free plumbing check.
 */

import { PROVIDERS, canonicalProviderId, describeRunner, ratesFor, resolveJob } from '../../lib/providers/registry.mjs';
import { DEFAULT_BUDGETS } from '../agent/loop.mjs';

export class AbortedError extends Error {}
export class UnpricedError extends Error {}

/**
 * What a run is expected to cost at most, for one (provider, model).
 *   priced:   rates are known -> { basis: 'rates', maxUsd }
 *   reported: no rates, but the provider reports the cost it charged -> { basis: 'reported', maxUsd: null }
 *   plan:     a program on this Mac -> { basis: 'plan', maxUsd: null }; it uses the owner's plan.
 *   unpriced: none of these ->{ basis: 'unpriced', maxUsd: null }; the cost is UNKNOWN, never $0.
 */
export function plannedCost({ provider, model, plannedTrials, config = {} } = {}) {
  const cid = canonicalProviderId(provider);
  if (describeRunner(cid).billing === 'plan') return { basis: 'plan', provider: cid, model: model ?? null, perTrialMaxUsd: null, maxUsd: null };
  const known = typeof cid === 'string' && Object.hasOwn(PROVIDERS, cid) ? PROVIDERS[cid] : null;
  const rates = known && model ? ratesFor(cid, model, config) : null;
  if (rates && Number.isFinite(rates.input) && Number.isFinite(rates.output)) {
    const perMillion = Math.max(rates.input, rates.output);
    const perTrial = (DEFAULT_BUDGETS.maxTokens / 1e6) * perMillion;
    return { basis: 'rates', provider: cid, model, perTrialMaxUsd: perTrial, maxUsd: perTrial * plannedTrials };
  }
  if (known?.costSource === 'reported') return { basis: 'reported', provider: cid, model, perTrialMaxUsd: null, maxUsd: null };
  return { basis: 'unpriced', provider: cid ?? provider ?? null, model: model ?? null, perTrialMaxUsd: null, maxUsd: null };
}

/**
 * @param {object} opts
 * @param {string} opts.label - what is about to run, e.g. "answer-pr-review-comment lift test"
 * @param {number} opts.plannedTrials - real agent invocations this will make (skipAgent aside)
 * @param {string|null} [opts.provider] - the agent job's provider (default: resolved from `config`)
 * @param {string|null} [opts.model] - the model that will be billed (default: resolved from `config`)
 * @param {string|null} [opts.harness] - alias of `provider`, kept for the runners' old call shape
 * @param {object} [opts.config] - app config, for rate overrides and the job defaults
 * @param {boolean} [opts.yes] - caller already confirmed (CLI --yes, or a UI POST after its own
 *   confirmation step) — skip the interactive prompt but still print the warning
 * @param {boolean} [opts.confirmUnpriced] - the caller accepts that the cost is unknown (CLI --confirm-unpriced)
 * @param {boolean} [opts.skipAgent] - a --skip-agent plumbing run; spends nothing, so no gate at all
 * @param {NodeJS.ReadableStream} [opts.input] - overridable for tests
 * @param {NodeJS.WritableStream} [opts.output] - overridable for tests
 * @param {boolean} [opts.isTTY] - overridable for tests; defaults to opts.input's isTTY
 */
export async function confirmCost({
  label, plannedTrials, provider = null, model = null, harness = null, config = {}, yes = false, confirmUnpriced = false,
  skipAgent = false, input = process.stdin, output = process.stdout, isTTY,
} = {}) {
  if (skipAgent) return { skipped: true };

  const job = resolveJob('agent', config);
  const providerId = canonicalProviderId(provider ?? harness ?? job.provider);
  // A model chosen for another provider is not carried over: with no explicit model, the job's own is
  // used only when it belongs to the same provider.
  const modelName = model || process.env.BENCH_MODEL || (providerId === job.provider ? job.model : null) || null;
  const cost = plannedCost({ provider: providerId, model: modelName, plannedTrials, config });

  const against = modelName ? ` against ${modelName}` : '';
  if (cost.basis === 'plan') {
    output.write(`\n${label}\n  ${plannedTrials} call(s) to ${describeRunner(providerId).label}. They use your plan and count toward its limits; no dollars are charged.\n`);
  } else {
    output.write(`\n⚠ Tier-3 run: ${label}  [provider: ${providerId ?? 'unknown'}]\n`);
    output.write(`  ${plannedTrials} real agent invocation(s)${against}. Real tokens and dollars will be spent.\n`);
  }
  if (cost.basis === 'rates') {
    output.write(`  Planned cost: at most $${cost.maxUsd.toFixed(2)} (budget ceiling of ${(DEFAULT_BUDGETS.maxTokens / 1e6).toFixed(1)}M tokens per trial at the dearer registry rate; real spend is usually far lower).\n`);
  } else if (cost.basis === 'reported') {
    output.write('  Planned cost: no upfront figure; the provider reports the cost it charged and each trial is recorded with it.\n');
  } else if (cost.basis === 'unpriced') {
    output.write(`  Planned cost: UNKNOWN. No rates are set for ${providerId ?? 'this provider'}${modelName ? ` / ${modelName}` : ''} and the provider does not report a cost, so spend cannot be priced and is not assumed to be $0.\n`);
  }

  if (cost.basis === 'unpriced' && !confirmUnpriced) {
    // An unknown cost needs its own yes. A bare --yes was given for a cost the caller could see.
    const tty = isTTY ?? input.isTTY;
    if (!tty) {
      throw new UnpricedError('refusing to run: the cost is unpriced (no rates for this model and the provider reports none). '
        + 'Add rates in Settings, choose a priced model, or pass --confirm-unpriced to accept an unknown cost.');
    }
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input, output });
    let answer;
    try {
      answer = await rl.question('  The cost is unknown. Continue anyway? [y/N] ');
    } finally {
      rl.close();
    }
    if (!/^y(es)?$/i.test(answer.trim())) throw new AbortedError('aborted — no cost incurred');
    return { confirmed: true, viaFlag: false, unpriced: true, cost };
  }

  if (yes) {
    output.write(cost.basis === 'unpriced' ? '  --confirm-unpriced given, proceeding with an unknown cost.\n\n' : '  --yes given, proceeding.\n\n');
    return { confirmed: true, viaFlag: true, unpriced: cost.basis === 'unpriced', cost };
  }

  const tty = isTTY ?? input.isTTY;
  if (!tty) {
    if (cost.basis === 'plan') throw new Error('refusing to use your plan unattended — pass --yes to confirm the calls above');
    throw new Error('refusing to spend tokens unattended — pass --yes to confirm the cost above, '
      + 'or --skip-agent for a free plumbing run');
  }

  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input, output });
  let answer;
  try {
    answer = await rl.question('  Continue? [y/N] ');
  } finally {
    rl.close();
  }
  if (!/^y(es)?$/i.test(answer.trim())) {
    throw new AbortedError('aborted — no cost incurred');
  }
  return { confirmed: true, viaFlag: false, unpriced: false, cost };
}
