/**
 * skill-touch.test.mjs — the repos a skill touches, from files/scripts, not keyword hits.
 *
 * A repo is here because the skill's TESTS name it, or because a path in its BODY resolves to that
 * checkout ON DISK — the rule that puts `docker/stack/…` in dev-tools and `billing/…` in
 * web-app without a per-path guess. `repoRoots` is injected so the disk resolution runs against a
 * fixture layout rather than the machine's real checkouts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { skillTouch, scriptsInText, pathsInText } from '../lib/skill-touch.mjs';

function fixtureRepos(files) {
  const base = mkdtempSync(join(tmpdir(), 'touch-'));
  const roots = {};
  for (const [repo, paths] of Object.entries(files)) {
    const root = join(base, repo);
    roots[repo] = root;
    for (const p of paths) {
      const abs = join(root, p);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, '');
    }
  }
  return { base, roots };
}

test('repos come from test requiredFiles (authoritative) and are canonicalised', () => {
  const specs = [{ expect: { requiredFiles: { 'web-app': ['x.sql'], 'shared-lib': ['pyproject.toml'] } } }];
  const t = skillTouch({ content: '', specs, repoRoots: {} });
  assert.deepEqual(t.repos, ['shared-lib', 'web-app']);
  assert.equal(t.sources.tests, true);
  assert.equal(t.sources.body, false);
});

test('a body path is attributed to the checkout it actually EXISTS under', (t) => {
  const { base, roots } = fixtureRepos({
    'dev-tools': ['docker/stack/worker-svc/README.md', 'scripts/x.mjs'],
    'web-app': ['billing/WorkerFunctions.py'],
  });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const body = 'Run docker/stack/worker-svc/README.md steps and edit billing/WorkerFunctions.py.';
  const r = skillTouch({ content: body, specs: [], repoRoots: roots });
  assert.deepEqual(r.repos, ['dev-tools', 'web-app'], 'each path resolves to its own checkout');
  assert.equal(r.sources.body, true);
});

test('a skill that touches nothing registered reports no repos, not a false one', () => {
  const r = skillTouch({ content: 'Advisory guidance in prose only.', specs: [], repoRoots: {} });
  assert.deepEqual(r.repos, []);
  assert.equal(r.sources.tests, false);
  assert.equal(r.sources.body, false);
});

test('scriptsInText pulls REAL command invocations and never a SQL keyword or a bare filename', () => {
  const md = [
    '```bash', 'npm run ai:sync', 'podman exec app-tools pytest tests/x.py', './scripts/build.sh', '```',
    '```sql', 'create or replace view reporting.view_x as select 1;', '```',
    'Run `migrate_app` after editing.',
  ].join('\n');
  const scripts = scriptsInText(md);
  assert.ok(scripts.includes('npm run ai:sync'));
  assert.ok(scripts.some((v) => v.startsWith('podman exec pytest')));
  assert.ok(scripts.includes('migrate_app'));
  for (const noise of ['create', 'select', 'view', 'replace']) assert.ok(!scripts.includes(noise), `"${noise}" is not a script`);
});

test('pathsInText takes real dir/dir/file.ext paths and drops bare words, URLs and scratch', () => {
  const paths = pathsInText('edit billing/models.py and sqlscripts/views/v.sql, not models.py, '
    + 'see https://example.test/a/b.json and /tmp/out.txt');
  assert.ok(paths.includes('billing/models.py'));
  assert.ok(paths.includes('sqlscripts/views/v.sql'));
  assert.ok(!paths.some((p) => p.includes('example.test')));
  assert.ok(!paths.some((p) => p.startsWith('tmp/')));
  assert.ok(!paths.includes('models.py'));
});
