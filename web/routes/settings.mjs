/**
 * routes/settings.mjs — read and write the operational switches the UI owns.
 *
 * Three of them used to be reachable only by hand-editing files, even though lib/config.mjs has
 * always documented state/config.json as "UI-editable overrides". Writes go through
 * patchConfigOverride (whitelisted + validated), which resets the config cache, so the change
 * takes effect on the next request rather than at the next restart.
 *
 * Capture is not a setting at all any more: installing the hooks IS the opt-in, so this only
 * reports whether they are installed. Likewise there is no authoring or scheduler switch — a job
 * runs iff its own schedule is enabled — and no delivery mode, since every skill takes the same
 * route (branch pushed during authoring, PR opened at review).
 */

import { sendJson, readJsonBody } from '../http-util.mjs';
import { getConfig, describeSettings, patchConfigOverride, ConfigWriteError, SETTABLE_SETTINGS } from '../../lib/config.mjs';
import { captureStatus } from '../../hooks/install-hooks.mjs';
import { recordAudit } from '../../lib/audit.mjs';
import { describeSecrets, patchSecrets, SecretWriteError } from '../../lib/secrets.mjs';
import { summarizeUsage } from '../../lib/usage.mjs';
import { authoringRepoAccess } from '../../lib/repo-access.mjs';
import { evaluationHarness } from '../../lib/config.mjs';
import { PROVIDERS, EFFORT_LEVELS, modelsFor, resolveJob } from '../../lib/providers/registry.mjs';
import { collectVersions } from '../../lib/versions.mjs';
import { describeWorkspaceRoot, setWorkspaceRoot, WorkspaceRootError } from '../../tooling/workspace-root.mjs';
import { describeLibraryRoot, setLibraryRoot, LibraryRootError } from '../../lib/library-root.mjs';


async function payload(supervisor) {
  const config = getConfig();
  return {
    settings: describeSettings(config),
    capture: { installed: captureStatus().enabled },
    provider: {
      // The canonical registry id of the author job, never a stored legacy value like 'api'.
      current: resolveJob('author', config).provider,
      options: SETTABLE_SETTINGS['authoring.provider'].values,
    },
    harnesses: describeHarnesses(config),
    workspaceRoot: describeWorkspaceRoot(),
    libraryRoot: describeLibraryRoot(),
    // Each harness's monthly budget and this month's spend against it, in that harness's unit.
    budgets: summarizeUsage({ period: 'month' }).budgets,
    // The combined dollar cap across the API and Claude Code (budgets.totalMonthlyUsd); shown read-only.
    budgetTotalMonthlyUsd: Number(config.budgets?.totalMonthlyUsd) || 0,
    // Evaluation uses the SAME harness selection as authoring — one Harness/Model/Effort card.
    evaluation: { harness: evaluationHarness(config), inheritsAuthoring: true },
    // What the authoring model can READ. Resolved live, so a repo that has been moved shows up as
    // missing with the path that was configured — the "aware of the locations in case they move"
    // half of this feature, surfaced rather than left to fail silently at author time.
    repoAccess: (() => {
      const a = authoringRepoAccess(config);
      return {
        enabled: a.enabled,
        supported: a.supported,
        provider: a.provider,
        reason: a.reason,
        available: a.available,
        missing: a.missing,
      };
    })(),
    // Presence/expiry/last-4 only — describeSecrets never returns a value.
    secrets: describeSecrets(),
    // Configured vs actually looping: with the supervisor absent (tests constructing the app
    // directly) we can only report the config value, so say so rather than implying a live loop.
    scheduler: { running: supervisor ? supervisor.running : null },
  };
}

/**
 * Every provider with its model and effort options, from the registry — nothing is discovered by
 * running a CLI. `available` is whether the provider's API key is set (presence only). `selected`
 * is what the author job resolves to when it uses that provider.
 */
