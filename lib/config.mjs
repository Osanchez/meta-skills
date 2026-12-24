/**
 * config.mjs — config.default.json ← state/config.json (UI-editable overrides) ← env.
 * Deep-merged, cached per process. Call resetConfigCache() in tests that mutate state/config.json.
 */

import { readFileSync, existsSync } from 'node:fs';
import { CONFIG_DEFAULT_PATH, CONFIG_OVERRIDE_PATH } from './paths.mjs';
import { writeJsonAtomic } from './store.mjs';
import { JOBS, PROVIDERS, EFFORT_LEVELS, LOCAL_JOBS, LOCAL_RUNNERS, resolveJob } from './providers/registry.mjs';

let cached = null;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`metaskills: malformed config JSON at ${path}: ${err.message}`);
  }
}

function applyEnvOverrides(config) {
  const env = process.env;
  const out = structuredClone(config);
  if (env.METASKILLS_PORT) out.web.port = Number(env.METASKILLS_PORT);
  // The default (127.0.0.1) is a real security boundary for a bare host process, but inside a
  // container it makes the server unreachable even through a 127.0.0.1-restricted port mapping
  // — container-internal loopback is a different network namespace than the host's, so
  // forwarded traffic arrives on the container's external interface, never on its lo. The
  // container path sets this to 0.0.0.0 and relies on the HOST-side port binding
  // (127.0.0.1:PORT:PORT in docker-compose.yaml) as the actual loopback restriction instead.
  if (env.METASKILLS_BIND_HOST) out.web.bindHost = env.METASKILLS_BIND_HOST;
  if (env.GH_TOKEN) out.delivery.ghToken = env.GH_TOKEN;
  // Session-storage backend — "local" (filesystem, default) or "dynamodb". DYNAMODB_ENDPOINT
  // pointed at DynamoDB Local for dev; leave it unset and point at a real AWS region/table for
  // production — same SDK calls either way, see lib/session-store/dynamodb.mjs.
  if (env.METASKILLS_STORAGE_BACKEND) out.storage.backend = env.METASKILLS_STORAGE_BACKEND;
  if (env.DYNAMODB_ENDPOINT) out.storage.dynamodb.endpoint = env.DYNAMODB_ENDPOINT;
  if (env.DYNAMODB_TABLE_NAME) out.storage.dynamodb.tableName = env.DYNAMODB_TABLE_NAME;
  if (env.AWS_REGION) out.storage.dynamodb.region = env.AWS_REGION;
  // '0' or 'false' turns capture auto-install off, whatever the config file says.
  if (env.METASKILLS_CAPTURE_AUTOINSTALL !== undefined && env.METASKILLS_CAPTURE_AUTOINSTALL !== '') {
    const v = String(env.METASKILLS_CAPTURE_AUTOINSTALL).trim().toLowerCase();
    if (v === '0' || v === 'false') out.capture = { ...out.capture, autoInstall: false };
  }
  // Set means pinned. A value that is neither on nor off is kept as it is: resolveRunner then blocks
  // every model job, because guessing "off" would quietly use the paid API.
  if (env.METASKILLS_LOCAL_RUNNER) {
    const v = env.METASKILLS_LOCAL_RUNNER;
    const known = new Map([['1', true], ['true', true], ['0', false], ['false', false]]);
    out.localRunner = { ...out.localRunner, enabled: known.get(v) ?? v };
  }
  return out;
}

/** @returns {object} the merged, effective config. Cached — pass {fresh:true} to bypass. */
export function getConfig(opts = {}) {
  if (cached && !opts.fresh) return cached;
  const base = readJsonIfExists(CONFIG_DEFAULT_PATH);
  const override = readJsonIfExists(CONFIG_OVERRIDE_PATH);
  cached = normalizeExplore(applyEnvOverrides(applyContainerDefaults(foldLegacyModels(deepMerge(base, override), override), override)));
  return cached;
}

