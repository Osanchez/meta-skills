import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectProcedureClusters, profileSession, similarity, similarityDetail, facetWeights, FACET_WEIGHTS,
  SIMILARITY_THRESHOLD, STABLE_BAND, COVERAGE_FLOOR, coverageFloor,
} from '../lib/cluster-intent.mjs';

const ts = new Date().toISOString();
const bash = (command, stderr = '') => ({ ts, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr } });
const write = (file_path) => ({ ts, tool_name: 'Write', tool_input: { file_path } });

function session(sessionId, { repoName = 'dev-tools', prompt = null, steps }) {
  return { sessionId, repoName, outcome: 'success', startedAt: ts, finalizedAt: ts, stepCount: steps.length, steps, ...(prompt ? { prompt } : {}) };
}

/** Two sessions doing the SAME job: review a PR through the integration tools, in different files. */
const prReview = (id, file) => session(id, {
  prompt: 'review the PR and answer the reviewer comments',
  steps: [
    bash('python github_tool.py pr view 14487'), bash('python jira_tool.py issue PROJ-1'),
    bash('grep -rn schedule web-app/'), write(file),
    bash('podman exec app-tools pytest tests/'), bash('python github_tool.py pr comment'),
  ],
});

/** A different job entirely: change the meta-skills library and run its own suite. */
const metaskills = (id, file) => session(id, {
  prompt: 'continue the metaskills plan and keep the suite green',
  steps: [
    bash('grep -rn cluster .ai-shared/metaskills/lib/'), write(file),
    bash('npm run ms:selftest'), bash('node cli.mjs status'), bash('git commit -m "PROJ-0: x"'),
  ],
});

test('same-procedure pairs score above the threshold and different ones below it', () => {
  const a = profileSession(prReview('pr-a', '/home/dev/web-app/tests/a_test.py'));
  const b = profileSession(prReview('pr-b', '/home/dev/web-app/tests/b_test.py'));
  const c = profileSession(metaskills('ms-a', '/home/dev/dev-tools/.ai-shared/metaskills/lib/cluster.mjs'));
  assert.ok(similarity(a, b) >= SIMILARITY_THRESHOLD, `same procedure scored ${similarity(a, b).toFixed(3)}`);
  assert.ok(similarity(a, c) < SIMILARITY_THRESHOLD, `different procedures scored ${similarity(a, c).toFixed(3)}`);
});

test('the clustering is stable across the whole band the threshold was chosen from', () => {
  const sessions = [
    prReview('pr-a', '/home/dev/web-app/tests/a_test.py'),
    prReview('pr-b', '/home/dev/web-app/tests/b_test.py'),
    prReview('pr-c', '/home/dev/web-app/tests/c_test.py'),
    metaskills('ms-a', '/home/dev/dev-tools/.ai-shared/metaskills/lib/cluster.mjs'),
  ];
  const shape = (t) => detectProcedureClusters(sessions, { threshold: t })
    .clusters.map((c) => c.sessionIds.slice().sort().join(',')).sort();
  const [lo, hi] = STABLE_BAND;
  assert.deepEqual(shape(lo), shape(hi), 'a threshold whose result moves inside its own band is knife-edge, not calibrated');
});

/**
 * The regression this file exists for. Single linkage (union-find over any edge above the
 * threshold) chained 9 of 11 live sessions into one cluster: A~B and B~C dragged in an A and C that
 * are nothing alike. Complete linkage requires EVERY cross pair to clear the bar.
 */
test('a chain of pairwise-similar sessions does not collapse into one cluster', () => {
  const sessions = [
    prReview('pr-a', '/home/dev/web-app/tests/a_test.py'),
    prReview('pr-b', '/home/dev/web-app/tests/b_test.py'),
    metaskills('ms-a', '/home/dev/dev-tools/.ai-shared/metaskills/lib/cluster.mjs'),
    metaskills('ms-b', '/home/dev/dev-tools/.ai-shared/metaskills/lib/gates.mjs'),
  ];
  const { clusters } = detectProcedureClusters(sessions);
  assert.ok(clusters.length >= 2, 'two unrelated procedures must not merge');
  for (const c of clusters) {
    for (const link of c.links) {
      assert.ok(link.score >= SIMILARITY_THRESHOLD,
        `complete linkage: every pair inside a cluster clears the bar (${link.a}~${link.b} = ${link.score})`);
    }
  }
});

