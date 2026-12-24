/**
 * routes/providers.mjs — serves the provider registry to the UI. Key presence only, never values.
 */

import { sendJson } from '../http-util.mjs';
import { getConfig } from '../../lib/config.mjs';
import { publicRegistry } from '../../lib/providers/registry.mjs';
import { helperStatus } from '../../lib/providers/local-cli.mjs';

export function registerProviderRoutes(router) {
  router.get('/api/providers', async (req, res) => {
    sendJson(res, 200, publicRegistry(getConfig()));
  });

  /**
   * The program on this Mac: whether it is selected, and what the helper says right now. Asked even
   * with the box unchecked, so its state can be seen first. `status` is helperStatus()'s answer: a
   * helper that is down is a 200 with ok: false and the message to show.
   */
  router.get('/api/local-runner', async (req, res) => {
    const { enabled, harness } = publicRegistry(getConfig()).local;
    sendJson(res, 200, { enabled, harness, status: await helperStatus() });
  });
}