export const EXPLORE_DEFAULTS = Object.freeze({
  enabled: true, repos: 'sessions', model: null, effort: null, maxTurns: 16, maxTokens: 350000,
  maxOutputTokens: 8000, maxWallSeconds: 360, maxUsd: 1.0, draftEstimateUsd: 0.5, findingsMaxChars: 12000,
  gitLog: true, onFailure: 'blind', reuseForAutofix: true, denyGlobs: [],
});
export const EXPLORE_MAX = Object.freeze({ maxTurns: 40, maxTokens: 2000000, maxOutputTokens: 32000, maxWallSeconds: 1800, findingsMaxChars: 50000 });

/**
 * Validate and clamp authoring.explore. A wrong type or a value below 1 falls back to the default;
 * a too-high number is clamped to its maximum; maxUsd and draftEstimateUsd are clamped to
 * budgets.totalMonthlyUsd (when that is positive; 0 means no budget). Never throws, so a bad
 * override cannot stop the app.
 */
function normalizeExplore(config) {
  const D = EXPLORE_DEFAULTS;
  const raw = isPlainObject(config.authoring?.explore) ? config.authoring.explore : {};
  const out = { ...raw };
  for (const k of ['enabled', 'gitLog', 'reuseForAutofix']) out[k] = typeof raw[k] === 'boolean' ? raw[k] : D[k];
  for (const [k, max] of Object.entries(EXPLORE_MAX)) {
    const v = raw[k];
    out[k] = typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.min(Math.floor(v), max) : D[k];
  }
  for (const k of ['model', 'effort']) out[k] = typeof raw[k] === 'string' && raw[k].trim() !== '' ? raw[k].trim() : null;
  const cap = config.budgets?.totalMonthlyUsd;
  const usdCap = typeof cap === 'number' && Number.isFinite(cap) && cap > 0 ? cap : Infinity;
  for (const k of ['maxUsd', 'draftEstimateUsd']) {
    const v = raw[k];
    out[k] = typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, usdCap) : Math.min(D[k], usdCap);
  }
  const r = raw.repos;
  if (r === 'sessions' || r === 'all') out.repos = r;
  else if (Array.isArray(r) && r.every((x) => typeof x === 'string' && x.trim() !== '')) out.repos = r.map((x) => x.trim());
  else out.repos = D.repos;
  out.onFailure = raw.onFailure === 'blind' || raw.onFailure === 'fail' ? raw.onFailure : D.onFailure;
  out.denyGlobs = Array.isArray(raw.denyGlobs) ? raw.denyGlobs.filter((x) => typeof x === 'string' && x.trim() !== '') : [];
  return { ...config, authoring: { ...(config.authoring ?? {}), explore: out } };
}

/**
 * Fold the legacy model keys into `models.<job>` at read time (never written). A job whose
 * `models.<job>` is set in state/config.json is left alone; for every other job the merged config's
 * legacy keys (authoring.provider, byHarness, authoring.models, evaluation.agentModel and
 * evaluation.judge) and then the registry defaults decide it, via resolveJob.
 */
function foldLegacyModels(config, override) {
  const out = { ...config, models: { ...(config.models ?? {}) } };
  const legacyOnly = { ...config, models: undefined };
  for (const job of JOBS) {
    if (isPlainObject(override?.models?.[job])) continue;
    out.models[job] = resolveJob(job, legacyOnly);
  }
  return out;
}

function inContainer(env = process.env) {
  const v = String(env.METASKILLS_IN_CONTAINER ?? '').trim().toLowerCase();
  return Boolean(v) && v !== '0' && v !== 'false';
}

/**
 * The Tier-3 sandbox mode when nothing is configured: 'uid' in the container (METASKILLS_IN_CONTAINER=1),
 * else 'basic'. The ONE place this default lives; bench/agent/run.mjs uses it too if the config cannot
 * load, so a config failure never silently weakens a container to 'basic'.
 */
export function defaultSandboxMode(env = process.env) {
  return inContainer(env) ? 'uid' : 'basic';
}

/**
 * METASKILLS_IN_CONTAINER=1 (set by the compose file) disables the install-update scheduled job by
 * default: it copies skills into harness folders on the host, which a container does not have. It also
 * makes evaluation.sandbox default to 'uid'. An explicit value in state/config.json wins for both.
 */
