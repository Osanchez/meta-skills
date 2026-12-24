/**
 * eval-queue.mjs (routes) — the web face of the Tier-3 measurement queue.
 *
 * Same cost-gate shape as the single-run tier3 route: the first POST to /start (no `confirmed`)
 * returns the warning as data the UI is forced to render, and spends nothing; only a second POST
 * echoing `confirmed: true` actually starts the loop. Adding entries is unrestricted because adding
 * cannot spend — the queue never starts itself.
 *
 * The warning carries no predicted total. It used to open with "estimated ~$486 total", derived
 * from a flat $2.25/trial measured on one model and applied to whichever model and harness the
 * reader had actually configured. What it quantifies now is what is knowable before a run: how many
 * runs, how many agent invocations, what this work has MEASURABLY cost before (`run-cost.mjs`,
 * per skill, from the eval log), and — via `pendingWork` — how much of the batch will report no
 * dollar figure at all.
 *
 * The `budgetUsd` cap this route used to require is gone; see the header of lib/eval-queue.mjs for
 * why. The confirm step remains, because the confirm step was always the real gate.
 */

import { HttpError, sendJson, readJsonBody } from '../http-util.mjs';
import { skillDir } from '../../lib/skill-locator.mjs';
import {
  loadQueue, addEntries, removeEntry, cancelQueue, startQueue, spentUsd, queueLoopActive,
  pendingWork, invocationsFor,
} from '../../lib/eval-queue.mjs';
import { costPerRun } from '../../lib/run-cost.mjs';
import { HARNESSES } from '../../bench/lib/eval-harness.mjs';
import { getConfig } from '../../lib/config.mjs';
import { assertWithinBudget, BudgetExceededError } from '../../lib/usage.mjs';
import { BLOCKED_MESSAGES, resolveRunner } from '../../lib/providers/runner.mjs';

/** 409 while the program on this Mac is selected: skill tests need an API key. Queued entries stay queued. */
export function refuseWithoutApi() {
  const { kind, reason } = resolveRunner('agent', getConfig());
  if (kind === 'blocked') throw new HttpError(409, BLOCKED_MESSAGES[reason], { code: reason });
}

/**
 * Where a draining queue reports to. Shared with the tier3 route, which is the other door onto
 * `startQueue`, so both stream the same three things: queue transitions on the global `events`
 * topic, and the in-flight run's log lines and step progress on that run's own topic (the same
 * `/api/runs/:id/stream` a scheduled job already uses). The run record on disk carries the same
 * progress, so a page that opens mid-run reads it from `/api/runs/:id` and needs no replay.
 */
export function queueEventSinks(sseHub) {
  return {
    onEvent: (event, data) => sseHub?.publish('events', event, data),
    onLog: (runId, line) => sseHub?.publish(runId, 'log', { line }),
    onProgress: (runId, progress) => {
      sseHub?.publish(runId, 'progress', progress);
      sseHub?.publish('events', 'run-progress', {
        runId, stage: progress.stage, completed: progress.completed, planned: progress.planned,
      });
    },
  };
}

