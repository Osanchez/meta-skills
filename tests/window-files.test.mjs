import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowFiles, pathsInCommand } from '../lib/window-files.mjs';

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const edit = (file_path) => ({ tool_name: 'Edit', tool_input: { file_path } });
const write = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
const grep = (pattern, path) => ({ tool_name: 'Grep', tool_input: { pattern, path } });

/** The whole session as one window — the default for every assertion that is not about slicing. */
const whole = (steps) => windowFiles({ startStep: 0, endStep: steps.length - 1 }, { steps });

test('a bash read command yields a READ file, with its parent directory', () => {
  const f = whole([bash("sed -n '1,80p' web-app/billing/billing_common.py")]);
  assert.deepEqual(f.readFiles, ['web-app/billing/billing_common.py']);
  assert.deepEqual(f.readDirs, ['web-app/billing']);
  assert.deepEqual(f.writeFiles, []);
});

test('Edit and Write tool steps yield WRITE files, never reads', () => {
  const f = whole([edit('web-app/appmain/views.py'), write('web-app/tests/test_views.py')]);
  assert.deepEqual(f.writeFiles, ['web-app/appmain/views.py', 'web-app/tests/test_views.py']);
  assert.deepEqual(f.writeDirs, ['web-app/appmain', 'web-app/tests']);
  assert.deepEqual(f.readFiles, []);
});

test('a compound command contributes paths from BOTH segments', () => {
  // The step types as a TEST run (pytest outranks grep), so both segments land on the read side —
  // the classification is the step's intent, and no bash verb is a write.
  const f = whole([bash('grep -rn hostname web-app/billing/billing_common.py && pytest tests/foo.py')]);
  assert.deepEqual(f.readFiles, ['tests/foo.py', 'web-app/billing/billing_common.py']);
});

test('a directory argument to grep is kept as a directory, not invented as a file', () => {
  const f = whole([bash('grep -rn showVersionWarning web-app/appmain/frontend/')]);
  assert.deepEqual(f.readFiles, []);
  assert.deepEqual(f.readDirs, ['web-app/appmain/frontend']);
});

test('a containerised run reaches the paths inside the quoted inner command', () => {
  const f = whole([bash("podman exec app-tools bash -lc 'cd /usr/src/app && pytest tests/worker/'")]);
  assert.deepEqual(f.readDirs, ['tests/worker']);
});

test('scratch and build trees are excluded — /tmp, the scratchpad, node_modules, dist, .git', () => {
  const f = whole([
    bash('cat /tmp/PROJ-10001-spec.md'),
    bash('cat /tmp/claude-1000/-home-testdev-dev-tools/abc/scratchpad/notes.md'),
    bash('cat node_modules/vitest/dist/index.mjs'),
    bash('cat web-app/dist/bundle.js'),
    bash('cat .git/config'),
    write('/tmp/out.json'),
  ]);
  assert.deepEqual(f.readFiles, []);
  assert.deepEqual(f.readDirs, []);
  assert.deepEqual(f.writeFiles, []);
});

test('.github survives the .git exclusion — a segment match, not a prefix match', () => {
  const f = whole([bash('cat .github/instructions/metaskills.instructions.md')]);
  assert.deepEqual(f.readFiles, ['.github/instructions/metaskills.instructions.md']);
});

test('an absolute home path is shortened to a repo-relative one', () => {
  const f = whole([
    edit('/home/testdev/web-app/appmain/views.py'),
    bash('cat /home/testdev/web-app/billing/billing_common.py'),
  ]);
  assert.deepEqual(f.writeFiles, ['web-app/appmain/views.py']);
  assert.deepEqual(f.readFiles, ['web-app/billing/billing_common.py']);
});

test('a window sees only ITS steps', () => {
  const steps = [
    bash('cat before/a.py'),
    bash('cat inside/b.py'),
    edit('inside/c.py'),
    bash('cat after/d.py'),
  ];
  const f = windowFiles({ startStep: 1, endStep: 2 }, { steps });
  assert.deepEqual(f.readFiles, ['inside/b.py']);
  assert.deepEqual(f.writeFiles, ['inside/c.py']);
  assert.equal(f.readFiles.concat(f.writeFiles).some((p) => p.startsWith('before/') || p.startsWith('after/')), false);
});

test('every array is sorted and deduped', () => {
  const steps = [
    bash('cat zeta/z.py'),
    bash('cat alpha/a.py'),
    bash('cat zeta/z.py'),
    bash("sed -n '1,5p' alpha/a.py"),
    edit('mid/m.py'),
    edit('mid/m.py'),
  ];
  const f = whole(steps);
  assert.deepEqual(f.readFiles, ['alpha/a.py', 'zeta/z.py']);
  assert.deepEqual(f.readDirs, ['alpha', 'zeta']);
  assert.deepEqual(f.writeFiles, ['mid/m.py']);
  for (const key of ['readFiles', 'writeFiles', 'readDirs', 'writeDirs']) {
    const arr = f[key];
    assert.deepEqual(arr, [...new Set(arr)].sort(), `${key} must be sorted and deduped`);
  }
});

