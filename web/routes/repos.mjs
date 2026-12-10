/**
 * routes/repos.mjs — where each repo lives on this machine, for the Settings page.
 *
 * Resolution and every write go through scripts/ai/repo-settings.mjs: a location is stored in the
 * personal env file the CLI and the context MCP daemon both read, and a repo added here is a personal
 * install target in .ai-shared/personal/repos.added.json. Paths only — no file contents are served.
 */

import {
  repoLocations, setRepoPath, clearRepoPath, addRepo, removeRepo, browseDirs, RepoSettingsError,
} from '../../tooling/repo-settings.mjs';
import { recordAudit } from '../../lib/audit.mjs';
import { sendJson, readJsonBody, HttpError } from '../http-util.mjs';

function toHttp(fn) {
  try { return fn(); } catch (err) {
    if (err instanceof RepoSettingsError) throw new HttpError(err.status, err.message);
    throw err;
  }
}

/** `opts` is a test seam ({ root, home, env }); production passes nothing. */
export function registerRepoRoutes(router, { opts = {} } = {}) {
  router.get('/api/repos', async (req, res) => {
    sendJson(res, 200, { repos: repoLocations(opts), envFile: '.ai-shared/personal/repo-roots.env' });
  });

  router.get('/api/repos/browse', async (req, res, { query }) => {
    sendJson(res, 200, toHttp(() => browseDirs(query.path || '', opts)));
  });

  // body: { key, path } — a repo not in repos.yaml, for this person only.
  router.post('/api/repos', async (req, res) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const out = toHttp(() => addRepo({ key: body?.key, path: body?.path }, opts));
    recordAudit('repo-added', { key: out.key, path: out.path });
    sendJson(res, 200, out);
  });

  // body: { path }
  router.put('/api/repos/:key', async (req, res, { params }) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const out = toHttp(() => setRepoPath(params.key, body?.path, opts));
    recordAudit('repo-location-set', { key: out.key, path: out.path });
    sendJson(res, 200, out);
  });

  // A registry repo goes back to its shared default; an added repo is removed from the list.
  router.delete('/api/repos/:key', async (req, res, { params, query }) => {
    const out = toHttp(() => (query.mode === 'reset' ? clearRepoPath(params.key, opts) : removeRepo(params.key, opts)));
    recordAudit(query.mode === 'reset' ? 'repo-location-reset' : 'repo-removed', { key: params.key });
    sendJson(res, 200, out);
  });
}