test('eval worktrees and gate-rejected sessions are reported, never silently dropped', () => {
  const sessions = [
    { sessionId: 'ev-1', repoName: 'web-app-noskill-1', outcome: 'success', finalizedAt: ts, steps: [bash('pytest')] },
    session('look-only', { steps: [bash('git status'), bash('git diff'), bash('git log')] }),
    metaskills('ms-a', '/home/dev/dev-tools/.ai-shared/metaskills/lib/cluster.mjs'),
  ];
  const r = detectProcedureClusters(sessions);
  assert.equal(r.excludedEvalRuns, 1);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].sessionId, 'look-only');
  assert.match(r.rejected[0].reasons.join(' '), /only inspect intents/);
  assert.match(r.calibrationNote, /advisory/i, 'the result states its own standing');
});

/**
 * The facet layer. These tests are about the SHAPE of the metric — which evidence outranks which,
 * and what happens when a facet is missing — not about whether 0.27 is the right threshold. That
 * question belongs to bench/calibrate-motifs.mjs and its held-out labels; at the frozen 0.27 the
 * metric these facets feed scores 31.6% precision on 26 held-out pairs, so nothing here should be
 * read as evidence the weights are good. It is evidence they are the weights that were declared.
 */

/** A bare motif-shaped object: only the facets a test names are present, everything else absent. */
const motif = (facets) => ({ verificationSink: [], integrationSurface: [], transitions: {}, ...facets });

test('writing a file outranks reading one: the same overlap scores higher on filesWritten', () => {
  const wrote = similarity(
    motif({ writeFiles: ['web-app/billing/billing_common.py'] }),
    motif({ writeFiles: ['web-app/billing/billing_common.py'] }),
  );
  const read = similarity(
    motif({ readFiles: ['web-app/billing/billing_common.py'] }),
    motif({ readFiles: ['web-app/billing/billing_common.py'] }),
  );
  // Both pairs agree perfectly on the one facet that distinguishes them, and both carry the same
  // three always-scored facets (sink, shape, surface) empty and therefore at 0 — an identical
  // background. What is left is the weight: 0.24 renormalised against that background versus 0.09.
  assert.ok(wrote > read,
    `agreeing only on writeFiles must beat agreeing only on readFiles (${wrote.toFixed(4)} vs ${read.toFixed(4)})`);

  const shared = { verificationSink: ['pytest <target>'], integrationSurface: ['github'] };
  const byWriting = similarity(
    motif({ ...shared, writeFiles: ['a.py'], readFiles: ['x.py'] }),
    motif({ ...shared, writeFiles: ['a.py'], readFiles: ['y.py'] }),
  );
  const byReading = similarity(
    motif({ ...shared, writeFiles: ['a.py'], readFiles: ['x.py'] }),
    motif({ ...shared, writeFiles: ['b.py'], readFiles: ['x.py'] }),
  );
  assert.ok(byWriting > byReading,
    `agreeing on what was WRITTEN must beat agreeing on what was READ (${byWriting.toFixed(4)} vs ${byReading.toFixed(4)})`);
});