function applyContainerDefaults(config, override) {
  if (!inContainer()) return config;
  let out = config;
  if (override?.evaluation?.sandbox === undefined) {
    out = { ...out, evaluation: { ...out.evaluation, sandbox: defaultSandboxMode() } };
  }
  const job = out.scheduler?.jobs?.['install-update'];
  if (job && typeof override?.scheduler?.jobs?.['install-update']?.enabled !== 'boolean') {
    out = { ...out, scheduler: { ...out.scheduler, jobs: { ...out.scheduler.jobs, 'install-update': { ...job, enabled: false } } } };
  }
  return out;
}

export function resetConfigCache() {
  cached = null;
}

/** Settable per-job model keys: models.<job>.provider / .model / .effort. */
function jobModelSettings() {
  const out = {};
  for (const job of JOBS) {
    out[`models.${job}.provider`] = { type: 'enum', values: Object.keys(PROVIDERS), envVar: null,
      label: `${job}: provider`, help: 'Which provider runs this job. A provider with no API key fails the job with a message naming the Settings field.' };
    out[`models.${job}.model`] = { type: 'string', maxLength: 200, pattern: /^\S+$/, envVar: null,
      label: `${job}: model`, help: 'A model id. Pick one from the provider\'s list, or Other to type one. OpenRouter has no default: any id it serves (e.g. openai/gpt-x) works.' };
    out[`models.${job}.effort`] = { type: 'enum', values: EFFORT_LEVELS, envVar: null,
      label: `${job}: effort`, help: 'Reasoning effort: low, medium (default), high, xhigh or max. Each provider maps it to its nearest level.' };
  }
  return out;
}

/**
 * The program on this Mac: one checkbox, which program, and its own model and effort per job. Kept
 * apart from models.<job>, so unchecking the box restores the API setup exactly.
 */
function localRunnerSettings() {
  const runners = Object.values(LOCAL_RUNNERS);
  const out = {
    'localRunner.enabled': { type: 'boolean', envVar: 'METASKILLS_LOCAL_RUNNER',
      label: 'Use the program on this Mac instead of an API key',
      help: 'On: model jobs run in Claude Code or Codex on this Mac, on your plan, and count toward its limits. Off: they use the API keys under Credentials. Neither ever stands in for the other. Skill tests always need an API key.' },
    'localRunner.harness': { type: 'enum', values: runners.map((r) => r.harness), envVar: null,
      label: 'Program', help: 'Which program runs the jobs: claude (Claude Code, default) or codex (Codex). It must be installed and signed in on this Mac.' },
  };
  for (const r of runners) {
    for (const job of LOCAL_JOBS) {
      out[`localRunner.models.${r.harness}.${job}.model`] = { type: 'string', allowEmpty: true, maxLength: 64, pattern: r.modelPattern, envVar: null,
        label: `${job}: ${r.program} model`, help: `The model ${r.program} runs this job on. Leave blank for the default.` };
      out[`localRunner.models.${r.harness}.${job}.effort`] = { type: 'enum', values: EFFORT_LEVELS, envVar: null,
        label: `${job}: ${r.program} effort`, help: 'Reasoning effort: low, medium, high, xhigh or max. When not set, the job\'s API effort is used.' };
    }
  }
  return out;
}

/** The largest maxUsd a write may carry: the combined monthly cap when one is set, else unbounded. */
function exploreUsdCap() {
  const cap = getConfig().budgets?.totalMonthlyUsd;
  return typeof cap === 'number' && Number.isFinite(cap) && cap > 0 ? cap : Infinity;
}

/**
 * The ONLY config paths the UI may write, and the env var (if any) that outranks each one.
 * A write whitelist, deliberately not a display list: everything else — tokens, bindHost, the
 * storage backend — stays file/env-only, because a loopback web UI should not be able to
 * repoint where sessions are stored or what credentials are used.
 */
