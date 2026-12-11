import { existsSync } from 'node:fs';
import { join, isAbsolute, delimiter } from 'node:path';
import { sendJson } from '../http-util.mjs';
import { captureStatus } from '../../hooks/install-hooks.mjs';
import { getConfig } from '../../lib/config.mjs';
import { resolveClaudeBinary } from '../../lib/claude-code.mjs';
import { resolveKiroBinary } from '../../lib/kiro-cli.mjs';

/** Whether a binary the resolver returned is actually there: an absolute path, or a name on PATH. */
function binaryFound(bin) {
  if (!bin) return false;
  if (isAbsolute(bin)) return existsSync(bin);
  return String(process.env.PATH || '').split(delimiter).some((dir) => dir && existsSync(join(dir, bin)));
}

export function registerHealthRoutes(router, { supervisor = null } = {}) {
  router.get('/api/health', async (req, res) => {
    // Read config per request, not once at startup: a Settings write resets the config cache, and
    // a header that kept reporting boot-time values is exactly what made the authoring toggle
    // look broken.
    const config = getConfig();
    const capture = captureStatus();
    const configured = config.authoring?.provider;
    const provider = configured === 'kiro-cli' || configured === 'claude-code' ? configured : 'api';
    const bin = provider === 'kiro-cli' ? resolveKiroBinary() : provider === 'claude-code' ? resolveClaudeBinary() : null;
    // Set or unset only. The key itself is never read into a response.
    const apiKeySet = Boolean(process.env.ANTHROPIC_API_KEY);

    sendJson(res, 200, {
      ok: true,
      capture: { enabled: capture.enabled },
      authoring: {
        // No enabled flag — the `author` schedule is the switch. What the header needs is whether
        // authoring CAN run, i.e. whether the selected harness's CLI is on this machine.
        provider,
        // The api provider has no CLI: whether it can run is whether the key is set.
        cliFound: provider === 'api' ? apiKeySet : binaryFound(bin),
        apiKeySet,
      },
      // enabled = what's configured; running = whether the tick loop is actually live. They can
      // differ (a config edit made outside this process), and the header shows the honest one.
      scheduler: { enabled: config.scheduler.enabled, running: supervisor ? supervisor.running : null },
      delivery: { ghTokenConfigured: Boolean(config.delivery.ghToken) },
    });
  });
}
