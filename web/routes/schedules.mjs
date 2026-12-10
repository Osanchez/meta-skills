import { HttpError, sendJson, readJsonBody } from '../http-util.mjs';
import { loadSchedules, updateSchedule, runJob, newRunId, JOB_HANDLERS, JOB_DESCRIPTIONS, PIPELINE, PIPELINE_STAGES } from '../../lib/scheduler.mjs';

const JOB_NAMES = new Set(Object.keys(JOB_HANDLERS));

export function registerScheduleRoutes(router, { sseHub }) {
  router.get('/api/schedules', async (req, res) => {
    // Descriptions ride along with the schedules so the UI never has to keep its own copy of what a
    // job does — one source, beside the handlers.
    sendJson(res, 200, { schedules: loadSchedules(), descriptions: JOB_DESCRIPTIONS, pipeline: PIPELINE, stages: PIPELINE_STAGES });
  });

  router.patch('/api/schedules/:job', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    try {
      const updated = updateSchedule(params.job, body);
      sendJson(res, 200, { job: params.job, schedule: updated });
    } catch (err) {
      throw new HttpError(404, err.message);
    }
  });

  router.post('/api/schedules/:job/run', async (req, res, { params }) => {
    if (!JOB_NAMES.has(params.job)) throw new HttpError(404, `unknown job: ${params.job}`);

    // Generate the runId up front so it can be handed back BEFORE the job finishes — the
    // client subscribes to /api/runs/:runId/stream using this id while the job is still running.
    const runId = newRunId(params.job);

    runJob(params.job, {
      runId,
      trigger: 'manual',
      onLog: (id, line) => sseHub?.publish(id, 'log', { line }),
    }).then((record) => {
      sseHub?.publish(runId, 'done', { status: record.status });
      sseHub?.publish('events', 'run-finished', { runId, job: params.job, status: record.status });
    }).catch((err) => {
      sseHub?.publish(runId, 'done', { status: 'failed', error: err.message });
    });

    sendJson(res, 202, { job: params.job, runId, status: 'started' });
  });
}