test('an absent facet is dropped, not scored zero: its absence does not reduce the score', () => {
  const base = {
    verificationSink: ['npx vitest <target>'],
    integrationSurface: ['github'],
    writeFiles: ['web-app/appmain/frontend/src/App.vue'],
  };
  // Identical pairs, except the second names a primary area on ONE side only. `area` is therefore
  // absent for that pair and must be dropped — a window that happens to carry an area it cannot
  // compare against must not be penalised for holding evidence the other side lacks.
  const without = similarity(motif(base), motif(base));
  const halfPresent = similarity(motif({ ...base, primaryAreas: ['billing'] }), motif(base));
  assert.equal(halfPresent, without, 'a one-sided facet must be dropped, not scored as 0 agreement');

  // And when a facet IS present on both sides but disagrees, the score does drop — otherwise the
  // test above would be passing because nothing is being weighed at all.
  const disagrees = similarity(
    motif({ ...base, primaryAreas: ['billing'] }),
    motif({ ...base, primaryAreas: ['access-control'] }),
  );
  assert.ok(disagrees < without, 'a present-but-disagreeing facet must lower the score');
});

test('the stated weights sum to 1.00', () => {
  const sum = Object.values(FACET_WEIGHTS).reduce((a, b) => a + b, 0);
  // Float tolerance only; the table is meant to read as a table of percentages.
  assert.ok(Math.abs(sum - 1) < 1e-9, `FACET_WEIGHTS sums to ${sum} — rebalance the table, do not leave it drifting`);
  assert.equal(Object.keys(FACET_WEIGHTS).length, 9, 'a facet was added or removed without rebalancing the table');
});

test('facetWeights falls back per key, so a partial config overrides only what it names', () => {
  assert.deepEqual(facetWeights({}), FACET_WEIGHTS, 'an empty config is the stated default');
  assert.deepEqual(facetWeights(undefined), FACET_WEIGHTS, 'no config at all is the stated default');

  const tuned = facetWeights({ clustering: { similarity: { weights: { repos: 0.5, nonsenseFacet: 9 } } } });
  assert.equal(tuned.repos, 0.5, 'the named key is overridden');
  assert.equal(tuned.area, FACET_WEIGHTS.area, 'an unnamed key keeps its default');
  assert.equal(tuned.nonsenseFacet, undefined, 'an unknown key is ignored, never smuggled in as a facet');
});

test('the config default file is what facetWeights reads back', async () => {
  const { readFileSync } = await import('node:fs');
  const { CONFIG_DEFAULT_PATH } = await import('../lib/paths.mjs');
  const onDisk = JSON.parse(readFileSync(CONFIG_DEFAULT_PATH, 'utf8'));
  // The whole point of the config block is that tuning is a config edit, not a code edit. If the
  // shipped defaults ever stop matching the stated table, one of the two is lying about the metric.
  assert.deepEqual(facetWeights(onDisk), FACET_WEIGHTS,
    'config.default.json and FACET_WEIGHTS disagree — the shipped weights are not the documented ones');
});

test('custom weights passed through similarity() change the score', () => {
  const a = motif({ writeFiles: ['a.py'], readFiles: ['shared.py'], verificationSink: ['pytest <target>'] });
  const b = motif({ writeFiles: ['b.py'], readFiles: ['shared.py'], verificationSink: ['pytest <target>'] });

  const stated = similarity(a, b);
  // Same pair, weights that care about reading instead of writing: the disagreement on filesWritten
  // now costs almost nothing and the agreement on filesRead is almost everything.
  const readHeavy = similarity(a, b, { weights: { ...FACET_WEIGHTS, filesWritten: 0.01, filesRead: 0.9 } });
  assert.ok(readHeavy > stated,
    `weights must actually move the score (${readHeavy.toFixed(4)} vs ${stated.toFixed(4)})`);
  assert.equal(similarity(a, b, {}), stated, 'an opts object without weights is the stated default');
  assert.equal(similarity(a, b, { weights: FACET_WEIGHTS }), stated, 'passing the default explicitly is a no-op');
});

/**
 * The write facet is scored at BOTH grains and averaged. Scoring exact files alone reintroduces the
 * leaf fragmentation `writeBuckets` was added to fix, one level finer: two runs of one procedure
 * write `a_test.py` and `b_test.py` and agree on nothing. Pinned as an ordering, so it cannot be
 * satisfied by the pair merely being similar for other reasons.
 */
