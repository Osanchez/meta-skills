import { HttpError, sendJson, readJsonBody } from '../http-util.mjs';

/**
 * Claim check — the human labelling instrument for clustering (lib/claim-verify.mjs). The server
 * decides which card is next, so a reload never reshuffles and the browser keeps no cursor of its
 * own. Answers are human by construction: this route is their only writer.
 */
async function currentDeck() {
  const { loadFinalizedSessions } = await import('../../lib/cluster.mjs');
  const { detectMotifClusters } = await import('../../lib/cluster-motif.mjs');
  const { coverageFloor } = await import('../../lib/cluster-intent.mjs');
  const { getConfig } = await import('../../lib/config.mjs');
  const { buildDeck } = await import('../../lib/claim-verify.mjs');
  const config = getConfig();
  const sessions = await loadFinalizedSessions();
  const result = detectMotifClusters(sessions, {
    minSupport: config.clustering?.motif?.minSupport,
    coverageFloor: coverageFloor(config),
    segmentOpts: { idleGapMinutes: config.clustering?.motif?.idleGapMinutes },
  });
  const motifs = new Map(result.clusters.flatMap((c) => c.members.map((m) => [m.motifId, m])));
  return { deck: buildDeck(result.clusters), sessions: new Map(sessions.map((s) => [s.sessionId, s])), motifs };
}

export function registerClaimRoutes(router) {
  router.get('/api/claims/next', async (req, res) => {
    const { nextItem, windowCard, claimMetrics } = await import('../../lib/claim-verify.mjs');
    const { deck, sessions, motifs } = await currentDeck();
    const { item, remaining, total } = nextItem(deck);
    // The card never says whether it is an intruder — that is the answer being tested.
    const card = item ? await windowCard(motifs.get(item.motifId), sessions.get(item.sessionId)) : null;
    sendJson(res, 200, {
      item: item ? { itemId: item.itemId, clusterId: item.clusterId, claim: item.claim, card } : null,
      remaining, total, metrics: claimMetrics(deck),
    });
  });

  router.post('/api/claims/answer', async (req, res) => {
    const body = await readJsonBody(req);
    const { recordClaimLabel, ANSWERS } = await import('../../lib/claim-verify.mjs');
    if (!ANSWERS.includes(body?.answer)) throw new HttpError(400, `answer must be one of ${ANSWERS.join(', ')}`);
    const { deck } = await currentDeck();
    const item = deck.find((d) => d.itemId === body?.itemId);
    if (!item) throw new HttpError(404, 'That card is no longer in the deck because the clusters changed. Load the next one.');
    const note = typeof body.note === 'string' ? body.note.slice(0, 500) : null;
    sendJson(res, 200, { recorded: recordClaimLabel(item, body.answer, { note }) });
  });

  router.get('/api/claims/metrics', async (req, res) => {
    const { claimMetrics } = await import('../../lib/claim-verify.mjs');
    const { deck } = await currentDeck();
    sendJson(res, 200, claimMetrics(deck));
  });
}
