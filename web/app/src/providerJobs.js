/**
 * providerJobs.js — which provider, model and effort each job uses, and whether its key is set.
 * Pure functions over two server payloads: `settings.settings` (GET /api/settings, the
 * `models.<job>.*` entries) and the provider registry (GET /api/providers). No second list.
 */

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const valueOf = (specs, key) => {
  const v = specs?.[key]?.value;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

/** {provider, model, effort} for one job: the saved value, else the registry default for its provider. */
export function effectiveJob(job, specs, registry) {
  const provider = valueOf(specs, `models.${job}.provider`) ?? registry?.defaultProvider ?? 'anthropic';
  const p = registry?.providers?.find((x) => x.id === provider);
  return {
    provider,
    model: valueOf(specs, `models.${job}.model`) ?? p?.jobDefaults?.[job] ?? null,
    effort: valueOf(specs, `models.${job}.effort`) ?? 'medium',
  };
}

/**
 * Models offered for a job on a provider. The agent job only lists models that can drive tools
 * (a model flagged `tools: false` cannot run the Tier-3 loop).
 */
export function modelOptions(providerEntry, job) {
  const list = providerEntry?.models ?? [];
  return job === 'agent' ? list.filter((m) => m.tools !== false) : list;
}

/** Why a model id cannot be used for a job, or null. OpenRouter needs a model; agent needs tools. */
export function modelProblem(providerEntry, job, model) {
  const id = String(model ?? '').trim();
  if (!id) return 'A model id is required.';
  if (/\s/.test(id)) return 'A model id has no spaces.';
  if (job === 'agent') {
    const hit = (providerEntry?.models ?? []).find((m) => m.id === id);
    if (hit && hit.tools === false) return `${id} is flagged as unable to use tools, so it cannot run the agent job.`;
  }
  return null;
}

/**
 * Jobs whose provider has no key, grouped by key name:
 *   [{ keyEnv, provider, label, jobs: [...] }]. Empty when every job's key is set.
 */
export function missingKeys(specs, registry, jobs = registry?.jobs ?? []) {
  const out = new Map();
  for (const job of jobs) {
    const { provider } = effectiveJob(job, specs, registry);
    const p = registry?.providers?.find((x) => x.id === provider);
    if (!p || p.keySet) continue;
    const row = out.get(p.keyEnv) ?? { keyEnv: p.keyEnv, provider: p.id, label: p.label, jobs: [] };
    row.jobs.push(job);
    out.set(p.keyEnv, row);
  }
  return [...out.values()];
}

/** The banner text for missing keys, or null. Points to Settings → Credentials, never to .env. */
export function missingKeysText(specs, registry) {
  const rows = missingKeys(specs, registry);
  if (!rows.length) return null;
  return rows
    .map((r) => `${r.jobs.join(', ')} ${r.jobs.length === 1 ? 'uses' : 'use'} ${r.label}, but ${r.keyEnv} is not set.`)
    .join(' ') + ' Add it in Settings → Credentials.';
}

/** What evaluation.sandbox means, in words. */
export const SANDBOX_MEANING = {
  basic: "keys are removed from the agent's environment, but they are still readable from the .env file.",
  uid: 'agent commands run as a separate unprivileged user, so they cannot read the .env file.',
};
