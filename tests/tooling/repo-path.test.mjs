/**
 * repo-path.test.mjs — one answer to "where is this repo", asserted against the way it broke.
 *
 * The reported failure: an agent read repos.conf (the checked-in default `~/projects/web-app`),
 * found nothing there, and reported web-app as not cloned — while repos.local.conf, which only one
 * bash script ever read, had the real path all along.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonical, candidates, resolveRepoPath, brokenOverride, ALIASES } from '../../tooling/repo-path.mjs';

/** A fake devtools root with whichever registries a case needs, plus real checkout dirs. */
function fixture({ conf, localConf, personalEnv, yaml, checkouts = [] }) {
  const root = mkdtempSync(join(tmpdir(), 'app-repopath-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  for (const c of checkouts) mkdirSync(join(home, c), { recursive: true });
  if (conf) writeFileSync(join(root, 'repos.conf'), conf);
  if (localConf) writeFileSync(join(root, 'repos.local.conf'), localConf);
  if (yaml) { mkdirSync(join(root, '.ai-shared/context'), { recursive: true }); writeFileSync(join(root, '.ai-shared/context/repos.yaml'), yaml); }
  if (personalEnv) { mkdirSync(join(root, '.ai-shared/personal'), { recursive: true }); writeFileSync(join(root, '.ai-shared/personal/repo-roots.env'), personalEnv); }
  return { root, home, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('canonical names: no aliases ship, names are case-folded, and unknown names pass through', () => {
  assert.deepEqual(ALIASES, {}, 'no repo aliases are built in; a repo resolves by its own name');
  assert.equal(canonical('WEB-APP'), 'web-app');
  assert.equal(canonical(' my-app '), 'my-app');
  // An unknown repo passes through rather than resolving to something else entirely.
  assert.equal(canonical('brand-new-repo'), 'brand-new-repo');
});

test('a DEFAULT that is wrong for this machine falls through — the reported bug', () => {
  // repos.conf ships a default layout. That is correct for many developers and simply not
  // where a WSL checkout lives; it must not shadow the repo that is really there.
  const f = fixture({
    conf: 'web-app=/nonexistent/projects/web-app\n',
    yaml: `repos:\n  web-app:\n    root: ${process.cwd()}\n`,
  });
  try {
    const hit = resolveRepoPath('web-app', { root: f.root, env: {} });
    assert.ok(hit, 'must fall through the missing default to the real one');
    assert.equal(hit.path, process.cwd());
    assert.ok(hit.skipped.some((c) => /projects/.test(c.path)),
      'the default that was tried and missed is reported, not hidden');
  } finally { f.cleanup(); }
});

test('an EXPLICIT override that points nowhere stops the search and names the file to fix', () => {
  // The opposite of a default: someone stated where this repo is. Falling through to a lucky guess
  // would hide their typo and send them debugging the symptom instead of the line they wrote.
  const f = fixture({
    localConf: 'web-app=/nonexistent/typo\n',
    conf: `web-app=${process.cwd()}\n`,
  });
  try {
    assert.equal(resolveRepoPath('web-app', { root: f.root, env: {} }), null,
      'must NOT quietly fall through to the repos.conf default');
    const bad = brokenOverride('web-app', { root: f.root, env: {} });
    assert.equal(bad.source, 'repos.local.conf');
    assert.match(bad.path, /typo/);
  } finally { f.cleanup(); }
});

test('the JS resolver and the MCP daemon classify the same sources the same way', () => {
  // Both must agree on which sources are explicit; a split here reintroduces the drift this
  // consolidation removed, with the daemon and the CLI disagreeing about one repo.
  const f = fixture({ conf: 'web-app=/a\n', localConf: 'web-app=/b\n', personalEnv: 'METASKILLS_REPO_ROOT_WEB_APP=/c\n',
    yaml: 'repos:\n  web-app:\n    root: /d\n' });
  try {
    const byExplicit = candidates('web-app', { root: f.root, env: { METASKILLS_REPO_ROOT_WEB_APP: '/e' } })
      .map((c) => [c.source, !!c.explicit]);
    assert.deepEqual(byExplicit.map(([, e]) => e), [true, true, true, false, false, false],
      'env, personal env file and repos.local.conf are explicit; repos.conf, repos.yaml and ~/<name> are defaults');
  } finally { f.cleanup(); }
});

test('a lower-precedence stale entry is simply never consulted', () => {
  const f = fixture({
    localConf: `web-app=${process.cwd()}\n`,
    conf: 'web-app=/nonexistent/projects/web-app\n',
  });
  // repos.local.conf wins outright, so repos.conf is never even tried.
  try {
    const hit = resolveRepoPath('web-app', { root: f.root, env: {} });
    assert.equal(hit.source, 'repos.local.conf');
    assert.deepEqual(hit.skipped, [], 'nothing was tried before the winner');
    // It still appears in the full candidate list, which is what --explain prints.
    assert.ok(candidates('web-app', { root: f.root, env: {} }).some((c) => /projects/.test(c.path)));
  } finally { f.cleanup(); }
});

test('precedence order is env, personal env file, local conf, conf, yaml, convention', () => {
  const f = fixture({
    conf: 'web-app=/c\n', localConf: 'web-app=/lc\n',
    personalEnv: 'METASKILLS_REPO_ROOT_WEB_APP=/pe\n',
    yaml: 'repos:\n  web-app:\n    root: /y\n',
  });
  try {
    const order = candidates('web-app', { root: f.root, env: { METASKILLS_REPO_ROOT_WEB_APP: '/e' } }).map((c) => c.path);
    assert.deepEqual(order.slice(0, 5), ['/e', '/pe', '/lc', '/c', '/y']);
    assert.match(order[5], /web-app$/, 'the ~/<name> convention is the last resort');
  } finally { f.cleanup(); }
});

test('the personal MCP env file is read from DISK, since an agent shell never has it exported', () => {
  // This is exactly how the daemon and the CLI drifted: the daemon loads the file, a subagent's
  // shell does not, so anything relying on process.env alone saw nothing.
  const f = fixture({ personalEnv: `METASKILLS_REPO_ROOT_SHARED_LIB=${process.cwd()}\n` });
  try {
    const hit = resolveRepoPath('shared-lib', { root: f.root, env: {} });
    assert.equal(hit.source, '.ai-shared/personal/repo-roots.env');
  } finally { f.cleanup(); }
});

test('an unresolvable repo returns null rather than a plausible path that is not there', () => {
  const f = fixture({ conf: 'web-app=/nope\n' });
  try {
    assert.equal(resolveRepoPath('definitely-not-cloned', { root: f.root, env: {} }), null);
  } finally { f.cleanup(); }
});

test('comment lines and inline comments in a .conf never become paths', () => {
  const f = fixture({
    conf: '# web-app=/commented-out\nweb-app=' + process.cwd() + '   # trailing note\n',
  });
  try {
    const hit = resolveRepoPath('web-app', { root: f.root, env: {} });
    assert.equal(hit.path, process.cwd());
  } finally { f.cleanup(); }
});
