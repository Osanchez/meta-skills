/**
 * eval-harness.test.mjs — the EVALUATION harness abstraction.
 *
 * What is worth pinning here is not "does the argv look right" but the properties that, when they
 * broke before, produced a confident wrong number: a control arm that silently saw every skill, a
 * multi-repo test quietly degraded to one repo, and spend in one unit rendered as another.
 *
 * Nothing here spawns an agent. Isolation is filesystem work, so it can be asserted for real.
 */

import { APP_ROOT } from '../../lib/paths.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import {
  getHarness, assertHarnessSupports, HARNESSES, DEFAULT_HARNESS,
  HarnessUnsupportedError, IsolationError,
  kiroWorkspaceSteering, KIRO_WORKSPACE_STEERING, kiroUsageFromSessions,
} from '../../bench/lib/eval-harness.mjs';
import { runDirName, newestEvalIdIn, formatSpend } from '../../bench/run-skill-test.mjs';
import { collectTree, snapshotTree } from '../../bench/lib/score.mjs';
import { addSkillFreeWorktree } from '../../bench/lib/worktree.mjs';

const SKILL = 'write-regression-probe'; // a real skill, so isolation copies real content

test('both harnesses are registered and claude-code is the default', () => {
  assert.deepEqual(HARNESSES, ['claude-code', 'kiro-cli']);
  assert.equal(DEFAULT_HARNESS, 'claude-code');
  assert.equal(getHarness().id, 'claude-code');
  assert.throws(() => getHarness('http-gateway'), /unknown harness/);
});

test('an unknown harness names the valid options rather than falling back', () => {
  assert.throws(() => getHarness('gpt'), /expected one of: claude-code, kiro-cli/);
});

test('capabilities are declared honestly per harness — and they now match', () => {
  // Parity pass (2026-10-02): Kiro reaches extra repos through a workspace steering file, loads no
  // MCP servers, and reports exact credits and turns from its session sidecar. Only the billing
  // unit still differs, and that is a fact about the vendor, not the harness.
  const kiro = getHarness('kiro-cli').capabilities;
  const claude = getHarness('claude-code').capabilities;
  for (const k of ['multiRepo', 'perRunMcp', 'structuredUsage']) assert.equal(kiro[k], claude[k], k);
  assert.equal(kiro.spendUnit, 'credits');
  assert.equal(claude.spendUnit, 'usd');
});

test('a multi-repo test is accepted by every harness', () => {
  const spec = { name: 'bumps-all', repos: ['shared-lib', 'web-app'] };
  for (const id of HARNESSES) assert.equal(assertHarnessSupports(getHarness(id), spec), true);
});

test('a single-repo test is accepted by every harness', () => {
  const spec = { name: 'probe', repos: ['web-app'] };
  for (const id of HARNESSES) assert.equal(assertHarnessSupports(getHarness(id), spec), true);
});

test('claude-code isolate() builds a private config dir holding EXACTLY the skill under test', () => {
  const iso = getHarness('claude-code').isolate(SKILL);
  try {
    const root = iso.env.CLAUDE_CONFIG_DIR;
    assert.ok(root, 'CLAUDE_CONFIG_DIR is what relocates skills');
    assert.deepEqual(readdirSync(join(root, 'skills')), [SKILL]);
    assert.deepEqual(iso.installed, [SKILL]);
    // The developer's own skills directory is NEVER the thing being mutated — that was the whole
    // point of replacing the clear/restore mechanism.
    assert.ok(!root.startsWith(join(process.env.HOME || '', '.claude')));
  } finally { iso.cleanup(); }
});

test('claude-code isolate(null) yields an EMPTY skills dir — the control arm', () => {
  const iso = getHarness('claude-code').isolate(null);
  try {
    assert.deepEqual(readdirSync(join(iso.env.CLAUDE_CONFIG_DIR, 'skills')), []);
    assert.deepEqual(iso.installed, []);
  } finally { iso.cleanup(); }
});