test('a Grep tool step contributes its search directory, not its pattern', () => {
  const f = whole([grep('store_password', 'web-app/billing')]);
  assert.deepEqual(f.readDirs, ['web-app/billing']);
  assert.deepEqual(f.readFiles, []);
});

// ── The refusals. Each one is a shape the live corpus contains that a looser extractor admits. ──

test('a sed substitution is never mistaken for a directory', () => {
  // `s/foo/bar/` is slash-separated, ends in a slash, and every segment reads as a directory name.
  const r = pathsInCommand("sed -i 's/old_name/new_name/g' web-app/appmain/models.py");
  assert.deepEqual([...r.dirs], []);
  assert.deepEqual([...r.files], ['web-app/appmain/models.py']);
});

test('a commit message that ends in a real extension names no file', () => {
  const r = pathsInCommand('git commit -m "PROJ-10001: fix web-app/appmain/models.py"');
  assert.deepEqual([...r.files], []);
});

test('a URL is not a path, however well it ends', () => {
  const r = pathsInCommand('curl -s https://api.github.com/repos/example-org/web-app/pulls/1.json');
  assert.deepEqual([...r.files], []);
});

test('a heredoc body is script text, not commands naming files', () => {
  const r = pathsInCommand("python3 - <<'PY'\nimport os\nopen('web-app/secret.py').read()\nPY");
  assert.deepEqual([...r.files], []);
});

test('a redirect TARGET is generated output, not something the window read', () => {
  const r = pathsInCommand('npm run ms:eval > eval-results.json');
  assert.deepEqual([...r.files], []);
});

test('globs and shell variables are refused — they name something other than they read as', () => {
  const r = pathsInCommand('find web-app -name "*.py" && cat $HOME/config.yaml');
  assert.deepEqual([...r.files], []);
  assert.deepEqual([...r.dirs], []);
});

test('a bare word positional never becomes a directory', () => {
  // `find . -type f` offers `f`; requiring a separator is what refuses it.
  const r = pathsInCommand('find . -type f -newer package.json');
  assert.deepEqual([...r.dirs], []);
  assert.deepEqual([...r.files], ['package.json']);
});

test('one file spelled three ways is one path', () => {
  // The corpus really does write all three in one session, and three spellings of one file is a
  // false disagreement between two windows that both read it.
  const f = whole([
    bash('node --test ./tests/setup-isolated-state.mjs'),
    bash('cat tests/setup-isolated-state.mjs'),
    bash('cat /home/testdev/tests/setup-isolated-state.mjs'),
  ]);
  assert.deepEqual(f.readFiles, ['tests/setup-isolated-state.mjs']);
});

test('a file whose extension is off the list is dropped, never filed as a directory', () => {
  // `state/runs.jsonl` is a file; putting it in the directory set is worse than losing it, because
  // the directory sets are what a similarity facet compares.
  const f = whole([bash('grep -c motif state/runs.jsonl')]);
  assert.deepEqual(f.readFiles, []);
  assert.deepEqual(f.readDirs, []);
});

test('a bare home directory never reaches the path set', () => {
  const f = whole([bash('ls -la /home/testdev')]);
  assert.deepEqual(f.readDirs, []);
});

test('an absent or malformed window yields empty arrays rather than the whole session', () => {
  const steps = [bash('cat a/b.py')];
  assert.deepEqual(windowFiles({}, { steps }).readFiles, []);
  assert.deepEqual(windowFiles({ startStep: 0, endStep: 0 }, null).readFiles, []);
  assert.deepEqual(windowFiles({ startStep: 0, endStep: 0 }, { steps: [] }).writeDirs, []);
});

// ── shell redirects, and the repo a window CHANGED ──────────────────────────────────────────────

/**
 * `stepIntent` can never return EDIT/WRITE for a Bash step — `verbIntent` types by command verb,
 * and no verb means "created a file". So a heredoc write typed as a READ. Measured on the live
 * corpus: 93 shell-redirect writes across 68 distinct files, against 129 write references from
 * every other source combined. The redirect TARGET is unambiguous in the text, so it is read from
 * the operator rather than inferred from the verb.
 */
test('a shell redirect is a write, not a read', () => {
  const w = windowFiles({ startStep: 0, endStep: 3 }, {
    steps: [
      { tool_name: 'Bash', tool_input: { command: "cat > web-app/billing/worker.py <<'EOF'" } },
      { tool_name: 'Bash', tool_input: { command: 'printf x >> docs/notes.md' } },
      { tool_name: 'Bash', tool_input: { command: "sed -n '1,20p' web-app/billing/other.py" } },
      { tool_name: 'Bash', tool_input: { command: 'node build.mjs > /dev/null 2>&1' } },
    ],
  });
  assert.ok(w.writeFiles.includes('web-app/billing/worker.py'), 'heredoc target is a write');
  assert.ok(w.writeFiles.includes('docs/notes.md'), '>> is a write');
  assert.ok(!w.readFiles.includes('web-app/billing/worker.py'), 'and NOT also a read');
  assert.ok(w.readFiles.includes('web-app/billing/other.py'), 'a real read still reads');
  assert.ok(!w.writeFiles.some((f) => f.includes('null')), '/dev/null is not a file');
  assert.ok(!w.writeFiles.some((f) => f === '1'), '2>&1 is not a redirect target');
});
