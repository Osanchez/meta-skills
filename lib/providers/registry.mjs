/**
 * registry.mjs — the single source of truth for model providers.
 *
 * Ids, labels, key env names, families, billing, static model lists with rates, per-job defaults,
 * and the legacy/unknown runner labels all live here. Nothing else keeps a second list.
 * Rates are dollars per 1M tokens: {input, output, cacheRead}.
 *
 * The programs on the owner's Mac (LOCAL_RUNNERS) are NOT providers: they have no key, no dollar rate
 * and no agent loop, so they stay out of PROVIDERS and out of everything keyed on it.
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
/** The neutral effort set every adapter maps from. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_EFFORT = 'medium';

const m = (id, label, input, output, cacheRead) => ({ id, label, rates: { input, output, cacheRead } });

export const PROVIDERS = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    keyEnv: 'ANTHROPIC_API_KEY',
    family: 'anthropic',
    billing: 'usd',
    costSource: 'rates',
    structuredOutputs: true,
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
    structuredOutputs: true,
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
    structuredOutputs: false, // unless a model entry sets it
    models: [], // the user picks ids in Settings; each may carry tools / structuredOutputs booleans
    jobDefaults: {},
  },
};

/**
 * The signed-in programs the helper on the Mac can run (lib/providers/runner.mjs decides when). They
 * bill a plan, never dollars, so their models carry no rates. `claude-code` is a different, legacy id.
 */
