/**
 * skill-lifecycle.mjs — classify a skill as exempt / no-evidence / active / stale.
 *
 * Pure: it reads nothing and changes nothing. It PROPOSES; a person decides (see
 * library-proposals.mjs). Usage comes from real fires only, so a skill used on a machine without the
 * capture hooks can look stale — the caveat travels with every stale result.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_POLICY = Object.freeze({ staleDays: 30, snoozeDays: 90, archiveDir: '.ai-shared/archive/skills' });

export const STALE_CAVEAT = 'seen in recorded sessions only. Machines without the capture hooks do not show up';

/** Read `lifecycle.*` defensively: a missing/garbled key falls back to the default. */
export function lifecyclePolicy(config = null) {
  const c = config?.lifecycle ?? {};
  const days = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);
  return {
    staleDays: days(c.staleDays, DEFAULT_POLICY.staleDays),
    snoozeDays: days(c.snoozeDays, DEFAULT_POLICY.snoozeDays),
    archiveDir: typeof c.archiveDir === 'string' && c.archiveDir.trim() ? c.archiveDir : DEFAULT_POLICY.archiveDir,
  };
}

function ms(v) {
  if (v == null) return null;
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

const iso = (t) => new Date(t).toISOString();

/**
 * Names of other skills whose body names `skillName` as a whole token (hyphenated slug).
 * `bodies`: { [skillName]: markdown }. Pure helper for building `referencedBy`.
 */
export function findReferencedBy(skillName, bodies = {}) {
  const re = new RegExp(`(?<![A-Za-z0-9_-])${skillName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`);
  return Object.keys(bodies).filter((other) => other !== skillName && re.test(String(bodies[other] ?? '')));
}

/**
 * @param record  { status, trigger_count, last_triggered_at }
 * @param opts    { now, addedAt, lastRevisedAt, referencedBy, policy }
 * @returns { state: 'exempt'|'no-evidence'|'active'|'stale', since, reason, caveat? }
 *   stale when the last real fire is MORE than staleDays ago (exactly staleDays is still active), or
 *   when a skill with zero fires is at least staleDays old (exactly staleDays counts as old enough).
 */
export function lifecycle(record = {}, { now = new Date(), addedAt = null, lastRevisedAt = null, referencedBy = [], policy = null } = {}) {
  const { staleDays } = { ...DEFAULT_POLICY, ...(policy ?? {}) };
  const nowMs = ms(now) ?? Date.now();
  const window = staleDays * DAY_MS;

  if (record?.status === 'pinned') return { state: 'exempt', since: null, reason: 'pinned' };
  if (Array.isArray(referencedBy) && referencedBy.length > 0) {
    return { state: 'exempt', since: null, reason: `referenced by ${referencedBy.join(', ')}` };
  }

  const fires = Number(record?.trigger_count) || 0;
  const lastFire = ms(record?.last_triggered_at);

  if (fires > 0 && lastFire != null) {
    if (nowMs - lastFire <= window) {
      return { state: 'active', since: iso(lastFire), reason: `fired within ${staleDays} days` };
    }
    return {
      state: 'stale',
      since: iso(lastFire + window),
      reason: `no real fire for more than ${staleDays} days (last ${iso(lastFire)})`,
      caveat: STALE_CAVEAT,
    };
  }

  // Zero recorded fires: only the skill's age can say anything, and only once it is old enough.
  const starts = [ms(addedAt), ms(lastRevisedAt)].filter((t) => t != null);
  if (starts.length === 0) return { state: 'no-evidence', since: null, reason: 'age unknown' };
  const ageStart = Math.max(...starts);
  if (nowMs - ageStart < window) {
    return { state: 'no-evidence', since: iso(ageStart), reason: `no fires yet; younger than ${staleDays} days` };
  }
  return {
    state: 'stale',
    since: iso(ageStart + window),
    reason: `never fired in ${staleDays}+ days since it was added or last revised`,
    caveat: STALE_CAVEAT,
  };
}