function describeHarnesses(config) {
  const author = resolveJob('author', config);
  const out = [];
  for (const p of Object.values(PROVIDERS)) {
    out.push({
      id: p.id,
      label: p.label,
      needsToken: true,
      keyEnv: p.keyEnv,
      modelSource: 'static',
      modelOrigin: 'the provider registry (a fixed list, not fetched)',
      modelError: null,
      efforts: EFFORT_LEVELS,
      models: modelsFor(p.id, config).map((m) => ({ id: m.id, label: m.label, group: p.label, hint: m.id })),
      selected: author.provider === p.id ? { model: author.model ?? '', effort: author.effort ?? '' } : { model: '', effort: '' },
      available: Boolean(process.env[p.keyEnv]),
    });
  }
  return out;
}

export function registerSettingsRoutes(router, { supervisor } = {}) {
  router.get('/api/settings', async (req, res, { query }) => sendJson(res, 200, await payload(supervisor)));

  /** What is installed and which version: this app, its runtime, every harness. */
  router.get('/api/versions', async (req, res, { query }) => sendJson(res, 200, await collectVersions({ fresh: query.fresh === '1' })));

  /** The root folder: where repos are looked for and where "every project" skill installs go. */
  router.get('/api/workspace-root', async (req, res) => sendJson(res, 200, describeWorkspaceRoot()));
  router.put('/api/workspace-root', async (req, res) => {
    const body = await readJsonBody(req).catch(() => ({}));
    try {
      const out = setWorkspaceRoot(body?.root);
      recordAudit('workspace-root-set', { root: out.stored });
      sendJson(res, 200, out);
    } catch (err) {
      if (err instanceof WorkspaceRootError) { sendJson(res, err.status, { error: err.message }); return; }
      throw err;
    }
  });

  /** The skill library: the git repo whose .ai-shared/ the hub reads and commits approved skills to.
   *  Saved here, applied on the next start (every path derives from it). */
  router.get('/api/library-root', async (req, res) => sendJson(res, 200, describeLibraryRoot()));
  router.put('/api/library-root', async (req, res) => {
    const body = await readJsonBody(req).catch(() => ({}));
    try {
      const out = setLibraryRoot(body?.root, { init: body?.init === true });
      recordAudit('library-root-set', { root: out.stored, init: body?.init === true });
      sendJson(res, 200, out);
    } catch (err) {
      if (err instanceof LibraryRootError) { sendJson(res, err.status, { error: err.message }); return; }
      throw err;
    }
  });

  router.get('/api/usage', async (req, res, { query }) => {
    const windowDays = Number(query.window?.replace('d', '')) || 30;
    sendJson(res, 200, summarizeUsage({ windowDays, period: query.period, provider: query.provider }));
  });

  /**
   * Secrets are a separate endpoint from /api/settings on purpose: a different store (.env, not
   * state/config.json), a different write path, and a strict no-read-back rule. Keeping them out
   * of the general settings patch makes it impossible for a future settings key to accidentally
   * inherit secret handling, or vice versa.
   *
   * No CSRF token: this is a JSON PATCH, so a cross-origin page needs a CORS preflight first, and
   * the server never grants one. A web page therefore cannot set or clear a key from another origin.
   */
  router.patch('/api/secrets', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'expected an object of secret keys' });
      return;
    }
    try {
      const secrets = patchSecrets(body);
      // Key names only. The value must never reach the audit log.
      recordAudit('secrets-changed', { keys: Object.keys(body) });
      sendJson(res, 200, { secrets });
    } catch (err) {
      if (err instanceof SecretWriteError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      throw err;
    }
  });

  router.patch('/api/settings', async (req, res) => {
    const body = await readJsonBody(req);
    const patch = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : null;
    if (!patch || Object.keys(patch).length === 0) {
      sendJson(res, 400, { error: 'expected a non-empty object of setting keys' });
      return;
    }

    try {
      if (Object.keys(patch).length > 0) patchConfigOverride(patch);
    } catch (err) {
      if (err instanceof ConfigWriteError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      throw err;
    }

    // Start or stop the tick loop to match what was just written, so toggling the scheduler
    // takes effect now instead of at the next restart.
    if (supervisor) supervisor.sync();

    recordAudit('settings-changed', { keys: Object.keys(patch) });
    sendJson(res, 200, await payload(supervisor));
  });
}
