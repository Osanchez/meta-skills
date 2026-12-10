/**
 * routes/table-layouts.mjs — read and save how each data table is arranged. The store
 * (lib/table-layouts.mjs) validates shape and bounds.
 */

import { sendJson, readJsonBody, HttpError } from '../http-util.mjs';
import { readTableLayouts, writeTableLayout, resetTableLayout, TableLayoutError } from '../../lib/table-layouts.mjs';

export function registerTableLayoutRoutes(router) {
  router.get('/api/table-layouts', async (req, res) => sendJson(res, 200, { tables: readTableLayouts() }));

  router.put('/api/table-layouts/:id', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    try {
      sendJson(res, 200, writeTableLayout(params.id, body));
    } catch (err) {
      if (err instanceof TableLayoutError) throw new HttpError(400, err.message);
      throw err;
    }
  });

  router.delete('/api/table-layouts/:id', async (req, res, { params }) => {
    try {
      resetTableLayout(params.id);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      if (err instanceof TableLayoutError) throw new HttpError(400, err.message);
      throw err;
    }
  });
}
