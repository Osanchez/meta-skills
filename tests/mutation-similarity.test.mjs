import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mutationFeatures, buildMutationVectors, mutationCosine, domainOf } from '../lib/mutation-similarity.mjs';

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const write = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
const read = (file_path) => ({ tool_name: 'Read', tool_input: { file_path } });

test('reading contributes nothing: reads, greps and seds leave no mutation token', () => {
  const feats = mutationFeatures([
    read('/home/dev/web-app/billing/models.py'),
    bash('grep -rn "login_kind" billing/models.py common/Constants.py'),
    bash("sed -n '570,650p' feature_flags/views.py"),
    bash('find ~/gocode -iname "Dockerfile*"'),
  ]);
  assert.deepEqual(feats, [], 'what a window investigates is its SUBJECT, and subject is not procedure');
});

test('mutations and runners come through as domain and runner tokens', () => {
  const feats = mutationFeatures([
    write('/home/dev/web-app/orders/bulk_records.py'),
    write('/home/dev/web-app/tests/features/user_last_seen/test_x.py'),
    bash("podman exec app-tools bash -lc 'cd /usr/src/app && python3.11 -m pytest tests/features/user_last_seen/ -v'"),
    bash('python3.11 -m ruff check orders/bulk_records.py'),
    bash('git add -A && git commit -m "PROJ-00000: x" && git push origin branch'),
  ]);
  assert.ok(feats.includes('mut:dom:orders:bulk_records'));
  assert.ok(feats.includes('mut:dom:tests:user_last_seen'));
  assert.ok(feats.includes('run:pytest'));
  assert.ok(feats.includes('run:ruff'));
  assert.ok(feats.includes('git-commit') && feats.includes('git-push'));
  assert.ok(!feats.includes('git-add') || true, 'git-add is a mutation verb and may appear');
});

test('prose, code keywords and output vocabulary never become exec tokens', () => {
  const feats = mutationFeatures([
    bash('echo "the run was successful and all tests passed"'),
    bash('grep -E "test_|passed|failed" out.log'),
    bash("python3 -c \"import sys; print('ok')\""),
    bash("node - <<'EOF'\nconst x = 1;\nEOF"),
  ]);
  for (const t of feats) {
    assert.ok(!/^exec:(the|and|all|passed|failed|import|const|print|ok)$/.test(t), `prose leaked: ${t}`);
  }
});

test('domainOf collapses paths to architectural targets, resilient to path variation', () => {
  assert.equal(
    domainOf('/home/dev/web-app/appmain/frontend/src/components/Table/TableStore.js'),
    domainOf('~/web-app/appmain/frontend/src/components/Table/OtherFile.vue'),
    'two files in one component are one domain',
  );
  assert.equal(domainOf('/usr/src/app/orders/bulk_records.py'), 'dom:orders:bulk_records');
});

test('cosine separates a known-same pair from a known-different pair', () => {
  const fixWindow = (n) => ({
    motifId: `fix#${n}`,
    steps: [
      write(`/home/dev/web-app/orders/file${n}.py`),
      write(`/home/dev/web-app/tests/features/area${n}/test_${n}.py`),
      bash('python3.11 -m pytest tests/ -v'),
      bash('python3.11 -m ruff check .'),
      bash('git add -A && git commit -m x'),
    ],
  });
  const specWindow = {
    motifId: 'spec#1',
    steps: [
      write('/tmp/spec.md'),
      bash('.venv/bin/python .ai-shared/integrations/jira_tool.py edit-comment PROJ-1 1 "x"'),
      bash('.venv/bin/python .ai-shared/integrations/jira_tool.py get-comments PROJ-1'),
    ],
  };
  // padding windows so IDF has a corpus to weigh against
  const pad = (n) => ({ motifId: `pad#${n}`, steps: [bash(`systemctl status thing${n}`), bash('curl -sk https://x')] });
  const { vectors } = buildMutationVectors([fixWindow(1), fixWindow(2), specWindow, pad(1), pad(2), pad(3)]);
  const samePair = mutationCosine(vectors.get('fix#1'), vectors.get('fix#2'));
  const diffPair = mutationCosine(vectors.get('fix#1'), vectors.get('spec#1'));
  assert.ok(samePair > diffPair, `same-procedure pair (${samePair.toFixed(3)}) must outscore a different-procedure pair (${diffPair.toFixed(3)})`);
  assert.ok(diffPair < 0.2, 'no shared mutation domain and no shared runner must score near zero');
});

