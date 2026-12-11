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
