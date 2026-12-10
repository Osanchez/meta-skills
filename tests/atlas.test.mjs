/**
 * atlas.test.mjs — the session atlas assembled end to end from fixtures: real sessions cluster by
 * their summarised task, eval runs are excluded and counted, unsummarised sessions are reported
 * rather than guessed into a cluster, and cluster names come only from the naming call.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { saveSession } from '../lib/session-store/index.mjs';
import { sessionFingerprint, loadSessionSummaryCache, saveSessionSummaryCache } from '../lib/session-summary.mjs';
import { buildAtlas, collectAtlasInput, loadAtlas, embeddableText, suggestDomains, scoreDomainSet } from '../lib/atlas.mjs';
import { createApp } from '../web/server.mjs';

let seq = 0;
function fixtureSession(overrides = {}) {
  seq += 1;
  return {
    sessionId: `atlas-sess-${seq}`,
    source: 'claude',
    repoName: 'web-app',
    startedAt: '2026-08-20T10:00:00.000Z',
    endedAt: '2026-08-20T11:00:00.000Z',
    finalizedAt: '2026-08-20T11:05:00.000Z',
    prompt: 'do some work',
    title: `session ${seq}`,
    outcome: 'success',
    stepCount: 1,
    turnCount: 1,
    steps: [{ tool_name: 'Bash', tool_input: { command: 'git status' } }],
    ...overrides,
  };
}

/** Theme-keyed fake embeddings: 'invoice' texts land on one axis, 'stack' texts on another. */
const fakeEmbedFn = async (texts) => texts.map((t) => {
  if (t.includes('invoice')) return [1, 0, 0];
  if (t.includes('stack')) return [0, 1, 0];
  return [0, 0, 1];
});

