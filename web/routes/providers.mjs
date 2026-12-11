/**
 * routes/providers.mjs — serves the provider registry to the UI. Key presence only, never values.
 */

import { sendJson } from '../http-util.mjs';
import { getConfig } from '../../lib/config.mjs';
import { publicRegistry } from '../../lib/providers/registry.mjs';

export function registerProviderRoutes(router) {
  router.get('/api/providers', async (req, res) => {
    sendJson(res, 200, publicRegistry(getConfig()));
  });
}