export const SETTABLE_SETTINGS = {
  ...jobModelSettings(),
  ...localRunnerSettings(),
  'evaluation.sandbox': { type: 'enum', values: ['basic', 'uid'], envVar: null,
    label: 'Tier-3 sandbox',
    help: 'uid (default in the container): agent commands also run as a separate unprivileged user, and a trial refuses to run if that switch fails. basic (default outside the container): allowlisted environment only. Each run records which one it used.' },
  // The blob-guard cohesion strategy. Values mirror BLOB_STRATEGIES in lib/blob-guard.mjs — kept as
  // a literal here (config.mjs must not import gate code), and a test in blob-guard.test.mjs pins
  // the two lists together so adding a strategy without exposing it, or exposing one that does not
  // exist, fails loudly instead of shipping a dropdown option that silently falls back.
  // The similarity coverage floor. See COVERAGE_FLOOR in lib/cluster-intent.mjs for the sweep that
  // set the default and for why the value that fully clears the bias is NOT the default.
  'clustering.similarity.coverageFloor': {
    type: 'number', min: 0, max: 1, envVar: null,
    label: 'Similarity coverage floor',
    help: 'How much of the similarity evidence a pair of windows must actually have before it is scored at '
      + 'full strength. When neither window has a given signal, that signal is dropped and the rest are '
      + 'scaled up, so a thin pair can score high on boilerplate alone. This floor limits that. 0.64 '
      + '(default) is a compromise: 0.80 removes the bias fully, but it also lowers real review pairs, '
      + 'whose typical coverage is about 0.66. Settling it needs human labels, and the labels on disk are'
      + ' model-made proxies. 0 turns the floor off. Takes effect on the next clustering pass.',
  },
  'clustering.preAuthor.requireDistinctDays': {
    type: 'boolean', envVar: null,
    label: 'Require sessions from more than one day',
    help: 'Off (default): several sessions of one procedure from the same day count as enough evidence. '
      + 'On: a cluster whose sessions all fall on one day is warned about below 3 sessions and blocked at '
      + '3 or more, and unattended auto-draft needs sessions on at least 2 days. Takes effect on the next '
      + 'clustering pass.',
  },
  'clustering.preAuthor.blobStrategy': {
    type: 'enum', values: ['containment', 'fisher-surprise', 'null-percentile', 'absolute'], envVar: null,
    label: 'Blob-guard strategy',
    help: 'How the not-a-blob gate decides whether a cluster\'s members asked for the same thing. The scores'
      + ' are AUC against 55 labelled pairs, from docs/cohesion-research.md. containment (default, 0.832)'
      + ' compares the words in each summary after removing common boilerplate. It blocks only when '
      + 'members have real content and share none of it; very short summaries count as unmeasured, not as'
      + ' a failure. fisher-surprise (0.845, the best single measure) tests whether the shared words are '
      + 'more than chance for summaries of these sizes. null-percentile is a known failure (it ranks '
      + 'boilerplate blobs highest) and is kept only as a reporting scale. absolute is the old fixed '
      + 'thresholds, known to be miscalibrated, kept as a baseline. Takes effect on the next clustering '
      + 'pass, and every verdict names the strategy it used.',
  },
  // Per-harness model/effort. Stored separately because the two harnesses do not share a model
  // vocabulary. Empty model = let that harness pick its own default.
  'authoring.byHarness.api.model': { type: 'string', maxLength: 200, envVar: null, allowEmpty: true,
    label: 'Anthropic API model', help: 'A full model id such as claude-opus-5-5. Leave blank for the default (claude-opus-5-5). Individual jobs can override it through authoring.models in the config.' },
  'authoring.byHarness.api.effort': { type: 'string', allowEmpty: true, maxLength: 20, pattern: /^[a-z]+$/, envVar: null,
    label: 'Anthropic API effort', help: 'Reasoning effort sent with every API call: low, medium, high, xhigh or max. Leave blank for medium.' },
  'authoring.byHarness.claude-code.model': { type: 'string', maxLength: 200, envVar: null, allowEmpty: true,
    label: 'Claude Code model', help: 'A full model name such as claude-opus-5-5, so you know which version runs. An alias (opus, sonnet) also works but always means the latest. Leave blank for the CLI default.' },
  'authoring.byHarness.claude-code.effort': { type: 'string', allowEmpty: true, maxLength: 20, pattern: /^[a-z]+$/, envVar: null,
    label: 'Claude Code effort', help: 'Reasoning effort for the session. Leave blank for the CLI default.' },
  'authoring.byHarness.kiro-cli.model': { type: 'string', maxLength: 200, envVar: null, allowEmpty: true,
    label: 'Kiro model', help: 'A model from the live kiro-cli list. Leave blank for its default (auto).' },
  'authoring.byHarness.kiro-cli.effort': { type: 'string', allowEmpty: true, maxLength: 20, pattern: /^[a-z]+$/, envVar: null,
    label: 'Kiro effort', help: 'Reasoning effort. Leave blank for the CLI default.' },
  'evaluation.schedule.monthlyInvocations': { type: 'number', min: 0, max: 100000, envVar: null,
    label: 'Scheduled runs per month',
    help: 'How many live agent runs the tier3-watch job may queue each calendar month to refresh missing or'
      + ' stale results. 0 (default) turns it off. The cap counts runs because a run count is known '
      + 'before anything starts and means the same thing on every harness. A price is only known '
      + 'afterward.' },
  'evaluation.judge.provider': { type: 'enum', values: Object.keys(PROVIDERS), envVar: null,
    label: 'Judge provider',
    help: 'Which engine grades open-ended output against a contract case\'s `judge:` rubric. api (default) '
      + 'uses the Anthropic API. A judge from the same model family as the agent is allowed, but it then '
      + 'mostly measures agreement, so every result records whether the families matched. kiro-cli offers '
      + 'OpenAI and other families and needs no token.' },
  'evaluation.judge.model': { type: 'string', maxLength: 200, envVar: null, allowEmpty: true,
    label: 'Judge model',
    help: 'The judge\'s model id for that provider, e.g. gpt-5.6-luna on kiro-cli. Changing it marks '
      + 'every judge calibration as stale.' },
  'evaluation.agentModel': { type: 'string', maxLength: 200, envVar: null, allowEmpty: true,
    label: 'Tier-3 agent model',
    help: 'The model the Claude Code agent runs on in Tier-3 evaluation runs, e.g. claude-sonnet-5-5 (default). '
      + 'A BENCH_MODEL environment variable, when set, wins. Leave blank for the CLI default.' },
  'authoring.provider': {
    type: 'enum', values: Object.keys(PROVIDERS), envVar: null,
    label: 'Harness',
    help: 'Which engine drafts skills. api (default) calls the Anthropic API with ANTHROPIC_API_KEY and '
      + 'computes cost from the configured rates. It cannot read your repos while drafting. claude-code is the '
      + 'local Claude Code CLI: no token, no output limit, it reports the real dollar cost, and it can read '
      + 'your repos. Agent evaluation runs always use a CLI (claude-code unless kiro-cli is selected). kiro-cli '
      + 'is the local Kiro CLI. It offers other model families, so you can evaluate a skill with a '
      + 'different family than the one that wrote it. It bills in credits, so its spend shows in credits '
      + 'with no dollar figure.',
  },
  // One monthly budget per harness, in the unit that harness bills in (lib/usage.mjs BUDGETS).
  ...Object.fromEntries(['anthropic', 'gemini', 'openrouter'].map((id) => [`budgets.${id}.monthlyUsd`, {
    type: 'number', min: 0, envVar: null,
    label: `${PROVIDERS[id].label} monthly budget ($)`,
    help: `Dollars per calendar month for ${PROVIDERS[id].label}. 0 means no budget. The combined cap (budgets.totalMonthlyUsd) still applies.`,
  }])),
  'budgets.totalMonthlyUsd': { type: 'number', min: 0, envVar: null,
    label: 'Combined monthly cap ($)',
    help: 'Dollars per calendar month across every provider, any legacy Claude Code spend and Tier-3 trials. A run that would reach it is refused. 0 means no cap.' },
  'budgets.claude-code.monthlyUsd': { type: 'number', min: 0, envVar: null,
    label: 'Claude Code monthly budget ($)', help: 'Dollars per calendar month, measured from what Claude Code reports for each call. 0 means no budget.' },
  'budgets.kiro-cli.monthlyCredits': { type: 'number', min: 0, envVar: null,
    label: 'Kiro monthly budget (credits)', help: 'Kiro credits per calendar month, the unit Kiro bills requests in. Never converted to dollars. 0 means no budget.' },
  'delivery.openPrOnApprove': {
    type: 'boolean', envVar: null,
    label: 'Open a pull request when I approve',
    help: 'On: Approve pushes the skill\'s branch and opens its pull request in one step. Off: Approve '
      + 'pushes the branch only, and the PR waits until you click Open PR. Needs the GitHub token either way.',
  },
  'delivery.ticketPrefix': { type: 'string', allowEmpty: true, maxLength: 40, envVar: null,
    pattern: /^[A-Za-z][A-Za-z0-9]*-\d+$/,
    label: 'Ticket key for commits and PR titles',
    help: 'Optional. When set (for example PROJ-00000), it leads every commit message and PR title the '
      + 'approve action writes, for a library repo whose hooks require a ticket key. Empty: no prefix.',
  },
  // Display only. Times are stored in UTC everywhere; this picks the zone the hub SHOWS them in.
  'web.displayTimeZone': { type: 'string', allowEmpty: true, maxLength: 64, envVar: null,
    pattern: /^(UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/,
    check: (v) => { try { new Intl.DateTimeFormat('en-US', { timeZone: v }); return null; } catch { return 'is not a time zone this system knows'; } },
    label: 'Time zone',
    help: 'The time zone every date in the hub is shown in. Leave blank to use the time zone of the '
      + 'browser you are viewing it from. Times are always stored in UTC; this only changes how they are shown.' },
  // Repo exploration before drafting. Only the five switches the Settings page shows; the rest of
  // authoring.explore stays file-only. Bounds reuse EXPLORE_MAX and the monthly cap that normalizeExplore
  // clamps to, but a write OUTSIDE them is refused rather than silently clamped, so the page never
  // shows a number the server did not keep.
  'authoring.explore.enabled': { type: 'boolean', envVar: null,
    label: 'Explore repos before drafting',
    help: 'On: before a skill is drafted, a read-only agent looks through your registered repos so the draft is checked against real code. This is an extra paid model call per draft, and excerpts of repo code go to the configured provider. Off: drafts are written without looking at any repo. Brief candidates never explore.' },
  'authoring.explore.repos': { type: 'enum', values: ['sessions', 'all'], envVar: null,
    label: 'Repos to explore',
    help: 'sessions (default): only the registered repos the draft\'s sessions ran in, or all registered repos if none match. all: every registered repo. Fewer repos cost less and expose less code.' },
  'authoring.explore.maxUsd': { type: 'number', envVar: null, moreThan: 0, maxFn: () => exploreUsdCap(),
    label: 'Spend limit per exploration ($)',
    help: 'The most one exploration may cost, in dollars. It stops and keeps what it verified so far. Must be above 0 and no more than the combined monthly cap (when one is set).' },
  'authoring.explore.maxTurns': { type: 'number', envVar: null, integer: true, min: 1, hardMax: EXPLORE_MAX.maxTurns,
    label: 'Turn limit per exploration',
    help: `How many steps (each one can read or search files) the explorer may take, from 1 to ${EXPLORE_MAX.maxTurns}. More turns find more but cost more.` },
  'authoring.explore.gitLog': { type: 'boolean', envVar: null,
    label: 'Let the explorer read git history',
    help: 'On: the explorer may run a read-only git log on a repo, to see how and why code changed. Off: it sees only the files as they are now.' },
  'authoring.monthlyTokenBudget': { type: 'number', min: 0, envVar: null,
    label: 'Monthly token budget',
    help: 'The full mark for the token usage meter. 0 means no budget, and usage shows without a bar.' },
};

function getPath(obj, dotted) {
  return dotted.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

/** Describe each settable field: its effective value, and whether an env var is pinning it.
 *  envPinned matters — an env var wins over the file, so a UI write to a pinned field would
 *  appear to succeed and silently do nothing. Callers must refuse rather than pretend. */
export function describeSettings(config = getConfig()) {
  const out = {};
  for (const [key, spec] of Object.entries(SETTABLE_SETTINGS)) {
    const envPinned = Boolean(spec.envVar && process.env[spec.envVar]);
    out[key] = {
      value: getPath(config, key),
      type: spec.type,
      label: spec.label,
      help: spec.help,
      envPinned,
      envVar: spec.envVar,
      ...(spec.values ? { values: spec.values } : {}),
    };
  }
  return out;
}

/** Thrown for a rejected settings write — the route maps these to a 4xx with the message. */
export class ConfigWriteError extends Error {}

function validateOne(key, value) {
  const spec = SETTABLE_SETTINGS[key];
  if (!spec) throw new ConfigWriteError(`"${key}" is not a UI-settable setting`);
  if (spec.envVar && process.env[spec.envVar]) {
    throw new ConfigWriteError(
      `${spec.envVar} is set in the environment, which overrides "${key}" — change it in `
      + `the meta-skills .env and restart, or unset it to manage this here.`,
    );
  }
  if (spec.type === 'boolean' && typeof value !== 'boolean') {
    throw new ConfigWriteError(`"${key}" must be true or false`);
  }
  if (spec.type === 'enum' && !spec.values.includes(value)) {
    throw new ConfigWriteError(`"${key}" must be one of: ${spec.values.join(', ')}`);
  }
  if (spec.type === 'string') {
    // `allowEmpty` means empty is a MEANINGFUL value, not a mistake: for `authoring.model` it is
    // "let the provider pick its own default", which is the correct setting for the CLI providers
    // and had no way to be expressed while every string was required to be non-empty.
    if (spec.allowEmpty && typeof value === 'string' && value.trim() === '') return '';
    if (typeof value !== 'string' || value.trim() === '') {
      throw new ConfigWriteError(`"${key}" must be a non-empty string`);
    }
    if (spec.maxLength && value.length > spec.maxLength) {
      throw new ConfigWriteError(`"${key}" must be at most ${spec.maxLength} characters`);
    }
    // The CLI harnesses report their own effort levels (lib/harness.mjs cliEfforts), so a level
    // is checked for shape here rather than against a list that a CLI update would make stale.
    if (spec.pattern && !spec.pattern.test(value)) {
      throw new ConfigWriteError(`"${key}" has an unexpected format`);
    }
    const problem = spec.check ? spec.check(value) : null;
    if (problem) throw new ConfigWriteError(`"${key}" ${problem}`);
  }
  if (spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ConfigWriteError(`"${key}" must be a number`);
    }
    if (spec.min !== undefined && value < spec.min) {
      throw new ConfigWriteError(`"${key}" must be >= ${spec.min}`);
    }
    if (spec.integer && !Number.isInteger(value)) {
      throw new ConfigWriteError(`"${key}" must be a whole number`);
    }
    if (spec.moreThan !== undefined && !(value > spec.moreThan)) {
      throw new ConfigWriteError(`"${key}" must be > ${spec.moreThan}`);
    }
    const hardMax = spec.maxFn ? spec.maxFn() : spec.hardMax;
    if (hardMax !== undefined && value > hardMax) {
      throw new ConfigWriteError(`"${key}" must be <= ${hardMax}`);
    }
  }
}

/**
 * Merge a flat {"a.b": value} patch into state/config.json and drop the cache so the very next
 * getConfig() reflects it. Writes only whitelisted keys, and validates every key BEFORE writing
 * any of them, so a bad patch changes nothing.
 */
export function patchConfigOverride(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length === 0) {
    throw new ConfigWriteError('expected a non-empty object of setting keys');
  }
  for (const [key, value] of Object.entries(patch)) validateOne(key, value);

  const override = readJsonIfExists(CONFIG_OVERRIDE_PATH);
  for (const [key, value] of Object.entries(patch)) {
    const parts = key.split('.');
    let node = override;
    for (const part of parts.slice(0, -1)) {
      if (!isPlainObject(node[part])) node[part] = {};
      node = node[part];
    }
    node[parts.at(-1)] = value;
  }
  writeJsonAtomic(CONFIG_OVERRIDE_PATH, override);
  resetConfigCache();
  return describeSettings(getConfig());
}

export { deepMerge };

/**
 * Which provider RUNS evaluations: the provider of the `agent` job, as a canonical registry id
 * (a legacy 'api' reads as 'anthropic'). Not a separate setting. Legacy values stay readable in
 * stored config but are never returned here, so a new run is never stamped with one.
 */
export function evaluationHarness(config = getConfig()) {
  return resolveJob('agent', config).provider;
}
