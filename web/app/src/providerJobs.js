/**
 * providerJobs.js — which provider, model and effort each job uses, and whether its key is set.
 * Pure functions over two server payloads: `settings.settings` (GET /api/settings, the
 * `models.<job>.*` entries) and the provider registry (GET /api/providers). No second list.
 *
 * When `registry.local.enabled` is true the jobs run in the program on this Mac instead, and the
 * server's `registry.local` says with which model and effort.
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

/** True when model jobs run in the program on this Mac instead of an API provider. */
export const localRunnerOn = (registry) => registry?.local?.enabled === true;

/** The selected program's entry in `registry.local.runners`, or null. */
export function selectedRunner(registry) {
  const local = registry?.local;
  return local?.runners?.find((r) => r.harness === local.harness) ?? null;
}

/**
 * The settings write for one job. With a `runner` it touches only that program's own keys, so the
 * API setup under `models.<job>` is still there when the box is unchecked.
 */
export function jobPatch(job, { provider, ...fields }, runner = null) {
  const base = runner ? `localRunner.models.${runner.harness}.${job}` : `models.${job}`;
  const all = runner || provider === undefined ? fields : { provider, ...fields };
  return Object.fromEntries(Object.entries(all).map(([f, v]) => [`${base}.${f}`, v]));
}

/**
 * What the status line says about the selected program: { state: 'ready' | 'problem' | 'checking', text }.
 * `payload` is GET /api/local-runner, whose `status` is the helper's own answer. Commands in `text` are in backticks.
 */
export function localStatusView(payload, runner, error = null) {
  const status = payload?.status;
  const problem = (text) => ({ state: 'problem', text });
  if (!runner) return problem('Choose which program to use.');
  if (error) return problem(`The hub could not check the program: ${error.message}`);
  if (!status) return { state: 'checking', text: 'Checking the program…' };
  if (status.ok === false) return problem(status.message || 'The helper on this Mac did not answer. Run `./metaskills.sh up` in the docker folder.');
  const { program, harness } = runner;
  const h = status.harnesses?.[harness];
  if (!h?.installed) {
    return problem(`${program} isn't installed on this Mac, or the helper can't find it. Install it, then run \`bash helper/install.sh\` in the meta-skills folder.`);
  }
  if (h.signedIn === false) return problem(`${program} is signed out. Run \`${harness === 'codex' ? 'codex login' : 'claude'}\` in Terminal and sign in.`);
  const { runsToday: used, maxRunsPerDay: max } = status;
  if (used != null && max != null && used >= max) return problem(`The helper's daily limit of ${max} runs is used up. It starts again tomorrow.`);
  const facts = [
    h.version ? `version ${h.version}` : 'version unknown',
    h.signedIn ? 'signed in' : 'sign-in not confirmed',
    ...(used != null && max != null ? [`${used} of ${max} runs used today`] : []),
  ].join(', ');
  return { state: 'ready', text: `Ready. ${facts[0].toUpperCase()}${facts.slice(1)}.` };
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

/**
 * The banner text for missing keys, or null. Points to Settings → Credentials, never to .env.
 * Null while the program on this Mac is selected: no job uses a key then.
 */
export function missingKeysText(specs, registry) {
  if (localRunnerOn(registry)) return null;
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