test('the write facet ranks identical files above a shared bucket above no agreement at all', () => {
  const win = (dir, file) => motif({
    writeFiles: [`web-app/appmain/frontend/src/${dir}/${file}`],
    writeBuckets: [`web-app/appmain/frontend`],
  });
  const sameFile = similarity(win('api', 'x.vue'), win('api', 'x.vue'));
  const sameBucket = similarity(win('api', 'x.vue'), win('worker-version-match', 'y.vue'));
  const nothing = similarity(
    motif({ writeFiles: ['web-app/billing/billing_common.py'], writeBuckets: ['web-app/billing'] }),
    motif({ writeFiles: ['go-services/cmd/worker/main.go'], writeBuckets: ['go-services/cmd/worker'] }),
  );
  assert.ok(sameFile > sameBucket, `the same file beats the same area (${sameFile.toFixed(4)} vs ${sameBucket.toFixed(4)})`);
  assert.ok(sameBucket > nothing, `the same area beats no overlap (${sameBucket.toFixed(4)} vs ${nothing.toFixed(4)})`);
});

/**
 * Grains are never compared across sides. One window profiled with file capture and one without is
 * the mid-migration case, and a file set scored against a directory set is near-zero by
 * construction — which would read as "wrote nothing in common" on the heaviest facet in the table.
 */
test('a pair that can only compare directories is scored on directories, not against a file set', () => {
  const withFiles = motif({ writeFiles: ['web-app/billing/billing_common.py'], writeBuckets: ['web-app/billing'] });
  const dirsOnly = motif({ writeBuckets: ['web-app/billing'] });
  const mixed = similarity(withFiles, dirsOnly);
  const bothDirsOnly = similarity(dirsOnly, dirsOnly);
  assert.equal(mixed, bothDirsOnly,
    'the file grain must drop out entirely when one side lacks it, not score the file set against the dir set');
});

// ─── the coverage floor: absence must not PROMOTE a pair ────────────────────────────────────────

/**
 * THE MEASUREMENT THIS ENCODES. Dropping an absent facet and renormalising stops absence from
 * PUNISHING a pair — but it hands the missing weight to whatever survived, and the facet that
 * survives every time is `shape`, which in this corpus is boilerplate: nearly every window is some
 * arrangement of explore→reproduce.
 *
 * Measured on the live corpus before the floor: pairs where NEITHER window wrote a file scored a
 * mean 0.160, against 0.109 for pairs where BOTH did. Content-free pairs outscored real ones, and
 * held 11.3% of everything above the threshold against a 6.6% share of the population. That is what
 * "the pairs look random" looks like from the labelling seat.
 */
test('a pair evidencing almost nothing cannot climb to the threshold on one boilerplate facet', () => {
  // Perfect agreement on `shape` and nothing else to say: no writes, no reads, no sink, no
  // surface, no terms. Under renormalise-only this scored a FULL 1.0, because shape was the whole
  // denominator as well as the whole numerator.
  const thin = { transitions: { 'explore>reproduce': 3 } };
  const unfloored = similarityDetail(motif(thin), motif(thin), { coverageFloor: 0 });
  assert.equal(Number(unfloored.score.toFixed(3)), 1, 'renormalise-only hands a one-facet pair the top score');

  const floored = similarityDetail(motif(thin), motif(thin));
  assert.ok(floored.score < SIMILARITY_THRESHOLD,
    `a pair evidencing ${(100 * floored.coverage).toFixed(0)}% of the table scored ${floored.score.toFixed(3)}`);
  assert.equal(floored.floored, true, 'and it must SAY the floor was applied, not just score lower');
});