export function registerEvalQueueRoutes(router, { sseHub }) {
  router.get('/api/eval-queue', async (req, res) => {
    const queue = loadQueue();
    sendJson(res, 200, {
      queue,
      spentUsd: spentUsd(queue),
      running: queueLoopActive(),
      // How much of the queued work will report a dollar figure, so an unpriced run cannot read as
      // a cheap one.
      pendingWork: pendingWork(queue),
    });
  });

  router.post('/api/eval-queue/add', async (req, res) => {
    refuseWithoutApi();
    const body = await readJsonBody(req);
    const skills = Array.isArray(body?.skills) ? body.skills : [];
    if (!skills.length) throw new HttpError(400, 'skills[] is required');
    for (const s of skills) {
      if (!skillDir(s)) throw new HttpError(404, `no such skill: ${s}`);
    }
    const harness = body?.harness ?? null;
    if (harness && !HARNESSES.includes(harness)) {
      throw new HttpError(400, `unknown harness "${harness}". Expected one of: ${HARNESSES.join(', ')}`);
    }
    const { queue, added } = addEntries({ skills, runs: body?.runs, harness });
    sendJson(res, 200, { queue, added: added.length, spentUsd: spentUsd(queue) });
  });

  router.post('/api/eval-queue/start', async (req, res) => {
    refuseWithoutApi();
    const body = await readJsonBody(req);
    const queue = loadQueue();
    const pending = queue.entries.filter((e) => e.status === 'queued');
    if (!pending.length) throw new HttpError(400, 'nothing queued');
    if (queueLoopActive()) throw new HttpError(409, 'queue is already running');

    const work = pendingWork(queue);
    const spent = spentUsd(queue);

    if (!body?.confirmed) {
      // Everything here is a COUNT or a MEASUREMENT. No sentence predicts a price the log has not
      // already seen: the projection below is arithmetic on measured per-trial cost and is labelled
      // as a projection wherever it renders.
      const limits = [
        'Nothing stops this queue on spend. It runs until the work is done or you halt it from the '
        + 'Dashboard, which takes effect after the entry currently running.',
      ];
      if (work.unpricedRuns) {
        limits.push(`${work.unpricedRuns} of these run(s) are on `
          + `${work.unpricedHarnesses.join(', ')}, which report no dollar cost, so they will show as `
          + `unpriced and contribute nothing to the measured figures.`);
      }
      // One projection for the whole batch, built per entry from each skill's OWN history — a
      // single library mean across a mixed batch would be a worse number than the parts.
      const perEntry = pending.map((e) => {
        const c = costPerRun({ skill: e.skill, kind: e.kind });
        return { ...e, cost: c, projectedUsd: c.costPerRunUsd == null ? null : c.costPerRunUsd * invocationsFor(e.runs) };
      });
      const projectable = perEntry.filter((e) => e.projectedUsd != null);
      sendJson(res, 200, {
        confirmed: false,
        pending: pending.length,
        spentUsd: spent,
        pendingWork: work,
        projection: {
          // Only the entries a measured figure exists for. A batch where half the skills have never
          // been priced projects HALF a total, and says how many it left out rather than padding it
          // with other skills' costs — which, across a corpus spanning $0.13 to $5.32 a trial, would
          // make the total look precise while being about the wrong skills.
          projectedUsd: projectable.length ? projectable.reduce((a, e) => a + e.projectedUsd, 0) : null,
          fromEntries: projectable.length,
          ofEntries: pending.length,
        },
        warning: `This starts ${pending.length} Tier-3 run(s), one at a time, for `
          + `${work.invocations} live agent run(s) in total. Any estimate below is based on what past runs `
          + `of the same skills cost. It is a rough guide, and the real cost is not `
          + `known until they have run.`,
        limits,
      });
      return;
    }

    // Monthly cap: planned spend is the same projection the confirm step shows (null = never
    // measured, planned as 0). Refused before anything starts.
    const plannedUsd = pending.reduce((a, e) => {
      const c = costPerRun({ skill: e.skill, kind: e.kind });
      return a + (c.costPerRunUsd == null ? 0 : c.costPerRunUsd * invocationsFor(e.runs));
    }, 0);
    try {
      assertWithinBudget(getConfig(), { plannedUsd });
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        throw new HttpError(402, err.message, { code: err.code, spentUsd: err.spentUsd, plannedUsd: err.plannedUsd, capUsd: err.capUsd });
      }
      throw err;
    }

    // Fire-and-return: the loop runs for minutes-to-hours. Progress lands in the queue file (polled
    // by the UI) and on the shared SSE events channel.
    startQueue({ confirmed: true, ...queueEventSinks(sseHub) }).catch((err) => {
      sseHub?.publish('events', 'queue-updated', { status: 'failed', error: err.message });
    });

    sendJson(res, 202, { started: true, pending: pending.length, pendingWork: work });
  });

  router.post('/api/eval-queue/cancel', async (req, res) => {
    sendJson(res, 200, { queue: cancelQueue() });
  });

  router.delete('/api/eval-queue/entry/:id', async (req, res, { params }) => {
    try {
      sendJson(res, 200, { queue: removeEntry(params.id) });
    } catch (err) {
      throw new HttpError(err.message.includes('no such') ? 404 : 409, err.message);
    }
  });
}
