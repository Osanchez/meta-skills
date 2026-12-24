/**
 * usageView.js — what the Settings "Provider usage" and "Monthly budgets" cards LIST.
 *
 * The server still counts legacy spend (the old Claude Code and Kiro CLI runs) and runs with no
 * recorded provider ("unknown") in its totals and in the combined cap. The cards just stop
 * listing them as rows: only registry providers are shown. Pure, so a test can pin it.
 */

/** Ids a row may be listed under: the usage payload's own non-legacy provider options. */
export function listedProviderIds(usage) {
  return new Set((usage?.providerOptions ?? [])
    .filter((o) => o && !o.legacy && o.id !== 'unknown' && o.id !== 'unknown-harness')
    .map((o) => o.id));
}

/** The usage payload with legacy and unknown rows removed from every list the cards render. */
export function withoutLegacyRows(usage) {
  if (!usage) return usage;
  const ids = listedProviderIds(usage);
  const keep = (provider) => ids.has(provider);
  return {
    ...usage,
    providerOptions: (usage.providerOptions ?? []).filter((o) => keep(o.id)),
    byProvider: (usage.byProvider ?? []).filter((p) => keep(p.provider) && !p.legacy),
    byModel: (usage.byModel ?? []).filter((m) => keep(m.provider)),
    budgets: (usage.budgets ?? []).filter((b) => !b.legacy && keep(b.harness)),
  };
}

/** What each program's plan is called. */
const PLAN_NAME = { 'claude-cli': 'Claude', 'codex-cli': 'ChatGPT' };

/** True when every call in a total, provider row or model row ran on a plan, so $0 was spent. */
export const planOnly = (row) => row?.planCalls > 0 && row.planCalls === row.calls;

/** "about $1.84", or "less than $0.01" when rounding would read as free. */
export const listPriceText = (usd) => (usd > 0 && usd < 0.01 ? 'less than $0.01' : `about $${Number(usd).toFixed(2)}`);

/** The sentence about calls made on a plan in this period, or null when there were none. */
export function planSentence(usage) {
  const n = usage?.planCalls;
  if (!n) return null;
  const names = [...new Set((usage.byProvider ?? []).filter((p) => p.planCalls > 0).map((p) => PLAN_NAME[p.provider]).filter(Boolean))];
  const plan = names.length ? `${names.sort().join(' and ')} plan${names.length > 1 ? 's' : ''}` : 'plan';
  const calls = `${n} call${n === 1 ? '' : 's'} on your ${plan}.`;
  const unlisted = usage.planUnlistedCalls ?? 0;
  if (usage.planListUsd == null) return `${calls} Not billed. ${n === 1 ? 'It' : 'They'} had no list price, so the API cost is not known.`;
  const price = `At API prices ${listPriceText(usage.planListUsd)}; not billed.`;
  return `${calls} ${price}${unlisted ? ` ${unlisted} of them had no list price and ${unlisted === 1 ? 'is' : 'are'} not in that figure.` : ''}`;
}

/**
 * The dollars spent in this period: { usd, note }. `estimatedCostUsd` is the server's total of every
 * priced call, whether the provider reported it or a rate priced it. `usd` is null when nothing priced it.
 */
export function spendView(usage) {
  const usd = usage.estimatedCostUsd ?? null;
  if (usd === null) {
    if (planOnly(usage)) return { usd: 0, note: 'every call ran on your plan' };
    return { usd, note: usage.calls ? 'no call had a known dollar cost' : 'none this period' };
  }
  const n = usage.pricedCalls ?? 0;
  const estimated = usage.estimatedCalls ? `, ${usage.estimatedCalls} of them estimated` : '';
  return { usd, note: `${n} priced call${n === 1 ? '' : 's'}${estimated}` };
}
