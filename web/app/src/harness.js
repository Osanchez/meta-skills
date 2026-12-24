/**
 * harness.js — how each runner is NAMED and DRAWN, in one place.
 *
 * What ran is read from the server: GET /api/providers (lib/providers/registry.mjs `publicRegistry`)
 * is cached here by `setProviders`, and `hooks/useProviders.js` loads it. There is no second list of
 * providers in the UI. The only literals below are for runs written before the registry existed
 * (legacy), whose stored ids are `claude-code` and `kiro-cli`; they are labelled "(legacy)" and are
 * never a headline. Anything else not in the registry — including `unknown-harness`, which the
 * results reader assigns to runs written before the stamp — renders as unknown, never as a default.
 *
 * A run's comparability group is (provider, model, loopVersion). Its key is `provider|model|loop`
 * for a registry provider, or just the stamped id for legacy and unknown ones. `harnessMeta` accepts
 * either a plain id or such a key, so a surface passes whatever it was handed.
 */
export const UNKNOWN_HARNESS = 'unknown-harness';

/**
 * Offline fallback ONLY: the legacy entries come from GET /api/providers (`legacy`, built from the
 * registry LEGACY table). This minimal copy is used until that loads, or if it fails.
 */
export const LEGACY_RUNNERS = {
  'claude-code': { label: 'Claude Code (legacy)', family: 'anthropic', logo: '/img/claude.svg', bills: 'dollars', how: 'An older run, made with the Claude Code CLI. Shown for history only; it is never the headline.' },
  'kiro-cli': { label: 'Kiro (legacy)', family: null, logo: '/img/kiro.svg', bills: 'credits', how: 'An older run, made with the Kiro CLI. Shown for history only; it is never the headline.' },
};

/** The product mark for a model family, where the app ships one. */
const FAMILY_LOGO = { anthropic: '/img/claude.svg' };

/** The mark for a registry provider, by id. Gemini and OpenRouter come from Simple Icons (CC0). */
const PROVIDER_LOGO = { anthropic: '/img/claude.svg', gemini: '/img/gemini.svg', openrouter: '/img/openrouter.svg' };

/** The mark for a program on this Mac, by its runner id. */
const LOCAL_LOGO = { 'claude-cli': '/img/claude.svg', 'codex-cli': '/img/codex.svg' };

let registry = null;
const listeners = new Set();

