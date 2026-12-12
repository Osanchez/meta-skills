/**
 * routes/proposals.mjs — library proposals (archive / consolidate): list, accept, dismiss/snooze.
 *
 * A proposal never removes anything by itself. Accepting an `archive` proposal pushes a BRANCH whose
 * only change is a `git mv` of the skill into the archive dir (restorable: revert the PR); the skill
 * stays live until that PR merges. Accepting a `consolidate` proposal creates a `consolidate`
 * candidate that goes through the normal authoring, gates and approval; its delivery adds the archive
 * moves. Delivery failures leave the proposal `accepted` so accepting again retries.
 */

import { HttpError, sendJson, readJsonBody } from '../http-util.mjs';
import {
  listProposals, readProposal, accept, dismiss, InvalidProposalTransitionError, PROPOSAL_KINDS,
} from '../../lib/library-proposals.mjs';
import { createCandidate } from '../../lib/candidates.mjs';
import { getConfig } from '../../lib/config.mjs';
import { lifecyclePolicy } from '../../lib/skill-lifecycle.mjs';

const MAX_SNOOZE_DAYS = 365;

function proposalOr404(id) {
  const p = readProposal(id);
  if (!p) throw new HttpError(404, `no such proposal: ${id}`);
  return p;
}

/** Map a store refusal to 409; anything else propagates. */
function guarded(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof InvalidProposalTransitionError) throw new HttpError(409, err.message);
    throw err;
  }
}

/**
 * @param opts.sseHub
 * @param opts.pushProposalBranch  injectable for tests; defaults to lib/merge.mjs
 * @param opts.getConfig           injectable for tests
 */
export function registerProposalRoutes(router, { sseHub = null, pushProposalBranch = null, config = null } = {}) {
  const cfg = () => config ?? getConfig();

  router.get('/api/proposals', async (req, res, { query }) => {
    const kind = PROPOSAL_KINDS.includes(query.kind) ? query.kind : null;
    const status = query.status || null;
    let proposals = listProposals({ kind, status });
    const now = Date.now();
    if (!query.status && query.scope !== 'all') {
      // Default view: what a person can still act on or is waiting on. A snoozed one reappears once
      // its snooze ends only if the lifecycle job opens a fresh proposal; it is not resurrected here.
      proposals = proposals.filter((p) => ['open', 'accepted', 'delivered'].includes(p.status));
    }
    sendJson(res, 200, {
      proposals,
      snoozeDays: lifecyclePolicy(cfg()).snoozeDays,
      scope: query.status ? 'status' : query.scope === 'all' ? 'all' : 'active',
      snoozed: listProposals({ status: 'dismissed' }).filter((p) => p.dismissedUntil && new Date(p.dismissedUntil).getTime() > now).length,
      note: 'proposal; nothing is removed until the PR merges',
    });
  });

  router.get('/api/proposals/:id', async (req, res, { params }) => {
    sendJson(res, 200, { proposal: proposalOr404(params.id) });
  });

  router.post('/api/proposals/:id/accept', async (req, res, { params }) => {
    const found = proposalOr404(params.id);
    if (found.status !== 'open' && found.status !== 'accepted') {
      throw new HttpError(409, `proposal is ${found.status}; only an open proposal can be accepted`);
    }
    // `accepted` already: a previous delivery failed, so this is a retry. Do not re-transition.
    const accepted = found.status === 'open' ? guarded(() => accept(found.id)) : found;

    if (accepted.kind === 'consolidate') {
      // The umbrella skill is authored, gated and approved like any revision; delivery then adds the
      // archive moves. Nothing is moved here.
      let candidate = null;
      let candidateError = null;
      try {
        candidate = createCandidate({
          skillName: accepted.target,
          clusterId: `consolidate::${accepted.target}`,
          clusterKind: 'consolidate',
          absorbs: accepted.absorbs,
          trigger: 'manual',
        });
      } catch (err) {
        candidateError = err.message;
      }
      sseHub?.publish('events', 'proposal-updated', { id: accepted.id, status: accepted.status });
      sendJson(res, 200, { proposal: readProposal(accepted.id), candidate, candidateError, branch: null, branchError: null });
      return;
    }

    let branch = null;
    let branchError = null;
    let updated = accepted;
    try {
      const push = pushProposalBranch ?? (await import('../../lib/merge.mjs')).pushProposalBranch;
      updated = await push(accepted, { config: cfg() });
      branch = updated.delivery ?? null;
    } catch (err) {
      branchError = err.message;
    }
    sseHub?.publish('events', 'proposal-updated', { id: accepted.id, status: (readProposal(accepted.id) ?? updated).status });
    sendJson(res, 200, { proposal: readProposal(accepted.id), branch, branchError, prUrl: branch?.prUrl ?? null });
  });

  const snooze = async (req, res, { params }) => {
    const found = proposalOr404(params.id);
    const body = await readJsonBody(req).catch((e) => { if (e instanceof HttpError) throw e; return {}; });
    const requested = body?.days;
    const days = requested == null ? lifecyclePolicy(cfg()).snoozeDays : Number(requested);
    if (!Number.isFinite(days) || days <= 0 || days > MAX_SNOOZE_DAYS) {
      throw new HttpError(400, `days must be a number between 1 and ${MAX_SNOOZE_DAYS}`);
    }
    const updated = guarded(() => dismiss(found.id, { snoozeDays: days }));
    sseHub?.publish('events', 'proposal-updated', { id: updated.id, status: updated.status });
    sendJson(res, 200, { proposal: updated });
  };
  router.post('/api/proposals/:id/dismiss', snooze);
  router.post('/api/proposals/:id/snooze', snooze);
}