test('isolate() cleanup removes the whole config dir', () => {
  const iso = getHarness('claude-code').isolate(SKILL);
  const root = iso.env.CLAUDE_CONFIG_DIR;
  iso.cleanup();
  assert.equal(existsSync(root), false);
});

test('kiro-cli isolate(): a per-run HOME with no MCP servers, no global skills, nothing for openskills to fall back to', () => {
  // The developer's ~/.kiro used to be linked through whole, and with it their global MCP servers —
  // while Claude ran under --strict-mcp-config with none. Only cli.json may come across now.
  const iso = getHarness('kiro-cli').isolate(null);
  try {
    assert.ok(iso.env.HOME);
    assert.equal(existsSync(join(iso.env.HOME, '.claude', 'skills')), false);
    assert.equal(existsSync(join(iso.env.HOME, '.kiro', 'skills')), false);
    assert.equal(existsSync(join(iso.env.HOME, '.kiro', 'settings', 'mcp.json')), false, 'no MCP servers');
    assert.equal(existsSync(join(iso.env.HOME, '.kiro', 'agents')), false, 'no global agents');
    assert.equal(lstatSync(join(iso.env.HOME, '.kiro')).isSymbolicLink(), false, '.kiro is a real per-run dir, not a link to the real one');
    assert.ok(existsSync(join(iso.env.HOME, '.kiro', 'sessions', 'cli')), 'sessions land here, where the run is read back from');
  } finally { iso.cleanup(); }
});

/** A real git repo. The scoring tests below use a LINKED worktree of it, because that is what a
 *  trial runs in: an ignore rule that worked in a plain repo silently did nothing in a worktree. */
function gitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'evalharness-wt-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'seed'], { cwd: dir });
  return dir;
}

