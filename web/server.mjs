#!/usr/bin/env node
/**
 * server.mjs — entrypoint. Binds a plain node:http server: /api/* through the router, health
 * check, SSE, everything else falls through to the static frontend (with SPA fallback).
 * No framework, no build step — this file + the route modules + static/ are the whole app.
 */

import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRouter } from './router.mjs';
import { existsSync } from 'node:fs';
import { createStaticHandler } from './static.mjs';
import { sendJson, isAllowedHost, isAuthorized, writeRefusal } from './http-util.mjs';
import { SseHub } from './sse.mjs';
import { getConfig } from '../lib/config.mjs';
import { logger, configureLogging, APP_LOG_PATH } from '../lib/log.mjs';
import { registerHealthRoutes } from './routes/health.mjs';
import { registerMetricsRoutes } from './routes/metrics.mjs';
import { registerCandidateRoutes } from './routes/candidates.mjs';
import { registerScheduleRoutes } from './routes/schedules.mjs';
import { registerRunRoutes } from './routes/runs.mjs';
import { registerSettingsRoutes } from './routes/settings.mjs';
import { registerSkillRoutes } from './routes/skills.mjs';
import { registerProposalRoutes } from './routes/proposals.mjs';
import { registerModRoutes } from './routes/mods.mjs';
import { registerWorkflowRoutes } from './routes/workflows.mjs';
import { registerInstallRoutes } from './routes/installs.mjs';
import { registerExportRoutes } from './routes/exports.mjs';
import { registerRepoRoutes } from './routes/repos.mjs';
import { registerMcpRoutes } from './routes/mcps.mjs';
import { registerEvalRoutes } from './routes/evals.mjs';
import { registerTier3Routes } from './routes/tier3.mjs';
import { registerClaimRoutes } from './routes/claims.mjs';
import { registerEvalQueueRoutes } from './routes/eval-queue.mjs';
import { registerProviderRoutes } from './routes/providers.mjs';
import { registerCaptureRoutes } from './routes/capture.mjs';
import { registerAtlasRoutes } from './routes/atlas.mjs';
import { registerDashboardRoutes } from './routes/dashboard.mjs';
import { registerTableLayoutRoutes } from './routes/table-layouts.mjs';
import { createSchedulerSupervisor } from '../lib/scheduler.mjs';
import { startHelperHeartbeat } from '../lib/providers/local-cli.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// The frontend is the built React app in web/dist. It is a build artifact (gitignored), so on a
// fresh checkout it may not exist yet; serve.sh builds it before starting the service, and if it
// is still missing we serve a clear "build me" page rather than a broken 404.
const DIST_DIR = join(__dirname, 'dist');
const FRONTEND_BUILT = existsSync(join(DIST_DIR, 'index.html'));
const NOT_BUILT_PAGE = `<!doctype html><meta charset=utf-8><title>MetaSkills — build the UI</title>`
  + `<body style="font:15px/1.6 system-ui;max-width:38rem;margin:12vh auto;padding:0 1.5rem;color:#e6edf3;background:#0d1117">`
  + `<h1 style="font-weight:600">Frontend not built</h1>`
  + `<p>The React UI has not been built yet. Run:</p>`
  + `<pre style="background:#161b22;padding:1rem;border-radius:8px;overflow:auto">npm run ms:ui:install\nnpm run ms:ui:build</pre>`
  + `<p>then reload. The API is already running — only the static bundle is missing.</p></body>`;

export function createApp(config = getConfig(), { supervisor = null } = {}) {
  const router = createRouter();
  const sseHub = new SseHub();
  const staticHandler = FRONTEND_BUILT ? createStaticHandler(DIST_DIR) : null;
  const authToken = process.env.METASKILLS_AUTH_TOKEN || null;

  registerHealthRoutes(router, { supervisor });
  registerMetricsRoutes(router);
  registerDashboardRoutes(router);
  registerTableLayoutRoutes(router);
  registerEvalRoutes(router);
  registerClaimRoutes(router);
  registerCandidateRoutes(router, { sseHub });
  registerScheduleRoutes(router, { sseHub });
  registerRunRoutes(router, { sseHub });
  registerSettingsRoutes(router, { supervisor });
  registerSkillRoutes(router);
  registerProposalRoutes(router, { sseHub });
  registerModRoutes(router);
  registerWorkflowRoutes(router);
  registerInstallRoutes(router);
  registerExportRoutes(router);
  registerRepoRoutes(router);
  registerMcpRoutes(router);
  registerTier3Routes(router, { sseHub });
  registerEvalQueueRoutes(router, { sseHub });
  registerAtlasRoutes(router);
  registerProviderRoutes(router);
  registerCaptureRoutes(router, { sseHub });

  const server = createServer(async (req, res) => {
    const hostOk = isAllowedHost(req.headers.host);
    if (!hostOk) {
      sendJson(res, 400, { error: 'Host header not allowed — this server only accepts loopback requests' });
      return;
    }

    const refusal = writeRefusal(req);
    if (refusal) {
      sendJson(res, refusal.status, { error: refusal.error });
      return;
    }

    const isApi = req.url.startsWith('/api/');
    if (isApi && !isAuthorized(req, authToken)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    if (isApi) {
      const handled = await router.handle(req, res);
      if (!handled) sendJson(res, 404, { error: 'not found' });
      return;
    }

    if (staticHandler) { staticHandler(req, res); return; }
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(NOT_BUILT_PAGE);
  });

  return { server, sseHub };
}

/** Create the app and start listening. Used by both the direct CLI entrypoint below and
 *  cli.mjs's `serve` verb (which imports this module rather than spawning a subprocess). */
export function start(config = getConfig()) {
  // The tick loop lives with the server process, and sync() honours scheduler.enabled — so a
  // scheduler left off simply never starts, and toggling it in Settings starts it without a
  // restart. Before this, startScheduler() had no caller and no schedule ever fired.
  // Configure logging before anything else can emit — a start-up failure is exactly the event most
  // worth having on disk, and it happens before any request exists to carry it.
  configureLogging(config);
  const supervisor = createSchedulerSupervisor();
  const { server, sseHub } = createApp(config, { supervisor });
  const port = Number(process.env.METASKILLS_PORT) || config.web.port;
  const host = config.web.bindHost || '127.0.0.1';

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const running = supervisor.sync();
      // The helper on the Mac exits by itself when nothing asks for it, so ask while the hub runs.
      server.once('close', startHelperHeartbeat());
      console.log(`meta-skills command center: http://${host}:${port}/`);
      console.log(running
        ? `scheduler: running (tick every ${config.scheduler.tickIntervalSeconds || 60}s)`
        : 'scheduler: off (enable it in Settings — schedules are inert until then)');
      console.log(`log: ${APP_LOG_PATH}`);
      logger.info('server.started', {
        url: `http://${host}:${port}/`,
        schedulerRunning: running,
        tickIntervalSeconds: config.scheduler.tickIntervalSeconds || 60,
        pid: process.pid,
      });
      resolve({ server, sseHub, port, host, supervisor });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start();
}
