import { HttpError, sendJson, sendText } from '../http-util.mjs';
import { listRuns, getRun } from '../../lib/scheduler.mjs';
import { readText } from '../../lib/store.mjs';
import { runLogPath } from '../../lib/paths.mjs';

export function registerRunRoutes(router, { sseHub }) {
  router.get('/api/runs', async (req, res, { query }) => {
    const limit = Number(query.limit) || 50;
    sendJson(res, 200, { runs: listRuns({ job: query.job, limit }) });
  });

  router.get('/api/runs/:runId', async (req, res, { params }) => {
    const run = getRun(params.runId);
    if (!run) throw new HttpError(404, `run not found: ${params.runId}`);
    sendJson(res, 200, { run });
  });

  router.get('/api/runs/:runId/log', async (req, res, { params }) => {
    const text = readText(runLogPath(params.runId));
    if (text === null) throw new HttpError(404, `no log for run: ${params.runId}`);
    sendText(res, 200, text);
  });

  router.get('/api/runs/:runId/stream', async (req, res, { params }) => {
    sseHub.subscribe(params.runId, req, res);
  });

  router.post('/api/runs/:runId/cancel', async (req, res, { params }) => {
    // Honest limitation: job handlers don't check for cancellation, so there is no real
    // mid-flight stop mechanism yet — returning a fake "cancelled" status would misrepresent
    // what actually happened. Named here rather than silently omitted.
    throw new HttpError(501, 'Runs cannot be cancelled yet. The job handlers have no way to stop one.');
  });

  router.get('/api/events', async (req, res) => {
    sseHub.subscribe('events', req, res);
  });
}
