/**
 * registry.mjs — the single source of truth for model providers.
 *
 * Ids, labels, key env names, families, billing, static model lists with rates, per-job defaults,
 * and the legacy/unknown runner labels all live here. Nothing else keeps a second list.
 * Rates are dollars per 1M tokens: {input, output, cacheRead}.
 */

/** The model family of a model id, or null when it cannot be told (Kiro's `auto`, a blank model). */
export function modelFamily(model) {
  const m = String(model || '').toLowerCase();
  if (!m || m === 'auto' || m === 'default') return null;
  if (/claude|anthropic|opus|sonnet|haiku|fable/.test(m)) return 'anthropic';
  if (/gpt|(^|[-_])o\d|openai|azure-o/.test(m)) return 'openai';
  if (/deepseek/.test(m)) return 'deepseek';
  if (/minimax/.test(m)) return 'minimax';
  if (/glm/.test(m)) return 'zhipu';
  if (/qwen/.test(m)) return 'qwen';
  if (/gemini/.test(m)) return 'google';
  return null;
}

export const JOBS = ['author', 'autofix', 'chat', 'tests', 'probes', 'atlas', 'summaries', 'judge', 'agent'];
export const DEFAULT_PROVIDER = 'anthropic';

const m = (id, label, input, output, cacheRead) => ({ id, label, rates: { input, output, cacheRead } });

export const PROVIDERS = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    keyEnv: 'ANTHROPIC_API_KEY',
    family: 'anthropic',
    billing: 'usd',
    costSource: 'rates',
    models: [
      m('claude-opus-5-5', 'Claude Opus 5.5', 4, 20, 0.2),
      m('claude-sonnet-5-5', 'Claude Sonnet 5.5', 2, 10, 0.1),
      m('claude-haiku-5-5', 'Claude Haiku 5.5', 0.1, 0.5, undefined),
    ],
    jobDefaults: {
      author: 'claude-opus-5-5', autofix: 'claude-opus-5-5', chat: 'claude-opus-5-5',
      tests: 'claude-sonnet-5-5', probes: 'claude-sonnet-5-5', judge: 'claude-sonnet-5-5', agent: 'claude-sonnet-5-5',
      summaries: 'claude-haiku-5-5', atlas: 'claude-haiku-5-5',
    },
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    keyEnv: 'GEMINI_API_KEY',
    family: 'google',
    billing: 'usd',
    costSource: 'rates',
    models: [
      m('gemini-4-carbon', 'Gemini 4 Carbon', 4, 20, 0.2),
      m('gemini-4-neon', 'Gemini 4 Neon', 3, 15, 0.15),
      m('gemini-4-hydrogen', 'Gemini 4 Hydrogen', 1.5, 7.5, 0.075),
      m('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', 0.3, 2.5, 0.03),
    ],
    jobDefaults: {
      author: 'gemini-4-carbon', autofix: 'gemini-4-carbon', chat: 'gemini-4-carbon',
      tests: 'gemini-4-neon', probes: 'gemini-4-neon', judge: 'gemini-4-neon',
      summaries: 'gemini-3.5-flash-lite', atlas: 'gemini-3.5-flash-lite',
      agent: 'gemini-4-hydrogen',
    },
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    keyEnv: 'OPENROUTER_API_KEY',
    family: null, // per model, from the id prefix
    billing: 'usd',
    costSource: 'reported',
    models: [], // the user picks ids in Settings; each may carry tools:true|false
    jobDefaults: {},
  },
};

const ALIASES = { api: 'anthropic' };

/** 'api' -> 'anthropic'; known ids unchanged; legacy and unknown values passed through. */
export function canonicalProviderId(id) {
  if (typeof id === 'string' && Object.hasOwn(ALIASES, id)) return ALIASES[id];
  return id;
}

const LEGACY = {
  'claude-code': { label: 'Claude Code (legacy)', short: 'Claude Code', family: 'anthropic', billing: 'usd' },
  'kiro-cli': { label: 'Kiro (legacy)', short: 'Kiro', family: undefined, billing: 'credits' },
};

/** What ran, for any stored value. Never throws. */
export function describeRunner(id, model = null) {
  try {
    if (id === null || id === undefined || id === '' || id === 'unknown-harness') {
      return { label: 'Engine unknown', short: 'Unknown', family: null, billing: null, legacy: false, unknown: true };
    }
    const cid = canonicalProviderId(id);
    if (typeof cid === 'string' && Object.hasOwn(PROVIDERS, cid)) {
      const p = PROVIDERS[cid];
      return { label: p.label, short: p.label, family: p.family ?? modelFamily(model), billing: p.billing, legacy: false, unknown: false };
    }
    if (typeof cid === 'string' && Object.hasOwn(LEGACY, cid)) {
      const l = LEGACY[cid];
      return { label: l.label, short: l.short, family: l.family === undefined ? modelFamily(model) : l.family, billing: l.billing, legacy: true, unknown: false };
    }
    const s = String(cid);
    return { label: s, short: s, family: null, billing: null, legacy: false, unknown: true };
  } catch {
    return { label: 'Engine unknown', short: 'Unknown', family: null, billing: null, legacy: false, unknown: true };
  }
}

/** Models for a provider: config `providers.<id>.models` wins, else the static list. */
export function modelsFor(id, config = {}) {
  const cid = canonicalProviderId(id);
  const base = Object.hasOwn(PROVIDERS, cid) ? PROVIDERS[cid] : null;
  const over = config?.providers?.[cid]?.models;
  const list = Array.isArray(over) ? over : (base?.models ?? []);
  return list
    .filter((x) => x && typeof x.id === 'string' && x.id)
    .map((x) => ({
      ...x,
      label: x.label || x.id,
      family: base?.family ?? modelFamily(x.id),
    }));
}

/** {provider, model} per job. Configured `models.<job>` is not consulted here; this is the shipped default. */
export function defaultsForJob(job, config = {}) {
  const provider = DEFAULT_PROVIDER;
  const p = PROVIDERS[provider];
  const fromCfg = config?.providers?.[provider]?.jobDefaults?.[job];
  return { provider, model: fromCfg ?? p.jobDefaults[job] ?? null };
}

/** Rates for a model: config `providers.<id>.rates.<model>` wins, then the model entry, else null. */
export function ratesFor(provider, model, config = {}) {
  const cid = canonicalProviderId(provider);
  const cfgRate = config?.providers?.[cid]?.rates?.[model];
  if (cfgRate && typeof cfgRate === 'object') return { ...cfgRate };
  const hit = modelsFor(cid, config).find((x) => x.id === model);
  return hit?.rates ? { ...hit.rates } : null;
}

/** The registry as the UI needs it. Key presence only, never a value. */
export function publicRegistry(config = {}, env = process.env) {
  return {
    defaultProvider: DEFAULT_PROVIDER,
    jobs: JOBS,
    providers: Object.values(PROVIDERS).map((p) => ({
      id: p.id,
      label: p.label,
      family: p.family,
      billing: p.billing,
      costSource: p.costSource,
      keyEnv: p.keyEnv,
      keySet: Boolean(env[p.keyEnv]),
      models: modelsFor(p.id, config),
      jobDefaults: Object.fromEntries(JOBS.map((j) => [j, p.jobDefaults[j] ?? null])),
    })),
  };
}
