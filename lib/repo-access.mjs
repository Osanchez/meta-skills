/**
 * repo-access.mjs — deciding which source repos authoring may read, and being honest about the ones
 * that have moved. Exploration (lib/explore.mjs) reads them with read-only tools when
 * authoring.explore.enabled and the explorer model can use tools; the older text below describes the
 * design it had under the retired local CLI harnesses.
 *
 * Skill authoring is otherwise blind: the model sees only the captured transcript (see the header of
 * lib/prompt.mjs). When authoring runs on a LOCAL CLI harness — claude-code or kiro-cli — it can be
 * given read-only access to the actual repositories, so a drafted constraint ("this field is
 * encrypted", "this API silently no-ops") can be checked against the real code rather than inferred.
 *
 * A provider outside that set gets `supported: false` with a stated reason, and the author records
 * the reason rather than pretending the model saw the code.
 *
 * "Aware of the locations in case they are moved" is the whole reason this goes through
 * scripts/repo-path.mjs rather than reading repos.yaml directly: that resolver layers a machine's
 * own overrides (METASKILLS_REPO_ROOT_*, the personal MCP env, repos.local.conf) over the checked-in
 * defaults, and it distinguishes a MOVED repo (an explicit override pointing nowhere — a path
 * someone wrote, now wrong) from one that was simply never cloned. Both are reported; only the first
 * is a thing to fix.
 *
 * WHICH repos: exactly the ones on the Settings page's Repositories list that are found on this
 * machine — the shared registry plus any repo the person added there (scripts/ai/repo-settings.mjs).
 * Adding a repo to that list is the consent to read it; there is no second list to keep in step.
 *
 * EGRESS NOTE. When a CLI harness reads a file with its own tool, that file's contents reach the
 * model through the CLI's own transport, NOT through this project's egress guard (which only scans
 * the prompt body we compose). This is the same exposure a developer already accepts every time
 * they run Claude Code or Kiro against these repos, and it is why repo access is limited to
 * READ-ONLY tools and to the repos the user themselves configured — never an arbitrary path.
 */
import { basename } from 'node:path';
import { repoLocations } from '../tooling/repo-settings.mjs';
import { modelFlags, resolveJob } from './providers/registry.mjs';
import { resolveRunner } from './providers/runner.mjs';

/** The model the explorer runs on: authoring.explore.model, else the agent job's model, else the author's. */
function exploreModelFor(config, provider, explore) {
  if (explore?.model) return explore.model;
  const agent = resolveJob('agent', config);
  if (agent.provider === provider && agent.model) return agent.model;
  return config?.providers?.[provider]?.jobDefaults?.agent ?? resolveJob('author', config).model ?? null;
}

/** True when one of the sessions ran in this repo (a session's repoName is the basename of its cwd). */
function ranIn(repo, sessions) {
  const seen = new Set((sessions ?? []).map((s) => String(s?.repoName ?? '').toLowerCase()).filter((n) => n && n !== 'unknown-repo'));
  return seen.has(String(repo.name).toLowerCase()) || seen.has(basename(repo.path).toLowerCase());
}

/**
 * Which of the readable repos authoring.explore.repos selects: "sessions" (default) = the repos the
 * cluster's sessions ran in, or all of them when none match; "all"; or a list of repo keys.
 */
export function selectRepos(available, sessions, setting = 'sessions') {
  if (Array.isArray(setting)) {
    const keys = new Set(setting.map((k) => String(k).toLowerCase()));
    return available.filter((r) => keys.has(String(r.name).toLowerCase()));
  }
  if (setting === 'all') return available;
  const hit = available.filter((r) => ranIn(r, sessions));
  return hit.length ? hit : available;
}

/**
 * Whether this run may explore the repos, and which. `supported` is the spec's rule: exploration is
 * enabled (authoring.explore.enabled) AND the explorer model can use tools. `skipReason` is the code
 * (disabled | local_executable | model_no_tools) when it is not. `opts.sessions` drives the "sessions"
 * selection; `opts.readable` ({available, missing}) is a test seam for the repo list.
 */
export function authoringRepoAccess(config, opts = {}) {
  const explore = config?.authoring?.explore;
  const { kind, provider } = resolveRunner('author', config ?? {});
  if (explore?.enabled !== true) {
    return {
      enabled: false, supported: false, provider, available: [], missing: [], skipReason: 'disabled',
      reason: 'Exploring repos before drafting is turned off (authoring.explore.enabled). Drafting works from the session transcript only',
    };
  }
  if (kind !== 'api') {
    return {
      enabled: true, supported: false, provider, available: [], missing: [], skipReason: 'local_executable',
      reason: 'Reading repos needs an API key, and "Use the program on this Mac" is checked in Settings. Drafting works from the session transcript only',
    };
  }
  const model = exploreModelFor(config, provider, explore);
  if (modelFlags(provider, model, config).tools === false) {
    return {
      enabled: true, supported: false, provider, available: [], missing: [], skipReason: 'model_no_tools',
      reason: `The explorer model (${model}) cannot use tools, so repos are not read (provider: ${provider}). Drafting works from the session transcript only`,
    };
  }
  const { available, missing } = opts.readable ?? readableRepos();
  return { enabled: true, supported: true, provider, available: selectRepos(available, opts.sessions, explore.repos ?? 'sessions'), missing, skipReason: null, reason: null };
}

/**
 * The Repositories list as authoring sees it: found repos are readable, the rest are reported —
 * `moved` when a stated path is gone (a thing to fix), `not-checked-out` when nothing was found.
 * `opts` is a test seam ({ root, home, env }).
 */
export function readableRepos(opts = {}) {
  const available = [];
  const missing = [];
  for (const r of repoLocations(opts)) {
    if (r.status === 'found') available.push({ name: r.key, path: r.path, source: r.source });
    else if (r.status === 'moved') missing.push({ name: r.key, reason: 'moved', configuredPath: r.path, source: r.source });
    else missing.push({ name: r.key, reason: 'not-checked-out' });
  }
  return { available, missing };
}

/**
 * The prompt block that TELLS the model it may read these repos and where they are. Rendered into
 * the composed prompt by the provider (never the shared builder — only the local harnesses get it),
 * and only listing repos that actually resolve, so the model is never pointed at a path that a move
 * has invalidated.
 */
export function repoAccessPromptBlock(available) {
  if (!available?.length) return '';
  const lines = available.map((r) => `- ${r.name}: ${r.path}`).join('\n');
  return `## Source repositories you may READ (read-only)

You have read-only tools (file read, glob, grep) scoped to these checked-out repositories. Use them
to VERIFY a claim before you write it — confirm a field is encrypted, an env var is required before
an import, an API returns the shape you think — rather than inferring it from the transcript alone.
Do not attempt to modify anything; only read. If a detail you need is not in these repos, say so in
the rationale rather than guessing.

${lines}`;
}
