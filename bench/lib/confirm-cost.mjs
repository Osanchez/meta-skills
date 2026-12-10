/**
 * confirm-cost.mjs — the one gate every Tier-3 runner goes through before it spends a real agent
 * call. Tier 3 is the one tier in this system that is not free (see
 * .ai-shared/steering/scoped/metaskills.md): it costs real tokens/dollars. (It no longer empties
 * ~/.claude/skills — isolation moved to a per-run directory, as the warning text below already
 * says.) A script that just ran would never warn about that twice a
 * day; a human invoking it from a terminal, or a web UI invoking it on a human's behalf, needs to
 * see the cost and say yes before anything is spent.
 *
 * `--skip-agent` runs are exempt — they spend nothing and touch no skills, so gating them here
 * would just be noise in front of a free plumbing check.
 */

export class AbortedError extends Error {}

/**
 * @param {object} opts
 * @param {string} opts.label - what is about to run, e.g. "answer-pr-review-comment lift test"
 * @param {number} opts.plannedTrials - real agent invocations this will make (skipAgent aside)
 * @param {string|null} [opts.model] - the model that will be billed, if known
 * @param {boolean} [opts.yes] - caller already confirmed (CLI --yes, or a UI POST after its own
 *   confirmation step) — skip the interactive prompt but still print the warning
 * @param {boolean} [opts.skipAgent] - a --skip-agent plumbing run; spends nothing, so no gate at all
 * @param {NodeJS.ReadableStream} [opts.input] - overridable for tests
 * @param {NodeJS.WritableStream} [opts.output] - overridable for tests
 * @param {boolean} [opts.isTTY] - overridable for tests; defaults to opts.input's isTTY
 */
export async function confirmCost({
  label, plannedTrials, model = null, harness = null, yes = false, skipAgent = false,
  input = process.stdin, output = process.stdout, isTTY,
} = {}) {
  if (skipAgent) return { skipped: true };

  // The model is only knowable when one was chosen; naming a Claude default on a kiro-cli run would
  // misreport what is about to be billed. Same for the unit — kiro bills credits, not dollars.
  const modelName = model || process.env.BENCH_MODEL || null;
  const against = modelName ? ` against ${modelName}` : '';
  const spend = harness === 'kiro-cli' ? 'Real credits will be spent' : 'Real tokens and dollars will be spent';
  output.write(`\n⚠ Tier-3 run: ${label}${harness ? `  [harness: ${harness}]` : ''}\n`);
  // No longer claims ~/.claude/skills is emptied: isolation moved to a per-run directory, so the
  // developer's own skills are untouched. Saying otherwise would be a stale warning that trains the
  // reader to ignore this prompt.
  output.write(`  ${plannedTrials} real agent invocation(s)${against}. ${spend}.\n`);

  if (yes) {
    output.write('  --yes given, proceeding.\n\n');
    return { confirmed: true, viaFlag: true };
  }

  const tty = isTTY ?? input.isTTY;
  if (!tty) {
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
  return { confirmed: true, viaFlag: false };
}