test('a well-evidenced pair is untouched by the floor — it only ever clamps thin ones', () => {
  const rich = {
    writeFiles: ['web-app/billing/billing_common.py'], readFiles: ['web-app/billing/admin.py'],
    verificationSink: ['pytest'], integrationSurface: ['github', 'jira'], primaryAreas: ['messaging'],
    summaryTerms: new Set(['version', 'match', 'warning']), terms: new Set(['review', 'ticket-ref']),
    changedRepos: ['web-app'], transitions: { 'explore>patch': 2, 'patch>verify': 1 },
  };
  const a = motif(rich), b = motif(rich);
  assert.equal(similarityDetail(a, b).score, similarityDetail(a, b, { coverageFloor: 0 }).score,
    'the floor must be inert wherever the evidence is actually there');
  assert.equal(similarityDetail(a, b).floored, false);
});

/**
 * The floor is deliberately NOT set where it works best. 0.80 clears the write-free bias outright
 * (AUC 0.688 → 0.723, and the above-threshold share falls to the 6.6% population parity) but real
 * cross-session REVIEW pairs have a median coverage of 0.66 — so 0.80 pays for the fix by taxing
 * the most transferable procedure in the corpus. Two committed findings bound it from above, and
 * both are in this suite and cluster-motif's: the ticket-key normalisation result clears the
 * threshold by 0.007, and a disagreeing facet must keep lowering the score in the thin region,
 * which a floor above the disagreeing pair's own coverage would flatten.
 *
 * This test pins the value so raising it is a deliberate act with the trade-off in front of you.
 */
test('the default floor is the largest one that leaves both bounding findings intact', () => {
  assert.equal(COVERAGE_FLOOR, 0.64,
    'raising this taxes review pairs (median coverage 0.66); lowering it lets boilerplate back above the threshold');
});

test('the floor is configurable, and an out-of-range value falls back rather than corrupting the metric', () => {
  assert.equal(coverageFloor({}), COVERAGE_FLOOR, 'an empty config is the stated default');
  assert.equal(coverageFloor(undefined), COVERAGE_FLOOR);
  assert.equal(coverageFloor({ clustering: { similarity: { coverageFloor: 0.8 } } }), 0.8);
  assert.equal(coverageFloor({ clustering: { similarity: { coverageFloor: 0 } } }), 0,
    '0 is a legitimate setting — it restores the old renormalise-only behaviour');
  for (const bad of [-1, 2, 'high', null, NaN]) {
    assert.equal(coverageFloor({ clustering: { similarity: { coverageFloor: bad } } }), COVERAGE_FLOOR,
      `${String(bad)} must fall back, not be used`);
  }
});

test('similarity() and similarityDetail() cannot drift — one is the other\'s score', () => {
  const a = motif({ writeFiles: ['x/y.py'], verificationSink: ['pytest'], transitions: { 'explore>patch': 1 } });
  const b = motif({ writeFiles: ['x/z.py'], verificationSink: ['pytest'], transitions: { 'explore>patch': 1 } });
  assert.equal(similarity(a, b), similarityDetail(a, b).score);
});

test('unittest runs reach the verification sink, normalised like pytest', () => {
  const mk = (id, cmd) => profileSession(session(id, { steps: [bash('grep -rn x svc/'), write('/w/svc/a.py'), bash(cmd)] }));
  for (const cmd of [
    'cd docs/benchmark/xl/fixture/service && python3 -m unittest discover -s tests',
    'python -m unittest tests.test_x', 'python3.11 -m unittest',
  ]) assert.deepEqual(mk('s', cmd).verificationSink, ['unittest'], cmd);
  assert.deepEqual(mk('s', 'pytest tests/a.py').verificationSink, ['pytest <target>']);
});

test('profileSession carries finalRun: last conclusive test verdict, null when none', () => {
  const run = (stdout) => ({ ts, tool_name: 'Bash', tool_input: { command: 'node --test x' }, tool_response: { stdout, stderr: '' } });
  assert.equal(profileSession(session('fr-red', { steps: [run('# fail 0\n'), run('# fail 1\n')] })).finalRun, 'failure');
  assert.equal(profileSession(session('fr-green', { steps: [run('# fail 1\n'), run('# fail 0\n')] })).finalRun, 'success');
  assert.equal(profileSession(session('fr-none', { steps: [bash('ls')] })).finalRun, null);
});
