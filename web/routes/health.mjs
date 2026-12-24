import { sendJson } from '../http-util.mjs';
import { getConfig } from '../../lib/config.mjs';
import { PROVIDERS } from '../../lib/providers/registry.mjs';
import { resolveRunner } from '../../lib/providers/runner.mjs';
import { captureHealth } from './capture.mjs';

export function registerHealthRoutes(router, { supervisor = null } = {}) {
  router.get('/api/health', async (req, res) => {
    // Read config per request, not once at startup: a Settings write resets the config cache, and
    // a header that kept reporting boot-time values is exactly what made the authoring toggle
    // look broken.
    const config = getConfig();
    // Set or unset only. A key itself is never read into a response.
    const keySet = Object.fromEntries(Object.values(PROVIDERS).map((p) => [p.id, Boolean(process.env[p.keyEnv])]));
    const { kind, provider } = resolveRunner('author', config);

    sendJson(res, 200, {
      ok: true,
      // enabled = a folder records and there is an agent to read. The hooks are optional and separate.
      capture: await captureHealth(),
      authoring: {
        // No enabled flag — the `author` schedule is the switch. What the header needs is whether
        // authoring CAN run: whether the provider the author job resolves to has its key set. For the
        // program on this Mac that is null, not known here: only the helper can say, and this route
        // must not wait for it. GET /api/local-runner asks it.
        runner: kind,
        provider,
        keySet,
        canRun: kind === 'local' ? null : keySet[provider] === true,
      },
      // The sandbox mode Tier-3 agent runs record (config evaluation.sandbox).
      sandbox: config.evaluation?.sandbox ?? 'basic',
      // enabled = what's configured; running = whether the tick loop is actually live. They can
      // differ (a config edit made outside this process), and the header shows the honest one.
      scheduler: { enabled: config.scheduler.enabled, running: supervisor ? supervisor.running : null },
      delivery: { ghTokenConfigured: Boolean(config.delivery.ghToken) },
    });
  });
}
