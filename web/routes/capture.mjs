/**
 * routes/capture.mjs — which folders record sessions, what was found in them, and a scan on demand.
 *
 * Everything served comes from the scanner's own report: registered folders, counts and codes. A
 * session that matched no folder appears only as a number, never as a path, an id or a directory.
 */

import { captureStatus } from '../../hooks/install-hooks.mjs';
import { recordAudit } from '../../lib/audit.mjs';
import { captureFolders, setRecording } from '../../lib/capture/folders.mjs';
import { ADAPTERS } from '../../lib/capture/registry.mjs';
import { captureStatusReport, harnessHome } from '../../lib/capture/scan.mjs';
import { getRun, inContainer, listRuns, newRunId, runJob } from '../../lib/scheduler.mjs';
import { currentBackendName } from '../../lib/session-store/index.mjs';
import { RepoSettingsError } from '../../tooling/repo-settings.mjs';
import { HttpError, readJsonBody, sendJson } from '../http-util.mjs';

const JOB = 'capture-ingest';

/** Whether the optional Claude Code hooks are installed. Null in a container: the settings it could read are not the host's. */
export const hooksInstalled = () => (inContainer() ? null : captureStatus().enabled);

/**
 * What the header light shows: can anything be recorded now? That takes a folder that records and an
 * agent the hub can read. Cheaper than the full report, because the header asks on every page.
 */
export async function captureHealth({ home = harnessHome(), adapters = ADAPTERS, ...folderOptions } = {}) {
  const hooks = { installed: hooksInstalled() };
  let folders;
  try { folders = captureFolders(folderOptions); } catch { folders = null; }
  if (!folders || folders.some((f) => f.error)) return { enabled: false, folders: 0, agents: [], error: 'settings-unreadable', hooks };
  const agents = [];
  for (const a of adapters) if (a.status === 'ready' && await a.presence(home) === 'found') agents.push(a.label);
  const recording = folders.filter((f) => f.record).length;
  return { enabled: recording > 0 && agents.length > 0, folders: recording, agents, error: null, hooks };
}

/** `opts` is a test seam ({ home, locations, denyRoots, statePath }); production passes nothing. */
export function registerCaptureRoutes(router, { sseHub = null, opts = {} } = {}) {
  router.get('/api/capture', async (req, res) => {
    // `storage` because the page says where recordings are kept, and DynamoDB is not this machine.
    sendJson(res, 200, { ...await captureStatusReport(opts), hooks: { installed: hooksInstalled() }, storage: currentBackendName() });
  });

  // body: { record: boolean }. Turning it off stops new recording; what is stored stays.
  router.put('/api/capture/folders/:key', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    let folder;
    try { folder = setRecording(params.key, body?.record, opts); } catch (err) {
      if (err instanceof RepoSettingsError) throw new HttpError(err.status, err.message);
      throw err;
    }
    recordAudit('capture-recording-set', { key: folder.key, record: body.record });
    sendJson(res, 200, folder);
  });

  // Answers at once with the run to follow. When a scan is already going, that is the run it names.
  router.post('/api/capture/scan', async (req, res) => {
    const runId = newRunId(JOB);
    runJob(JOB, { runId, trigger: 'manual', onLog: (id, line) => sseHub?.publish(id, 'log', { line }) })
      .then((r) => {
        if (r.skipped) return;
        sseHub?.publish(runId, 'done', { status: r.status });
        sseHub?.publish('events', 'run-finished', { runId, job: JOB, status: r.status });
      })
      .catch(() => sseHub?.publish(runId, 'done', { status: 'failed' }));

    // runJob writes the run's record before its first wait, so a missing one means it did not start.
    if (getRun(runId)) { sendJson(res, 202, { runId }); return; }
    const current = listRuns({ job: JOB, limit: 1 }).find((r) => r.status === 'running');
    if (!current) throw new HttpError(409, 'The scan could not start, probably because another one is running. Try again in a minute.');
    sendJson(res, 202, { runId: current.runId });
  });
}
