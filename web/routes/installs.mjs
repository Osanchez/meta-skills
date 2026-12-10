/**
 * routes/installs.mjs — install, uninstall and update this repo's skills, mods and Kiro workflows
 * on this machine, per harness.
 *
 * Unlike the browse routes, these WRITE — but only installed copies, never the canonical source.
 * Every action goes through scripts/ai/installs-lib.mjs, the same code `npm run ai:installs`,
 * ai:setup and ai:sync use, so the hub cannot install something the CLI would not recognise.
 *
 * Writes share one lock with the `install-update` scheduler job, so a click and the auto-update
 * cannot copy over each other; a click while it is held gets 409 rather than waiting.
 */

import {
  SKILL_HARNESSES, INSTALL_KINDS, InstallError, statusOf, applyInstall, updateInstalls, skillInstallSummary, claudeCli,
} from '../../tooling/installs-lib.mjs';
import { installRepos } from '../../tooling/repo-settings.mjs';
import { loadMachineEnv } from '../../tooling/machine-env.mjs';
import { resolveClaudeBinary } from '../../lib/claude-code.mjs';
import { resetInstallCache } from '../../lib/mod-scan.mjs';
import { acquireLock, LockHeldError } from '../../lib/locks.mjs';
import { recordAudit } from '../../lib/audit.mjs';
import { sendJson, readJsonBody, HttpError } from '../http-util.mjs';

export const INSTALL_LOCK = 'install-update';

// The same METASKILLS_REPO_ROOT_* overrides ai:sync reads, so a workflow's targets are the repos sync
// would see on this machine.
loadMachineEnv();

/** What every action needs: the repos a workflow can go into, and the claude CLI for mods. */
export function installContext() {
  const binary = resolveClaudeBinary();
  return {
    // Read fresh on every call, so a location changed in Settings applies to the next click.
    repos: async () => installRepos(),
    cli: (args) => claudeCli(args, { binary }),
  };
}

function toHttp(err) {
  if (err instanceof InstallError) return new HttpError(err.status, err.message);
  return err;
}

function withLock(fn) {
  let lock;
  try { lock = acquireLock(INSTALL_LOCK); } catch (err) {
    if (err instanceof LockHeldError) throw new HttpError(409, 'An install or update is already running. Try again in a moment.');
    throw err;
  }
  return Promise.resolve().then(fn).finally(() => lock.release());
}

/** Run the auto-update once. Shared by the route and the scheduler job. */
export async function runInstallUpdate(ctx = installContext()) {
  const result = await updateInstalls({ ...ctx, repos: await ctx.repos() });
  resetInstallCache();
  return result;
}

/** `ctx` is a test seam: { repos(), cli(args), home?, skillsSrc?, workflowsSrc?, modsSrc? }. */
export function registerInstallRoutes(router, { ctx = installContext() } = {}) {
  const opts = async () => ({ ...ctx, repos: await ctx.repos() });

  router.get('/api/installs/harnesses', async (req, res) => {
    sendJson(res, 200, { skills: SKILL_HARNESSES.map(({ id, label, dir }) => ({ id, label, dir: `~/${dir}` })) });
  });

  /** Which harnesses each skill is in — what the list view's Installed / Not installed tabs read. */
  router.get('/api/installs/skills', async (req, res) => {
    sendJson(res, 200, { skills: await skillInstallSummary(await opts()) });
  });

  router.get('/api/installs/:kind/:name', async (req, res, { params }) => {
    if (!INSTALL_KINDS.includes(params.kind)) throw new HttpError(404, `unknown kind: ${params.kind}`);
    try {
      sendJson(res, 200, await statusOf(params.kind, params.name, await opts()));
    } catch (err) { throw toHttp(err); }
  });

  // body: { action: 'install' | 'uninstall', targets: 'all' | [id, ...] }
  router.post('/api/installs/:kind/:name', async (req, res, { params }) => {
    if (!INSTALL_KINDS.includes(params.kind)) throw new HttpError(404, `unknown kind: ${params.kind}`);
    const body = await readJsonBody(req).catch(() => null);
    const action = body?.action;
    const targets = body?.targets === 'all' ? 'all' : Array.isArray(body?.targets) ? body.targets.map(String) : null;
    if (!['install', 'uninstall'].includes(action)) throw new HttpError(400, 'action must be "install" or "uninstall"');
    if (!targets || (Array.isArray(targets) && targets.length === 0)) throw new HttpError(400, 'targets must be "all" or a non-empty list of target ids');
    const out = await withLock(async () => {
      try {
        return await applyInstall(params.kind, params.name, action, targets, await opts());
      } catch (err) { throw toHttp(err); }
    });
    if (params.kind === 'mod') resetInstallCache();
    recordAudit(`install-${action}`, { kind: params.kind, name: params.name, targets, results: out.results });
    sendJson(res, 200, out);
  });

  router.post('/api/installs/update', async (req, res) => {
    const out = await withLock(() => runInstallUpdate(ctx));
    if (out.changes.length || out.errors.length) recordAudit('install-update', { trigger: 'manual', changes: out.changes, errors: out.errors });
    sendJson(res, 200, out);
  });
}
