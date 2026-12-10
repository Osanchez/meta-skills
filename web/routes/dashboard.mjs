/**
 * routes/dashboard.mjs — read and write the dashboard's widget arrangement.
 *
 * Three verbs and no cleverness. The store (lib/dashboard-layout.mjs) validates shape and bounds;
 * it deliberately does not know which widgets exist, because that catalog lives in the frontend
 * registry beside the components and a second copy here would be one more pair of lists to drift.
 */

import { sendJson, readJsonBody, HttpError } from '../http-util.mjs';
import { readLayout, writeLayout, resetLayout, LayoutWriteError, COLUMNS, BREAKPOINTS } from '../../lib/dashboard-layout.mjs';

export function registerDashboardRoutes(router) {
  router.get('/api/dashboard/layout', async (req, res) => {
    // The grid geometry ships WITH the layout so the client cannot disagree with the validator
    // about how many columns a breakpoint has — a mismatch would show up as items silently
    // clamped on save, which reads as the board losing your arrangement.
    sendJson(res, 200, { ...readLayout(), grid: { breakpoints: BREAKPOINTS, columns: COLUMNS } });
  });

  router.put('/api/dashboard/layout', async (req, res) => {
    const body = await readJsonBody(req);
    try {
      sendJson(res, 200, { ...writeLayout(body), grid: { breakpoints: BREAKPOINTS, columns: COLUMNS } });
    } catch (err) {
      if (err instanceof LayoutWriteError) throw new HttpError(400, err.message);
      throw err;
    }
  });

  /** Back to the shipped arrangement — the stored file is emptied, not filled with a copy of it. */
  router.delete('/api/dashboard/layout', async (req, res) => {
    sendJson(res, 200, { ...resetLayout(), grid: { breakpoints: BREAKPOINTS, columns: COLUMNS } });
  });
}