const planModels = (list) => list.map(({ id, label }) => ({ id, label, tools: false, structuredOutputs: true }));
const CODEX_JOB_DEFAULTS = {
  author: 'gpt-6.2-sol', autofix: 'gpt-6.2-sol', chat: 'gpt-6.2-sol', tests: 'gpt-6.2-sol', probes: 'gpt-6.2-sol', judge: 'gpt-6.2-sol',
  atlas: 'gpt-5.6-luna', summaries: 'gpt-5.6-luna',
};
export const LOCAL_RUNNERS = {
  'claude-cli': {
    id: 'claude-cli', harness: 'claude', program: 'Claude Code', label: 'Claude Code (plan)',
    family: 'anthropic', billing: 'plan', modelPattern: /^claude-[a-z0-9.-]{0,57}$/,
    models: planModels(PROVIDERS.anthropic.models),
    jobDefaults: PROVIDERS.anthropic.jobDefaults,
  },
  'codex-cli': {
    id: 'codex-cli', harness: 'codex', program: 'Codex', label: 'Codex (plan)',
    family: 'openai', billing: 'plan', modelPattern: /^gpt-[a-z0-9.-]{0,60}$/,
    models: planModels([{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }, { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' }]),
    jobDefaults: CODEX_JOB_DEFAULTS,
  },
};
/** Jobs a program can run: every one-prompt, one-reply job. `agent` needs API tool calls. */
export const LOCAL_JOBS = JOBS.filter((j) => j !== 'agent');
export const DEFAULT_LOCAL_HARNESS = 'claude';

const isLocal = (id) => typeof id === 'string' && Object.hasOwn(LOCAL_RUNNERS, id);
/** The LOCAL_RUNNERS entry for a harness name ('claude' | 'codex'), or null. */
export const localRunnerFor = (harness) => Object.values(LOCAL_RUNNERS).find((r) => r.harness === harness) ?? null;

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
    if (isLocal(cid)) {
      const r = LOCAL_RUNNERS[cid];
      return { label: r.label, short: r.label, family: r.family, billing: r.billing, legacy: false, unknown: false };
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
  if (isLocal(cid)) return LOCAL_RUNNERS[cid].models.map((x) => ({ ...x, family: LOCAL_RUNNERS[cid].family }));
  const base = Object.hasOwn(PROVIDERS, cid) ? PROVIDERS[cid] : null;
  const over = config?.providers?.[cid]?.models;
  const list = Array.isArray(over) ? over : (base?.models ?? []);
  return list
    .filter((x) => x && typeof x.id === 'string' && x.id)
    .map((x) => ({
      ...x,
      label: x.label || x.id,
      family: base?.family ?? modelFamily(x.id),
      // Per-model capability flags. tools: can drive the Tier-3 agent loop (default true).
      // structuredOutputs: honours a JSON schema response (provider default; off for OpenRouter).
      tools: x.tools !== false,
      structuredOutputs: typeof x.structuredOutputs === 'boolean' ? x.structuredOutputs : (base?.structuredOutputs ?? false),
    }));
}

/** {tools, structuredOutputs} for one model. An id not in the list gets the provider defaults. */
export function modelFlags(provider, model, config = {}) {
  const cid = canonicalProviderId(provider);
  const hit = modelsFor(cid, config).find((x) => x.id === model);
  if (hit) return { tools: hit.tools, structuredOutputs: hit.structuredOutputs };
  if (isLocal(cid)) return { tools: false, structuredOutputs: true };
  const base = typeof cid === 'string' && Object.hasOwn(PROVIDERS, cid) ? PROVIDERS[cid] : null;
  return { tools: true, structuredOutputs: base?.structuredOutputs ?? false };
}

const asLayer = (v) => (typeof v === 'string' ? { model: v } : (v && typeof v === 'object' && !Array.isArray(v) ? v : {}));
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const isKnown = (id) => typeof id === 'string' && Object.hasOwn(PROVIDERS, id);

/**
 * The legacy keys, read for one job and never written: authoring.provider (+ the 'api' alias),
 * authoring.byHarness.<provider|api>, authoring.models.<job>, evaluation.agentModel (agent) and
 * evaluation.judge.{provider,model} (judge). Returns {provider|null, model|null, effort|null};
 * `provider` is null when the legacy keys name none (or a retired CLI harness).
 */
function legacyLayer(job, config) {
  const a = config?.authoring ?? {};
  const over = asLayer(a.models?.[job]);
  const ap = canonicalProviderId(a.provider);
  let provider = isKnown(ap) ? ap : null;
  const p = provider ?? DEFAULT_PROVIDER;
  const bh = a.byHarness ?? {};
  const base = asLayer(bh[p] ?? (p === 'anthropic' ? bh.api : undefined));
  let model = str(over.model) ?? (job === 'agent' ? null : str(base.model));
  const effort = str(over.effort) ?? str(base.effort);
  if (job === 'agent') {
    model = str(config?.evaluation?.agentModel) ?? model;
  } else if (job === 'judge') {
    const j = config?.evaluation?.judge ?? {};
    if (str(j.provider)) {
      const jp = canonicalProviderId(str(j.provider));
      // A retired CLI judge (kiro-cli, claude-code) names a model no registry provider can run.
      if (!isKnown(jp)) return { provider: null, model: null, effort };
      provider = jp;
      model = str(j.model) ?? (jp === p ? model : null);
    } else {
      model = str(j.model) ?? model;
    }
  }
  return { provider, model, effort };
}

/**
 * The one answer to "which provider, model and effort runs this job". Precedence, per field:
 * explicit `models.<job>` > legacy keys (see legacyLayer) > registry job defaults for the provider.
 * A legacy model is used only when it belongs to the provider that wins. Never throws.
 */
export function resolveJob(job, config = {}) {
  try {
    const ex = asLayer(config?.models?.[job]);
    const lg = legacyLayer(job, config);
    const provider = canonicalProviderId(str(ex.provider) ?? lg.provider ?? DEFAULT_PROVIDER);
    const cfgDefault = isKnown(provider) ? str(config?.providers?.[provider]?.jobDefaults?.[job]) : null;
    const regDefault = isKnown(provider) ? (PROVIDERS[provider].jobDefaults[job] ?? null) : null;
    const model = str(ex.model)
      ?? ((lg.provider ?? DEFAULT_PROVIDER) === provider ? lg.model : null)
      ?? cfgDefault ?? regDefault;
    const effort = [ex.effort, lg.effort].map(str).find((e) => EFFORT_LEVELS.includes(e)) ?? DEFAULT_EFFORT;
    return { provider, model, effort };
  } catch {
    return { provider: DEFAULT_PROVIDER, model: PROVIDERS[DEFAULT_PROVIDER].jobDefaults[job] ?? null, effort: DEFAULT_EFFORT };
  }
}

/**
 * {model, effort} for one job on one program: the choice under `localRunner.models.<harness>.<job>`,
 * else the program's default. `models.<job>` is only read, never changed: Claude Code takes its model
 * when that job runs on Anthropic, and both programs take its effort.
 */
export function localJobSettings(harness, job, config = {}) {
  const runner = localRunnerFor(harness);
  const own = asLayer(config?.localRunner?.models?.[harness]?.[job]);
  const api = resolveJob(job, config);
  const inherited = harness === 'claude' && api.provider === 'anthropic' ? api.model : null;
  return {
    model: str(own.model) ?? inherited ?? runner?.jobDefaults[job] ?? null,
    effort: EFFORT_LEVELS.includes(str(own.effort)) ? str(own.effort) : api.effort,
  };
}

/**
 * {provider, model} per job from `models.<job>`; the legacy `providers.<id>.jobDefaults` (read-only,
 * nothing writes it) and then the shipped registry default fill any gap.
 */
export function defaultsForJob(job, config = {}) {
  const ex = asLayer(config?.models?.[job]);
  const provider = canonicalProviderId(str(ex.provider) ?? DEFAULT_PROVIDER);
  const fromCfg = isKnown(provider) ? str(config?.providers?.[provider]?.jobDefaults?.[job]) : null;
  const reg = isKnown(provider) ? PROVIDERS[provider].jobDefaults[job] : null;
  return { provider, model: str(ex.model) ?? fromCfg ?? reg ?? null };
}

/** authoring.rates uses {inputPer1M, outputPer1M, cacheReadPer1M, cacheWritePer1M}. */
function fromLegacyRate(r) {
  if (!r || typeof r !== 'object') return null;
  const out = { input: Number(r.inputPer1M) || 0, output: Number(r.outputPer1M) || 0 };
  if (r.cacheReadPer1M != null) out.cacheRead = Number(r.cacheReadPer1M);
  if (r.cacheWritePer1M != null) out.cacheWrite = Number(r.cacheWritePer1M);
  return out;
}

/**
 * Rates for a model, first hit wins: config `providers.<id>.rates.<model>`, a rated entry in a
 * config `providers.<id>.models` list, the legacy `authoring.rates.<model>`, the static entry.
 */
export function ratesFor(provider, model, config = {}) {
  const cid = canonicalProviderId(provider);
  if (isLocal(cid)) return null; // a plan has no price per token
  const cfgRate = config?.providers?.[cid]?.rates?.[model];
  if (cfgRate && typeof cfgRate === 'object') return { ...cfgRate };
  const overridden = Array.isArray(config?.providers?.[cid]?.models);
  const hit = modelsFor(cid, config).find((x) => x.id === model);
  if (overridden && hit?.rates) return { ...hit.rates };
  const legacy = typeof model === 'string' && config?.authoring?.rates && Object.hasOwn(config.authoring.rates, model)
    ? fromLegacyRate(config.authoring.rates[model]) : null;
  if (legacy) return legacy;
  return hit?.rates ? { ...hit.rates } : null;
}

/** Lazily import lib/providers/<id>.mjs. Throws for an id that is not a registry provider. */
export async function adapterFor(providerId) {
  const cid = canonicalProviderId(providerId);
  if (!isKnown(cid)) throw new Error(`No adapter for provider "${String(providerId)}"`);
  return import(`./${cid}.mjs`);
}

/** The registry as the UI needs it. Key presence only, never a value. */
export function publicRegistry(config = {}, env = process.env) {
  return {
    defaultProvider: DEFAULT_PROVIDER,
    jobs: JOBS,
    // Stored ids from before the registry, for labelling old results. Never selectable.
    legacy: [
      ...Object.entries(LEGACY).map(([id, l]) => ({
        id, label: l.label, short: l.short, family: l.family === undefined ? null : l.family, billing: l.billing, legacy: true, unknown: false,
      })),
      { id: 'unknown-harness', label: 'Engine unknown', short: 'Unknown', family: null, billing: null, legacy: false, unknown: true },
    ],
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
    // The programs on this Mac. `jobs` is what each job would run with, whether or not the box is checked.
    local: {
      enabled: config?.localRunner?.enabled === true,
      harness: config?.localRunner?.harness ?? DEFAULT_LOCAL_HARNESS,
      jobs: LOCAL_JOBS,
      runners: Object.values(LOCAL_RUNNERS).map((r) => ({
        id: r.id,
        harness: r.harness,
        program: r.program,
        label: r.label,
        short: r.label,
        family: r.family,
        billing: r.billing,
        models: modelsFor(r.id, config),
        jobs: Object.fromEntries(LOCAL_JOBS.map((j) => [j, localJobSettings(r.harness, j, config)])),
      })),
    },
  };
}