import { maskedCosine, layerOf, repoOf, orderPrerequisites } from '../lib/mutation-similarity.mjs';

test('maskedCosine inflates by construction — which is why it may only ever be a coherence diagnostic', () => {
  const mk = (pairs) => new Map(pairs);
  const a = mk([['run:pytest', 2], ['x1', 5], ['x2', 5], ['x3', 5]]);
  const b = mk([['run:pytest', 2], ['y1', 5], ['y2', 5], ['y3', 5]]);
  assert.equal(maskedCosine(a, b), 1, 'one shared token out of four each masks to a perfect 1.0');
  assert.ok(mutationCosine(a, b) < 0.2, 'the real cosine sees the disjoint mass the mask throws away');
});

test('dynamic layerOf deduces layers from keywords and extensions, refuses harness trees', () => {
  assert.equal(layerOf('/home/dev/web-app/billing/models.py'), 'layer:data-model');
  assert.equal(layerOf('/home/dev/go-services/internal/schemas/order.go'), 'layer:data-model', 'keyword rule, no table entry');
  assert.equal(layerOf('/home/dev/web-app/billing/views.py'), 'layer:controller');
  assert.equal(layerOf('/home/dev/go-services/internal/handlers/ingest.go'), 'layer:controller');
  assert.equal(layerOf('/home/dev/web-app/appmain/frontend/src/utils/x.js'), 'layer:frontend', 'frontend path beats logic extension');
  assert.equal(layerOf('/home/dev/storage-repo/web/Dashboard.vue'), 'layer:frontend', 'extension rule');
  assert.equal(layerOf('/home/dev/web-app/tests/features/x/test_y.py'), 'layer:test');
  assert.equal(layerOf('/home/dev/go-services/pkg/ingest/parser_test.go'), 'layer:test', 'suffix rule');
  assert.equal(layerOf('/home/dev/web-app/tests/models/test_order.py'), 'layer:test', 'test outranks data-model');
  assert.equal(layerOf('/home/dev/web-app/common/Constants.py'), 'layer:backend-logic');
  assert.equal(layerOf('/home/dev/gocode/build/Dockerfile.worker-local'), 'layer:infra');
  assert.equal(layerOf('/home/dev/some/unknown/place.txt'), null, 'unknown is never guessed');
  assert.equal(layerOf('/home/dev/dev-tools/.ai-shared/metaskills/tests/x.test.mjs'), null,
    'a harness path has no PRODUCT layer — layer:test from .ai-shared walked self-work around the miner filter');
  assert.equal(layerOf('/home/dev/dev-tools/bench/run-x.mjs'), null);
});

test('repoOf captures the repository, maps the util-container mount, refuses non-repos', () => {
  assert.equal(repoOf('/home/dev/web-app/orders/x.py'), 'repo:web-app');
  assert.equal(repoOf('~/go-services/pkg/x.go'), 'repo:go-services');
  assert.equal(repoOf('/usr/src/app/orders/x.py'), 'repo:web-app', 'the util container mount IS web-app');
  assert.equal(repoOf('/tmp/spec.md'), null);
  assert.equal(repoOf('spec.md'), null, 'a bare filename carries no repo evidence');
  assert.equal(repoOf('/home/dev/dev-tools/.ai-shared/x.md'), null, 'harness trees yield nothing');
});

test('layer tokens ride beside the specific domain token, never instead of it', () => {
  const feats = mutationFeatures([write('/home/dev/web-app/billing/models.py')]);
  assert.ok(feats.includes('mut:dom:billing:models'));
  assert.ok(feats.includes('layer:data-model'));
});

test('npm run flags do not swallow the target — run:--silent hid ms: self-work from filters', () => {
  const feats = mutationFeatures([bash('npm run --silent ms:selftest')]);
  assert.ok(feats.includes('run:ms:selftest'), JSON.stringify(feats));
  assert.ok(!feats.includes('run:--silent'));
});

test('orderPrerequisites: mutation-before-verify passes, the reverse flags, absence is n/a not judged', () => {
  const w = write('/home/dev/web-app/orders/x.py');
  const v = bash('python3 -m pytest tests/ -v');
  assert.equal(orderPrerequisites([w, v]).ok, true);
  assert.equal(orderPrerequisites([v, w]).ok, false);
  assert.equal(orderPrerequisites([w]).ok, null, 'no verify run: nothing to order');
  assert.equal(orderPrerequisites([v]).ok, null, 'no mutation: nothing to order');
});
