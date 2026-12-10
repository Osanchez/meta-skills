/**
 * routes/atlas.mjs — the session atlas API.
 *
 *   GET  /api/atlas                 the built atlas + its calibration + corpus status. Never
 *                                   builds anything; an absent atlas reads as absent.
 *   POST /api/atlas/summarise       the PAID step: model-summarise uncached real sessions.
 *                                   { dryRun: true } previews counts and the exact prompt for
 *                                   nothing — the UI shows that before any spend is confirmed.
 *   POST /api/atlas/build           embed (local, free) + cluster (free) + name changed clusters
 *                                   (one model call, cached on membership) + persist.
 *
 * Summarise and build are separate on purpose: one costs money and one does not, and a single
 * "rebuild" button that sometimes bills is how spend stops being a decision.
 */

import { join } from 'node:path';
import { sendJson, readJsonBody } from '../http-util.mjs';
import { STATE_DIR } from '../../lib/paths.mjs';
import { readJson } from '../../lib/store.mjs';
import { collectAtlasInput, buildAtlas, loadAtlas, suggestDomains, scoreDomainSet } from '../../lib/atlas.mjs';
import { summariseSessions } from '../../lib/session-summary.mjs';
import { loadAtlasConfig, saveAtlasConfig, ATLAS_CONFIG_PATH } from '../../lib/atlas-config.mjs';

const ATLAS_CALIBRATION_PATH = join(STATE_DIR, 'atlas-calibration.json');

export function registerAtlasRoutes(router) {
  router.get('/api/atlas', async (req, res) => {
    const { real, excluded, summaries, unsummarised } = await collectAtlasInput();
    sendJson(res, 200, {
      atlas: loadAtlas(),
      calibration: readJson(ATLAS_CALIBRATION_PATH, null),
      status: {
        realSessions: real.length,
        evalRunsExcluded: excluded.length,
        summarised: summaries.size,
        unsummarised: unsummarised.length,
      },
    });
  });

  router.post('/api/atlas/summarise', async (req, res) => {
    const body = await readJsonBody(req);
    const dryRun = Boolean(body?.dryRun);
    const { real } = await collectAtlasInput();
    const result = await summariseSessions(real, { dryRun });
    sendJson(res, 200, result);
  });

  router.post('/api/atlas/build', async (req, res) => {
    const result = await buildAtlas({});
    sendJson(res, 200, result);
  });

  // Clio's hierarchizer over our corpus: ONE model call proposing a domain list. Proposals only —
  // nothing is saved; the gear panel shows them and the person decides what goes in the file.
  router.post('/api/atlas/suggest-domains', async (req, res) => {
    sendJson(res, 200, await suggestDomains({}));
  });

  // Score a domain set without saving or building it — free (local embeddings, cached), so the
  // panel can show what a list WOULD do before it is committed.
  router.post('/api/atlas/score-domains', async (req, res) => {
    const body = await readJsonBody(req);
    const result = await scoreDomainSet(body?.domains || [], { floor: Number(body?.floor ?? 0) });
    sendJson(res, 200, result);
  });

  // The atlas's user-defined structure — a COMMITTED file (atlas.config.json), so a team shares
  // one top level and edits ride PRs. GET returns it with its path; PUT validates and writes the
  // whole document (small enough that patch semantics would only add ways to half-save it).
  router.get('/api/atlas/config', async (req, res) => {
    sendJson(res, 200, { config: loadAtlasConfig(), path: ATLAS_CONFIG_PATH });
  });

  router.put('/api/atlas/config', async (req, res) => {
    const body = await readJsonBody(req);
    let saved;
    try {
      saved = saveAtlasConfig(body);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    sendJson(res, 200, { config: { ...saved, source: 'file' }, path: ATLAS_CONFIG_PATH });
  });
}