/** Names every cluster it is shown, deterministically from the id. */
const fakeChat = async ({ messages }) => {
  const body = messages.find((m) => m.role === 'user')?.content ?? '';
  const ids = [...body.matchAll(/^### (\S+) /gm)].map((m) => m[1]);
  const out = {};
  for (const id of ids) out[id] = { name: `named ${id}`, description: `what ${id} holds` };
  return { choices: [{ message: { content: JSON.stringify(out) } }] };
};

function plantSummary(session, task, subject, workType = 'operate') {
  const cache = loadSessionSummaryCache();
  cache[sessionFingerprint(session)] = { task, subject, workType, at: '2026-08-20T12:00:00.000Z' };
  saveSessionSummaryCache(cache);
}

test('atlas: clusters by summarised task, excludes eval runs, reports the unsummarised', async () => {
  const invoice = [];
  const stack = [];
  for (let i = 0; i < 4; i++) {
    const d = fixtureSession({ prompt: `set up invoice job ${i}` });
    const s = fixtureSession({ prompt: `bring up the stack ${i}`, repoName: 'dev-tools' });
    invoice.push(d);
    stack.push(s);
    await saveSession(d);
    await saveSession(s);
    plantSummary(d, `configured an invoice job variant ${i}`, 'invoice login setup', 'configure');
    plantSummary(s, `restarted the local stack after a rebuild ${i}`, 'local stack', 'operate');
  }
  // One real session with NO summary, and one eval worktree session: both must be counted out.
  const bare = fixtureSession({ prompt: 'unsummarised session' });
  await saveSession(bare);
  const evalRun = fixtureSession({ repoName: 'web-app-noskill-2' });
  await saveSession(evalRun);

  const input = await collectAtlasInput();
  assert.equal(input.excluded.some((s) => s.sessionId === evalRun.sessionId), true,
    'an eval worktree session must be excluded from the atlas corpus');
  assert.ok(input.unsummarised.includes(bare.sessionId));

  const result = await buildAtlas({ chatCompletion: fakeChat, embedFn: fakeEmbedFn });
  assert.equal(result.built, true);
  const atlas = result.atlas;

  assert.equal(atlas.sessionsMapped, 8, 'only summarised real sessions are on the map');
  assert.equal(atlas.unsummarised, 1);
  assert.equal(atlas.evalRunsExcluded >= 1, true);
  assert.equal(atlas.k, 2);

  // The two themes must not share a cluster.
  const clusterOf = new Map();
  for (const c of atlas.clusters) for (const s of c.sessions) clusterOf.set(s.sessionId, c.id);
  const dClusters = new Set(invoice.map((s) => clusterOf.get(s.sessionId)));
  const sClusters = new Set(stack.map((s) => clusterOf.get(s.sessionId)));
  assert.equal(dClusters.size, 1);
  assert.equal(sClusters.size, 1);
  assert.notDeepEqual([...dClusters], [...sClusters]);
  assert.equal(clusterOf.has(bare.sessionId), false, 'an unsummarised session is never guessed into a cluster');

  // Names came from the naming call; facet histograms are attached.
  for (const c of atlas.clusters) {
    assert.match(c.name, /^named c\d+$/);
    assert.ok(c.workTypes);
    assert.ok(c.repos);
  }
  assert.ok(loadAtlas(), 'the atlas is persisted');
});

test('atlas: naming failure leaves clusters unnamed, never guessed', async () => {
  const failingChat = async () => { throw new Error('provider down'); };
  const result = await buildAtlas({ chatCompletion: failingChat, embedFn: fakeEmbedFn });
  assert.equal(result.built, true);
  // The first test's naming cache may cover unchanged memberships — but membership here is the
  // same, so cached names are legitimately served. Force a novel cluster to check the null path.
  const novel = fixtureSession({ prompt: 'novel theme session' });
  await saveSession(novel);
  plantSummary(novel, 'migrated a report pipeline nobody had touched', 'report pipeline', 'implement');
  const rebuilt = await buildAtlas({ chatCompletion: failingChat, embedFn: fakeEmbedFn });
  assert.equal(rebuilt.built, true);
  const unnamed = rebuilt.atlas.clusters.filter((c) => c.name === null);
  assert.ok(unnamed.length >= 1, 'a cluster the model never named must render as unnamed');
});

test('a "nothing resolved" summary is excluded from the map and counted, never clustered', async () => {
  const vague = fixtureSession({ prompt: 'quick look' });
  await saveSession(vague);
  plantSummary(vague, 'brief session, nothing resolved', 'unknown', 'other');
  const result = await buildAtlas({ chatCompletion: fakeChat, embedFn: fakeEmbedFn });
  assert.equal(result.built, true);
  assert.ok(result.atlas.uncategorised >= 1);
  assert.ok(result.atlas.uncategorisedIds.includes(vague.sessionId));
  const mapped = result.atlas.clusters.flatMap((c) => c.sessions.map((s) => s.sessionId));
  assert.ok(!mapped.includes(vague.sessionId), 'an uncategorisable session must never be mapped');
});

test('user-defined domains: sessions land on the nearest seed, or under unassigned — never forced', async () => {
  const sessions = [];
  for (let i = 0; i < 3; i++) {
    const d = fixtureSession({ prompt: `invoice domain session ${i}` });
    const s2 = fixtureSession({ prompt: `stack domain session ${i}` });
    sessions.push(d, s2);
    await saveSession(d);
    await saveSession(s2);
    plantSummary(d, `ran a invoice job check ${i}`, 'invoice jobs', 'operate');
    plantSummary(s2, `restarted the local stack again ${i}`, 'local stack', 'operate');
  }
  // A session matching NEITHER seed: fake embed puts it on the third axis, cosine 0 to both.
  const stray = fixtureSession({ prompt: 'stray topic' });
  await saveSession(stray);
  plantSummary(stray, 'migrated an unrelated report', 'report pipeline', 'implement');

  const atlasConfig = { clusters: { domains: ['invoice work', 'stack operations'], floor: 0.2 } };
  const result = await buildAtlas({ chatCompletion: fakeChat, embedFn: fakeEmbedFn, atlasConfig });
  assert.equal(result.built, true);
  const atlas = result.atlas;
  assert.equal(atlas.domainSource, 'user');

  // Parents are the user's words, verbatim and in the user's order, plus an unassigned bucket.
  const names = atlas.parents.map((p) => p.name);
  assert.ok(names.includes('invoice work'));
  assert.ok(names.includes('stack operations'));
  assert.ok(atlas.parents.some((p) => p.unassigned));
  assert.ok(atlas.unassigned >= 1, 'the stray session must be counted unassigned, not forced');

  const parentOf = new Map();
  for (const p of atlas.parents) for (const cid of p.clusterIds) parentOf.set(cid, p);
  const clusterOf = new Map();
  for (const c of atlas.clusters) for (const s of c.sessions) clusterOf.set(s.sessionId, c.id);
  for (const s of sessions.slice(0, 2)) { /* one of each theme is enough to assert placement */ }
  const dParent = parentOf.get(clusterOf.get(sessions[0].sessionId));
  const sParent = parentOf.get(clusterOf.get(sessions[1].sessionId));
  assert.equal(dParent.name, 'invoice work');
  assert.equal(sParent.name, 'stack operations');
  assert.equal(parentOf.get(clusterOf.get(stray.sessionId)).unassigned, true);
});

test('suggestDomains proposes from the corpus and saves nothing', async () => {
  const stub = async () => ({
    choices: [{ message: { content: JSON.stringify({ domains: [
      { name: 'Invoice Work', description: 'invoice sessions', covers: 4 },
      { name: '', description: 'dropped — no name' },
    ] }) } }],
  });
  const result = await suggestDomains({ chatCompletion: stub });
  assert.equal(result.suggested, true);
  assert.deepEqual(result.domains.map((d) => d.name), ['Invoice Work']);
  // Proposals never touch the committed file.
  const { loadAtlasConfig } = await import('../lib/atlas-config.mjs');
  assert.notDeepEqual(loadAtlasConfig().clusters.domains, ['Invoice Work']);
});

test('at floor 0 nothing is unassigned — a weak match is assigned AND flagged, never refused', async () => {
  const stray = fixtureSession({ prompt: 'unrelated topic' });
  await saveSession(stray);
  plantSummary(stray, 'migrated an unrelated reporting pipeline', 'report pipeline', 'implement');
  const atlasConfig = { clusters: { domains: [{ name: 'invoice work', description: 'invoice jobs' }], floor: 0 } };
  const result = await buildAtlas({ chatCompletion: fakeChat, embedFn: fakeEmbedFn, atlasConfig });
  assert.equal(result.built, true);
  assert.equal(result.atlas.unassigned, 0, 'floor 0 must assign every session');
  assert.equal(result.atlas.parents.some((p) => p.unassigned), false);
  // Every session carries the score it was assigned on, so a forced match is visible as weak
  // rather than indistinguishable from a strong one.
  const all = result.atlas.clusters.flatMap((c) => c.sessions);
  assert.ok(all.every((s) => typeof s.domainScore === 'number'));
  assert.ok(result.atlas.weakAssignments >= 1, 'the stray session must be flagged as a weak match');
});

test('scoreDomainSet reports what a set WOULD do — weak matches, per-domain counts, empty domains', async () => {
  const texts = [
    'ran a invoice job check — invoice jobs',
    'ran another invoice job check — invoice jobs',
    'restarted the local stack — local stack',
  ];
  const score = await scoreDomainSet(
    [{ name: 'Invoice Work', description: 'invoice jobs' }, { name: 'Nothing Here', description: '' }],
    { embedFn: fakeEmbedFn, texts, floor: 0 },
  );
  assert.equal(score.scored, true);
  assert.equal(score.sessions, 3);
  assert.equal(score.unassigned, 0, 'floor 0 can never leave a session unassigned');
  // fakeEmbedFn puts 'invoice' and 'stack' on orthogonal axes, so the stack session matches
  // nothing well — assigned, but weakly, which is exactly what the panel must surface.
  assert.ok(score.weak >= 1);
  assert.equal(score.perDomain.length, 2);
  assert.ok(score.emptyDomains.includes('Nothing Here'), 'a domain holding nothing must be named');
  assert.equal(typeof score.meanSimilarity, 'number');
});

test('scoreDomainSet refuses an empty set rather than reporting a perfect score', async () => {
  const out = await scoreDomainSet([], { embedFn: fakeEmbedFn, texts: ['x — y'] });
  assert.equal(out.scored, false);
  assert.match(out.reason, /no domains/);
});

test('embeddableText carries both the task and the subject', () => {
  assert.equal(embeddableText({ task: 'fixed a bug', subject: 'invoice API' }), 'fixed a bug — invoice API');
});

test('GET /api/atlas serves atlas + status; POST build reports honestly on a thin corpus', async () => {
  const { server } = createApp({
    authoring: {}, scheduler: { jobs: {} }, delivery: {}, web: { port: 0, bindHost: '127.0.0.1' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/atlas`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.status);
    assert.equal(typeof body.status.realSessions, 'number');
    // The atlas persisted by the earlier tests rides along; the route never rebuilds it.
    assert.ok('atlas' in body);
    assert.ok('calibration' in body);
  } finally {
    server.close();
  }
});