/** Store the /api/providers payload. Called by the useProviders hook; tests call it with a fixture. */
export function setProviders(payload) {
  registry = payload && Array.isArray(payload.providers) ? payload : null;
  for (const fn of listeners) fn();
}
export const getProviders = () => registry;
export function subscribeProviders(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 'api' was the id of the Anthropic provider before the rename. */
const canon = (id) => (id === 'api' ? 'anthropic' : id);

/** Split a group key `provider|model|loopVersion`. A plain id has no model or loop version. */
export function parseGroupKey(id) {
  if (typeof id !== 'string' || !id.includes('|')) return { provider: id ?? null, model: null, loopVersion: null };
  const [provider, model, loopVersion] = id.split('|');
  return { provider, model: model || null, loopVersion: loopVersion || null };
}

/**
 * Metadata for a runner id (or group key). Unknown ids get an honest placeholder, not a guess.
 * Returns { id, label, short, logo, bills, how, family, legacy, unknown, model, loopVersion, text }
 * where `text` is the long form: label · model · loop version.
 */
export function harnessMeta(idOrKey, modelArg = null) {
  const parsed = parseGroupKey(idOrKey);
  const id = canon(parsed.provider);
  const model = modelArg ?? parsed.model;
  const loopVersion = parsed.loopVersion;
  const tail = [model, loopVersion].filter(Boolean);
  const p = registry?.providers?.find((x) => x.id === id);
  if (p) {
    const label = p.label;
    return {
      id: p.id, label, short: label, family: p.family ?? null, logo: PROVIDER_LOGO[p.id] ?? (p.family ? (FAMILY_LOGO[p.family] ?? null) : null),
      bills: p.billing === 'usd' ? 'dollars' : (p.billing ?? null),
      how: `${label} ran this through its API with the app's own agent loop. Cost is ${p.costSource === 'reported' ? 'reported by the provider' : 'computed from the configured rates'}.`,
      legacy: false, unknown: false, model, loopVersion, text: [label, ...tail].join(' · '),
    };
  }
  const local = registry?.local?.runners?.find((x) => x.id === id);
  if (local) {
    return {
      id: local.id, label: local.label, short: local.short, family: local.family ?? null, logo: LOCAL_LOGO[local.id] ?? null,
      bills: 'plan usage, not dollars',
      how: `${local.program} ran this on this Mac, signed in to your plan. It counts toward the plan's limits.`,
      legacy: false, unknown: false, model, loopVersion, text: [local.label, ...tail].join(' · '),
    };
  }
  const served = registry?.legacy?.find((x) => x.id === id && x.legacy);
  const fallback = id && Object.hasOwn(LEGACY_RUNNERS, id) ? LEGACY_RUNNERS[id] : null;
  if (served || fallback) {
    const l = served
      ? {
          label: served.label, short: served.short, family: served.family ?? null, bills: served.billing === 'usd' ? 'dollars' : (served.billing ?? null),
          logo: served.family ? (FAMILY_LOGO[served.family] ?? (id === 'kiro-cli' ? '/img/kiro.svg' : null)) : (id === 'kiro-cli' ? '/img/kiro.svg' : null),
          how: LEGACY_RUNNERS[id]?.how ?? `An older run, made with ${served.short}. Shown for history only; it is never the headline.`,
        }
      : { ...fallback, short: fallback.label.replace(' (legacy)', '') };
    return {
      id, label: l.label, short: l.short, family: l.family, logo: l.logo, bills: l.bills, how: l.how,
      legacy: true, unknown: false, model, loopVersion: null, text: [l.label, ...(model ? [model] : [])].join(' · '),
    };
  }
  const known = id && id !== UNKNOWN_HARNESS;
  return {
    id: id || UNKNOWN_HARNESS,
    label: known ? id : 'Engine unknown',
    short: known ? id : 'Unknown',
    family: null,
    logo: null,
    bills: null,
    how: known
      ? 'This id is not in the provider list, so nothing is known about how it ran or what it billed.'
      : "This run is older than harness tracking, so the engine that ran it wasn't recorded.",
    legacy: false,
    // Before the registry loads a plain provider id is only "not loaded yet", not an unknown engine.
    unknown: known ? registry !== null : true,
    model, loopVersion, text: known ? [id, ...tail].join(' · ') : 'Engine unknown',
  };
}

/** The long label for a comparability group object ({label, model, loopVersion, legacy}) or key. */
export function groupLabel(group) {
  if (!group) return harnessMeta(null).label;
  if (typeof group === 'string') return harnessMeta(group).text;
  const base = group.label || harnessMeta(group.provider ?? group.key).label;
  const text = group.legacy ? base : [base, group.model, group.loopVersion].filter(Boolean).join(' · ');
  return group.legacy && !/\(legacy\)/i.test(text) ? `${text} (legacy)` : text;
}

/** The group key of a Tier-3 result (skill condition, or the first regression case), else its harness. */
export function resultGroupKey(r) {
  return r?.skill?.group?.key ?? r?.regression?.cases?.[0]?.skill?.group?.key ?? r?.harness ?? UNKNOWN_HARNESS;
}

/** The one-sentence rule every runner surface hangs on hover. */
export const HARNESS_RULE = 'Results are kept separate for each provider, model and loop version and never combined. '
  + 'Providers bill differently, so a pass on one tells you nothing about another.';

/**
 * Harnesses a skill can be INSTALLED into — the ids tooling/installs-lib.mjs uses. These name where
 * a copy lives on this machine (an output format), not what ran a test, so they stay a static list.
 */
export const INSTALL_HARNESS_META = {
  'claude-code': { id: 'claude-code', label: 'Claude Code', short: 'Claude', logo: '/img/claude.svg' },
  kiro: { id: 'kiro', label: 'Kiro', short: 'Kiro', logo: '/img/kiro.svg' },
  cursor: { id: 'cursor', label: 'Cursor', short: 'Cursor', logo: '/img/cursor.svg' },
  copilot: { id: 'copilot', label: 'Copilot CLI', short: 'Copilot', logo: '/img/copilot.svg' },
  codex: { id: 'codex', label: 'Codex', short: 'Codex', logo: '/img/codex.svg' },
};

/** Metadata for an install harness id; an id this list does not know renders as itself, with no mark. */
export function installHarnessMeta(id) {
  return INSTALL_HARNESS_META[id] ?? { id, label: id, short: id, logo: null };
}
