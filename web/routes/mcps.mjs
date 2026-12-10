/**
 * routes/mcps.mjs — browse this repo's MCP servers (`.ai-shared/mcp/<name>/mcp.meta.json`).
 *
 * Read-only, like the other asset routes. Registering a server with a harness goes through the
 * shared install routes (kind `mcp`); this adds the one thing those cannot: whether the server
 * itself is running right now.
 */

import { canonicalMcps, readMcp, mcpServerUp, MCPS_SRC } from '../../tooling/mcps-lib.mjs';
import { sendJson, HttpError } from '../http-util.mjs';

function summary(m, up) {
  const { readme, ...rest } = m;
  return { ...rest, running: up, hasReadme: Boolean(readme) };
}

/** `src` and `probe` are test seams; production passes nothing. */
export function registerMcpRoutes(router, { src = MCPS_SRC, probe = mcpServerUp } = {}) {
  router.get('/api/mcps', async (req, res) => {
    const mcps = (await Promise.all((await canonicalMcps(src)).map((n) => readMcp(n, src)))).filter(Boolean);
    const up = await Promise.all(mcps.map((m) => probe(m.url)));
    sendJson(res, 200, { mcps: mcps.map((m, i) => summary(m, up[i])), dir: '.ai-shared/mcp' });
  });

  router.get('/api/mcps/:name', async (req, res, { params }) => {
    const m = await readMcp(params.name, src);
    if (!m) throw new HttpError(404, `no such MCP server: ${params.name}`);
    sendJson(res, 200, { ...summary(m, await probe(m.url)), readme: m.readme });
  });
}
