/**
 * proposals-routes.test.mjs — /api/proposals list/accept/dismiss and the revision/lifecycle fields on
 * the skills and candidates payloads. Isolated state (NODE_TEST_CONTEXT relocates STATE_DIR); the
 * branch push is injected, so no git branch, token or network is touched.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { createRouter } from '../web/router.mjs';
import { registerProposalRoutes } from '../web/routes/proposals.mjs';
import { withRevisionInfo } from '../web/routes/candidates.mjs';
import { lifecycleSignals } from '../web/routes/skills.mjs';
import { openProposal, readProposal, proposalPath, markDelivered } from '../lib/library-proposals.mjs';
import { candidatePath } from '../lib/paths.mjs';

async function start(opts = {}) {
  const router = createRouter();
  registerProposalRoutes(router, { config: { lifecycle: { snoozeDays: 90 } }, ...opts });
  const server = createServer((req, res) => { router.handle(req, res).then((h) => { if (!h) { res.writeHead(404); res.end(); } }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

const call = async (base, method, path, body) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
};

const uniq = () => `rt-${Math.random().toString(36).slice(2, 8)}`;

test('GET /api/proposals lists active proposals; dismissed ones are hidden by default', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const a = openProposal({ kind: 'archive', skill: uniq(), reason: 'stale' }).proposal;
  const b = openProposal({ kind: 'archive', skill: uniq(), reason: 'stale' }).proposal;
  t.after(() => { rmSync(proposalPath(a.id), { force: true }); rmSync(proposalPath(b.id), { force: true }); });
  await call(base, 'POST', `/api/proposals/${b.id}/dismiss`, { days: 10 });
  const { status, json } = await call(base, 'GET', '/api/proposals');
  assert.equal(status, 200);
  const ids = json.proposals.map((p) => p.id);
  assert.ok(ids.includes(a.id));
  assert.ok(!ids.includes(b.id));
  const all = await call(base, 'GET', '/api/proposals?scope=all');
  assert.ok(all.json.proposals.map((p) => p.id).includes(b.id));
  assert.match(json.note, /nothing is removed until the PR merges/);
});

test('dismiss snoozes for the requested days, validates, and refuses a non-open proposal', async (t) => {
  const { server, base } = await start();
  t.after(() => server.close());
  const p = openProposal({ kind: 'archive', skill: uniq(), reason: 'stale' }).proposal;
  t.after(() => rmSync(proposalPath(p.id), { force: true }));
  assert.equal((await call(base, 'POST', `/api/proposals/${p.id}/dismiss`, { days: -1 })).status, 400);
  const ok = await call(base, 'POST', `/api/proposals/${p.id}/snooze`, { days: 30 });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.proposal.status, 'dismissed');
  const days = (new Date(ok.json.proposal.dismissedUntil) - Date.now()) / 86400000;
  assert.ok(days > 29 && days <= 30);
  assert.equal((await call(base, 'POST', `/api/proposals/${p.id}/dismiss`)).status, 409);
  assert.equal((await call(base, 'POST', '/api/proposals/nope/dismiss')).status, 404);
});

test('accept (archive) delivers through pushProposalBranch and nothing else; a failure leaves it accepted for retry', async (t) => {
  let calls = 0;
  let fail = true;
  const push = async (proposal) => {
    calls += 1;
    assert.equal(proposal.status, 'accepted');
    if (fail) throw new Error('no token');
    return markDelivered(proposal.id, { branchName: 'chore/x_archive_rev1', pushed: false });
  };
  const { server, base } = await start({ pushProposalBranch: push });
  t.after(() => server.close());
  const p = openProposal({ kind: 'archive', skill: uniq(), reason: 'stale' }).proposal;
  t.after(() => rmSync(proposalPath(p.id), { force: true }));

  const first = await call(base, 'POST', `/api/proposals/${p.id}/accept`);
  assert.equal(first.status, 200);
  assert.equal(first.json.branchError, 'no token');
  assert.equal(first.json.proposal.status, 'accepted');

  fail = false;
  const second = await call(base, 'POST', `/api/proposals/${p.id}/accept`);
  assert.equal(second.json.proposal.status, 'delivered');
  assert.equal(second.json.branchError, null);
  assert.equal(calls, 2);
  // Delivered proposals cannot be accepted again.
  assert.equal((await call(base, 'POST', `/api/proposals/${p.id}/accept`)).status, 409);
  assert.equal(readProposal(p.id).status, 'delivered');
});

test('accept (consolidate) creates a consolidate candidate and moves nothing', async (t) => {
  let pushed = 0;
  const { server, base } = await start({ pushProposalBranch: async () => { pushed += 1; } });
  t.after(() => server.close());
  const target = uniq();
  const p = openProposal({ kind: 'consolidate', target, absorbs: [uniq()], reason: 'overlap' }).proposal;
  const res = await call(base, 'POST', `/api/proposals/${p.id}/accept`);
  t.after(() => { rmSync(proposalPath(p.id), { force: true }); if (res.json.candidate) rmSync(candidatePath(res.json.candidate.id), { force: true }); });
  assert.equal(res.status, 200);
  assert.equal(pushed, 0);
  assert.equal(res.json.candidate.clusterKind, 'consolidate');
  assert.equal(res.json.candidate.skillName, target);
  assert.deepEqual(res.json.candidate.absorbs, p.absorbs);
  assert.equal(res.json.proposal.status, 'accepted');
});

test('withRevisionInfo surfaces reviseTarget, absorbs and mode', () => {
  const extend = withRevisionInfo({ id: 'c1', skillName: 'a', clusterKind: 'extend', reviseTarget: { skill: 'a', overlap: 0.7 } });
  assert.equal(extend.mode, 'extend');
  assert.deepEqual(extend.reviseTarget, { skill: 'a', overlap: 0.7 });
  assert.deepEqual(extend.absorbs, []);
  const cons = withRevisionInfo({ id: 'c2', skillName: 'a', clusterKind: 'consolidate', absorbs: ['b'] });
  assert.equal(cons.mode, 'consolidate');
  assert.deepEqual(cons.absorbs, ['b']);
  const plain = withRevisionInfo({ id: 'c3', skillName: 'a', clusterKind: 'authoring' });
  assert.equal(plain.mode, null);
  assert.equal(plain.reviseTarget, null);
});

test('lifecycleSignals: lifecycle, revision reuse and correction counts per skill', async () => {
  const now = new Date('2026-12-11T00:00:00Z');
  const skill = 'lifecycle-demo-skill';
  const candidates = [{ id: 'c', skillName: skill, status: 'merged', mergedAt: '2026-12-01T00:00:00Z' }];
  const out = await lifecycleSignals([skill], candidates, { now, config: { lifecycle: { staleDays: 90 } }, sessions: [] });
  assert.equal(out[skill].lifecycle.state, 'no-evidence');
  assert.equal(out[skill].revisions.generation, 1);
  assert.equal(out[skill].revisions.invocations, 0);
  assert.equal(out[skill].corrections.sessions, 0);
  assert.equal(out[skill].corrections.reportOnly, true);
});