const untracked = (dir) => execFileSync('git', ['ls-files', '--others', '--exclude-standard'],
  { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean);

test('kiro-cli prepareWorktree delivers the skill the way Kiro loads skills itself, and drops project MCP in both arms', () => {
  const wt = gitRepo();
  try {
    mkdirSync(join(wt, '.kiro', 'settings'), { recursive: true });
    writeFileSync(join(wt, '.kiro', 'settings', 'mcp.json'), '{"mcpServers":{"x":{}}}');
    getHarness('kiro-cli').prepareWorktree(wt, SKILL);
    assert.deepEqual(readdirSync(join(wt, '.kiro', 'skills')), [SKILL], 'native .kiro/skills, exactly one');
    assert.ok(existsSync(join(wt, '.kiro', 'skills', SKILL, 'SKILL.md')));
    // What real use in a synced repo has: the openskills copy and the ai:sync block, for THIS skill only.
    assert.deepEqual(readdirSync(join(wt, '.claude', 'skills')), [SKILL]);
    const block = readFileSync(join(wt, '.kiro', 'steering', 'available-skills.md'), 'utf8');
    assert.match(block, /check if any of the available skills below can help/);
    assert.equal((block.match(/<name>/g) || []).length, 1, 'only the installed skill is listed');
    assert.match(block, /skills\/&lt;skill&gt;\/tests\//, 'descriptions escaped by the real renderer');
    assert.equal(existsSync(join(wt, '.kiro', 'settings', 'mcp.json')), false, 'project MCP config removed');

    const ctl = gitRepo();
    mkdirSync(join(ctl, '.kiro', 'settings'), { recursive: true });
    writeFileSync(join(ctl, '.kiro', 'settings', 'mcp.json'), '{}');
    getHarness('kiro-cli').prepareWorktree(ctl, null);
    assert.equal(existsSync(join(ctl, '.kiro', 'settings', 'mcp.json')), false, 'and in the control arm too');
    rmSync(ctl, { recursive: true, force: true });
  } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('kiro-cli lists extra repos in a steering file for the run only — the --add-dir counterpart', () => {
  assert.match(kiroWorkspaceSteering(['/wt/web-app', '/wt/shared-lib']), /- \/wt\/web-app\n- \/wt\/shared-lib/);
  assert.match(KIRO_WORKSPACE_STEERING, /^\.kiro\/steering\//);
});

test('kiro usage comes from the session sidecar: exact credits and turns, tokens unknown', () => {
  const sidecar = JSON.stringify({ session_state: { conversation_metadata: { user_turn_metadatas: [
    { input_token_count: 0, metering_usage: [{ value: 0.25, unit: 'credit' }, { value: 0.5, unit: 'credit' }] },
  ] } } });
  const jsonl = ['{"kind":"AssistantMessage"}', '{"kind":"ToolResults"}', '{"kind":"AssistantMessage"}'].join('\n');
  assert.deepEqual(kiroUsageFromSessions([{ sidecar, jsonl }]), { credits: 0.75, costUsd: null, spendUnit: 'credits', turns: 2, total: null });
  assert.equal(kiroUsageFromSessions([{ sidecar: '{}', jsonl }]), null, 'no metering is unknown, not zero');
});

test('the delivery files are INVISIBLE to the scorer — they are not the agent\'s work', () => {
  // collectTree appends every untracked file's full CONTENT to the diff the EXPECT patterns match
  // against. Measured before this was fixed: the injected SKILL.md tripped write-db-tests' rule
  // `must not be an unimplemented stub` on its own prose, failing the SKILL arm and only that arm.
  const repo = gitRepo();
  writeFileSync(join(repo, 'AGENTS.md'), 'intro\n<available_skills>\n<skill><name>x</name></skill>\n</available_skills>\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'agents'], { cwd: repo });
  const wt = addSkillFreeWorktree(repo, 'HEAD', { label: 'scope' });
  try {
    getHarness('kiro-cli').prepareWorktree(wt.path, SKILL);
    const baseline = snapshotTree(wt.path);
    // Before the agent: the harness stripped AGENTS.md and delivered a skill. None of it is scored.
    assert.deepEqual(collectTree(wt.path, baseline).touched, []);
    // A file the AGENT writes must still be seen, or the exclusion has broken the measurement.
    writeFileSync(join(wt.path, 'agent_output.py'), 'def f():\n    return 1\n');
    assert.deepEqual(collectTree(wt.path, baseline).touched, ['agent_output.py']);
    // And a harness-touched file the agent changes AGAIN is the agent's change.
    writeFileSync(join(wt.path, 'AGENTS.md'), 'rewritten by the agent\n');
    assert.ok(collectTree(wt.path, baseline).touched.includes('AGENTS.md'));
    // The delivery files are also kept out of git's own view, so the agent's `git status` is clean.
    assert.ok(!collectTree(wt.path).touched.some((f) => f.startsWith('.kiro/skills/') || f.startsWith('.claude/skills/')));
  } finally { wt.cleanup(); rmSync(repo, { recursive: true, force: true }); }
});

test('kiro-cli prepareWorktree(null) delivers nothing and ASSERTS the tree is skill-free', () => {
  const wt = gitRepo();
  try {
    getHarness('kiro-cli').prepareWorktree(wt, null);
    assert.equal(existsSync(join(wt, '.kiro', 'skills')), false);

    // And it must THROW rather than proceed if a skill survived into the control's worktree —
    // a contaminated baseline still produces a plausible number, which is the worst outcome.
    mkdirSync(join(wt, '.claude', 'skills', 'leaked-skill'), { recursive: true });
    assert.throws(() => getHarness('kiro-cli').prepareWorktree(wt, null), (err) => {
      assert.ok(err instanceof IsolationError);
      assert.match(err.message, /refusing to measure a broken control/);
      assert.match(err.message, /leaked-skill/);
      return true;
    });
  } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('claude-code argv carries one --add-dir per extra repo, and none when single-repo', () => {
  const a = getHarness('claude-code').buildArgs('do it', { cfg: '/tmp/c.json', addDirs: ['/wt/a', '/wt/b'] });
  assert.deepEqual(a.filter((x) => x === '--add-dir').length, 2);
  assert.ok(a.includes('/wt/a') && a.includes('/wt/b'));
  const b = getHarness('claude-code').buildArgs('x', { cfg: '/tmp/c.json', addDirs: [] });
  assert.equal(b.filter((x) => x === '--add-dir').length, 0);
});

test('kiro-cli argv trusts tools (or it cannot edit) and never wraps (or output corrupts)', () => {
  const args = getHarness('kiro-cli').buildArgs('do it', { model: 'auto' });
  assert.ok(args.includes('-a'), 'evaluation must let the agent write, unlike authoring');
  assert.deepEqual(args.slice(0, 2), ['chat', '--no-interactive']);
  assert.ok(args.includes('-w') && args.includes('never'));
  assert.equal(args.at(-1), 'do it', 'the prompt is the trailing positional');
});

test('spend is never rendered in the wrong unit, and unknown never renders as free', () => {
  // Dollars, when the harness actually reports dollars.
  assert.match(formatSpend({ usage: { total: 12345, costUsd: 1.5 }, durationMs: 4000 }), /\$1\.50/);
  // Credits are NOT dollars — rendering them as $0.00 would claim a free measurement.
  const credits = formatSpend({ usage: { credits: 0.09, costUsd: null }, durationMs: 4000 });
  assert.match(credits, /0\.09 credits \(unpriced\)/);
  assert.ok(!credits.includes('$'), 'credits must never be printed with a dollar sign');
  // No usage at all is "unknown", never zero.
  assert.match(formatSpend({ usage: null, durationMs: 1000 }), /spend unknown/);
});

test('run directories are namespaced by evalId so a later session cannot overwrite an earlier one', () => {
  // The exact bug: a 1-run --skip-agent smoke replaced run1 of a paid-for 3-run session, and the
  // result read back as "K=2, consistency not measurable".
  assert.equal(runDirName('lift-x-2026-01-01T00-00-00-000Z', 2), 'lift-x-2026-01-01T00-00-00-000Z__run2');
  assert.notEqual(runDirName('sessionA', 1), runDirName('sessionB', 1));
  // Legacy flat layout still addressable when no evalId is known.
  assert.equal(runDirName(null, 1), 'run1');
});

test('newestEvalIdIn picks the latest session and ignores legacy flat run dirs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evalharness-cond-'));
  try {
    for (const n of ['lift-x-2026-01-01T00-00-00-000Z__run1', 'lift-x-2026-06-01T00-00-00-000Z__run1', 'run1']) {
      mkdirSync(join(dir, n), { recursive: true });
      writeFileSync(join(dir, n, 'verification.json'), '{}');
    }
    assert.equal(newestEvalIdIn(dir), 'lift-x-2026-06-01T00-00-00-000Z');
    assert.equal(newestEvalIdIn(join(dir, 'nope')), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the skill arm gets the PACKAGE — never the grader\'s answers (tests/, eval-contract.md)', () => {
  // write-regression-probe ships tests/*.example.md (known-good answers) and an eval-contract.md (expected
  // commands). Both were copied into the skill arm, where the agent could read them.
  const iso = getHarness('claude-code').isolate(SKILL);
  try {
    const dir = join(iso.env.CLAUDE_CONFIG_DIR, 'skills', SKILL);
    assert.ok(existsSync(join(dir, 'SKILL.md')));
    assert.equal(existsSync(join(dir, 'tests')), false);
    assert.equal(existsSync(join(dir, 'eval-contract.md')), false);
  } finally { iso.cleanup(); }
  const wt = mkdtempSync(join(tmpdir(), 'pkg-'));
  try {
    getHarness('kiro-cli').prepareWorktree(wt, SKILL);
    assert.equal(existsSync(join(wt, '.kiro', 'skills', SKILL, 'eval-contract.md')), false);
    assert.equal(existsSync(join(wt, '.kiro', 'skills', SKILL, 'tests')), false);
  } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('both harnesses run under a per-run HOME: git identity and tools yes, the real HOME no', () => {
  for (const id of ['claude-code', 'kiro-cli']) {
    const iso = getHarness(id).isolate(null);
    try {
      assert.ok(iso.env.HOME && iso.env.HOME !== process.env.HOME, `${id} gets its own HOME`);
      assert.equal(existsSync(join(iso.env.HOME, '.config', 'meta-skills')), false, `${id}: no integration credentials`);
      if (existsSync(join(process.env.HOME, '.gitconfig'))) assert.ok(existsSync(join(iso.env.HOME, '.gitconfig')), `${id}: commit identity`);
    } finally { iso.cleanup(); }
  }
});

test('a lost login is reported as authFailed — never scored as the task failing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fakeclaude-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.BENCH_CLAUDE_BIN; });
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' }) + '\\n'); process.exit(1);\n`);
  execFileSync('chmod', ['+x', bin]);
  process.env.BENCH_CLAUDE_BIN = bin;
  const r = getHarness('claude-code').run('x', dir, { env: {} });
  assert.equal(r.authFailed, true);
  assert.equal(r.transcript, null, 'nothing measured');
  assert.match(r.failure, /lost its login/);
});

test('an agent that failed without a single event is an ENVIRONMENT failure, not an error trial', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fakeclaude-env-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.BENCH_CLAUDE_BIN; });
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}\nprocess.stderr.write('Unable to read managed policy settings.\\\\nDetail: EIO: i/o error\\\\n'); process.exit(1);\n`);
  execFileSync('chmod', ['+x', bin]);
  process.env.BENCH_CLAUDE_BIN = bin;
  const r = getHarness('claude-code').runOnce('x', dir, { env: {} });
  assert.equal(r.envFailed, true);
  assert.equal(r.authFailed, true, 'runners stop on it the same way');
  assert.match(r.failure, /did not start a session/);
});

test('the ENV failure retry waits and retries, then gives up', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fakeclaude-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const counter = join(dir, 'n');
  const bin = join(dir, 'claude');
  // Fails twice, then works.
  writeFileSync(bin, `#!${process.execPath}\nconst fs=require('fs');const n=fs.existsSync(${JSON.stringify(counter)})?+fs.readFileSync(${JSON.stringify(counter)},'utf8'):0;fs.writeFileSync(${JSON.stringify(counter)},String(n+1));\nif(n<2){process.stderr.write('Unable to read managed policy settings.');process.exit(1);}\nprocess.stdout.write(JSON.stringify({type:'result',result:'ok',total_cost_usd:0})+'\\n');\n`);
  execFileSync('chmod', ['+x', bin]);
  const r = execFileSync(process.execPath, ['-e', `import('${join(APP_ROOT, 'bench/lib/eval-harness.mjs')}').then((m) => { const r = m.getHarness('claude-code').run('x', ${JSON.stringify(dir)}, { env: {} }); console.log(JSON.stringify({ env: !!r.envFailed })); })`],
    { encoding: 'utf8', env: { ...process.env, BENCH_CLAUDE_BIN: bin, BENCH_ENV_RETRY_WAIT_MS: '10', BENCH_ENV_RETRY_TIMES: '5' } });
  assert.deepEqual(JSON.parse(r.trim().split('\n').pop()), { env: false }, 'recovered on the third try');
  assert.equal(readFileSync(counter, 'utf8'), '3');
});

test('every runner that makes a checkout PREPARES it for the harness — the call contract-lift was missing', () => {
  for (const f of ['run-skill-test.mjs', 'run-skill-regression.mjs', 'run-contract-lift.mjs', 'run-routing.mjs']) {
    const src = readFileSync(join(process.cwd(), 'bench', f), 'utf8');
    if (!src.includes('addSkillFreeWorktree(')) continue;
    assert.match(src, /adapter\.prepareWorktree\(/, `${f} makes a checkout but never calls prepareWorktree — Kiro would run with no skill`);
  }
});
