/**
 * eval-harness.test.mjs — the EVALUATION harness abstraction (the one `agent` adapter).
 *
 * What is worth pinning here is not "does the argv look right" but the properties that, when they
 * broke before, produced a confident wrong number: a control arm that silently saw every skill, a
 * multi-repo test quietly degraded to one repo, spend in one unit rendered as another, a run that
 * lost its key scored as a task failure, and a child process that held every provider's key.
 *
 * No real agent or API is touched. run() is exercised against a STUB `run.mjs` (injected through the
 * adapter's `runScript` option) that prints canned stream-json, so the spawn, stdin, argv, env and
 * parsing are real.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  getHarness, createAgentAdapter, resolveAgentRun, scopeSecrets, keyEnvFor, assertHarnessSupports,
  HARNESSES, DEFAULT_HARNESS, AGENT_ADAPTER_ID, HarnessUnsupportedError, IsolationError,
} from '../../bench/lib/eval-harness.mjs';
import { runDirName, newestEvalIdIn, formatSpend } from '../../bench/run-skill-test.mjs';

const SKILL = 'write-regression-probe'; // a real skill, so isolation copies real content

// ─────────────────────────────────────────── registration ──────────────────────────────────────

test('there is one adapter, `agent`, and the harness stamp is a registry provider id', () => {
  assert.deepEqual(HARNESSES, ['anthropic', 'gemini', 'openrouter']);
  assert.equal(DEFAULT_HARNESS, 'anthropic');
  assert.equal(getHarness(undefined, { config: {} }).id, AGENT_ADAPTER_ID);
  assert.equal(getHarness('agent', { config: {} }).provider, 'anthropic');
  assert.equal(getHarness('gemini', { config: {} }).provider, 'gemini');
  assert.equal(getHarness('api', { config: {} }).provider, 'anthropic', 'the legacy alias reads as anthropic');
});

test('the retired Claude Code and Kiro adapters are refused by name, and unknown ids name the options', () => {
  assert.throws(() => getHarness('claude-code', { config: {} }), /"claude-code" is retired/);
  assert.throws(() => getHarness('kiro-cli', { config: {} }), /"kiro-cli" is retired/);
  assert.throws(() => getHarness('http-gateway', { config: {} }), /expected "agent" or one of: anthropic, gemini, openrouter/);
});

test('resolveAgentRun: the job setting, then BENCH_PROVIDER / BENCH_MODEL, then an explicit provider', () => {
  const none = {};
  assert.deepEqual(resolveAgentRun(none, { env: {} }), { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium' });
  assert.equal(resolveAgentRun(none, { env: { BENCH_MODEL: 'claude-opus-5-5' } }).model, 'claude-opus-5-5');
  const g = resolveAgentRun(none, { env: { BENCH_PROVIDER: 'gemini' } });
  assert.deepEqual([g.provider, g.model], ['gemini', 'gemini-4-hydrogen'], 'a model is never carried across providers');
  assert.equal(resolveAgentRun(none, { env: { BENCH_PROVIDER: 'gemini' }, provider: 'anthropic' }).provider, 'anthropic', 'explicit wins');
  const cfg = { models: { agent: { provider: 'gemini', model: 'gemini-4-neon', effort: 'high' } } };
  assert.deepEqual(resolveAgentRun(cfg, { env: {} }), { provider: 'gemini', model: 'gemini-4-neon', effort: 'high' });
  assert.equal(resolveAgentRun(cfg, { env: {}, provider: 'anthropic' }).model, 'claude-sonnet-5-5');
  assert.equal(resolveAgentRun({}, { env: {}, provider: 'openrouter' }).model, null, 'OpenRouter has no default model');
});

test('multi-repo and single-repo tests are accepted', () => {
  const adapter = getHarness(undefined, { config: {} });
  assert.equal(assertHarnessSupports(adapter, { name: 'a', repos: ['shared-lib', 'web-app'] }), true);
  assert.equal(assertHarnessSupports(adapter, { name: 'b', repos: ['web-app'] }), true);
  assert.throws(() => assertHarnessSupports({ id: 'x', capabilities: { multiRepo: false } }, { name: 'a', repos: ['p', 'q'] }), HarnessUnsupportedError);
});

// ────────────────────────────────────────── isolation ──────────────────────────────────────────

test('isolate() builds a private skills dir holding EXACTLY the skill under test, and a per-run HOME', () => {
  const iso = getHarness(undefined, { config: {} }).isolate(SKILL);
  try {
    const dir = iso.env.BENCH_AGENT_SKILLS_DIR;
    assert.ok(dir, 'the loop is told where the skills are');
    assert.deepEqual(readdirSync(dir), [SKILL]);
    assert.deepEqual(iso.installed, [SKILL]);
    assert.equal('CLAUDE_CONFIG_DIR' in iso.env, false, 'no Claude config dir any more');
    assert.ok(iso.env.HOME && iso.env.HOME !== process.env.HOME, 'its own HOME');
    assert.equal(existsSync(join(iso.env.HOME, '.config', 'meta-skills')), false, 'no integration credentials');
    assert.equal(existsSync(join(iso.env.HOME, '.credentials.json')), false, 'no login is copied');
    if (existsSync(join(process.env.HOME, '.gitconfig'))) assert.ok(existsSync(join(iso.env.HOME, '.gitconfig')), 'commit identity');
    assert.equal(iso.env.GH_TOKEN, '', 'gh stays unauthenticated (evalSafetyEnv)');
    assert.ok(!dir.startsWith(join(process.env.HOME || '', '.claude')), 'the developer\'s own skills are never the thing mutated');
  } finally { iso.cleanup(); }
});

test('isolate(null) yields an EMPTY skills dir — the control arm — and a library installs as a set', () => {
  const adapter = getHarness(undefined, { config: {} });
  const none = adapter.isolate(null);
  try {
    assert.deepEqual(readdirSync(none.env.BENCH_AGENT_SKILLS_DIR), []);
    assert.deepEqual(none.installed, []);
  } finally { none.cleanup(); }
  const lib = ['write-regression-probe', 'write-skill-contract'];
  const many = adapter.isolate(lib);
  try { assert.deepEqual(many.installed, lib); } finally { many.cleanup(); }
});

test('isolate() cleanup removes the whole directory', () => {
  const iso = getHarness(undefined, { config: {} }).isolate(SKILL);
  const dir = iso.env.BENCH_AGENT_SKILLS_DIR;
  iso.cleanup();
  assert.equal(existsSync(dir), false);
});

test('the skill arm gets the PACKAGE — never the grader\'s answers (tests/, eval-contract.md)', () => {
  const iso = getHarness(undefined, { config: {} }).isolate(SKILL);
  try {
    const dir = join(iso.env.BENCH_AGENT_SKILLS_DIR, SKILL);
    assert.ok(existsSync(join(dir, 'SKILL.md')));
    assert.equal(existsSync(join(dir, 'tests')), false);
    assert.equal(existsSync(join(dir, 'eval-contract.md')), false);
  } finally { iso.cleanup(); }
});

test('isolation throws IsolationError for a skill that does not exist rather than measuring a broken arm', () => {
  assert.throws(() => getHarness(undefined, { config: {} }).isolate('no-such-skill-xyz'));
  assert.ok(new IsolationError('x').message.includes('refusing to measure a broken control'));
});

// ───────────────────────────────────────── secrets ─────────────────────────────────────────────

test('scopeSecrets keeps the named key and drops every other secret-shaped variable', () => {
  const env = {
    PATH: '/bin', METASKILLS_STATE_DIR: '/s', ANTHROPIC_API_KEY: 'a', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o',
    GH_TOKEN: 't', SOME_SERVICE_SECRET: 's', DB_PASSWORD: 'p', HOME: '/h',
  };
  assert.deepEqual(scopeSecrets(env, ['GEMINI_API_KEY']), { PATH: '/bin', METASKILLS_STATE_DIR: '/s', GEMINI_API_KEY: 'g', HOME: '/h' });
  assert.equal(keyEnvFor('api'), 'ANTHROPIC_API_KEY');
  assert.equal(keyEnvFor('claude-code'), null);
});

// ───────────────────────────────────── the agent adapter, run() ────────────────────────────────

/** A stub `run.mjs`. It records what it was given and prints what the test scripted. */
function stub(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'stub-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'run.mjs');
  writeFileSync(script, `
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const stdin = (() => { try { return readFileSync(0, 'utf8'); } catch { return ''; } })();
if (process.env.STUB_CAPTURE) writeFileSync(process.env.STUB_CAPTURE, JSON.stringify({ argv: process.argv.slice(2), stdin, env: process.env }));
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
${body}
`);
  return { dir, script, capture: join(dir, 'capture.json') };
}

const ms = { loopVersion: 1, provider: 'anthropic', model: 'claude-sonnet-5-5', stopReason: 'end', sandbox: 'basic' };
const SUCCESS = `
out({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', cwd: '/x', tools: ['Bash'] });
out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Loading the skill.' }, { type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'ship-it' } }] } });
out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'skill body' }] } });
out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'git status' } }] } });
out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'clean' }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', num_turns: 2, total_cost_usd: 0.0123,
  usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
  ms_agent: ${JSON.stringify(ms)} });
`;

const ALL_KEYS = { ANTHROPIC_API_KEY: 'sk-ant-A', GEMINI_API_KEY: 'AIzaG', OPENROUTER_API_KEY: 'sk-or-v1-O', GH_TOKEN: 'ghp_x', SOME_API_TOKEN: 'tok' };

test('run(): spawns the loop with provider/model/effort/cwd/skills-dir/add-dir, prompt on stdin, and parses the stream', (t) => {
  const s = stub(t, SUCCESS);
  const adapter = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH, ...ALL_KEYS } });
  const iso = adapter.isolate(null);
  t.after(() => iso.cleanup());
  const r = adapter.run('do the thing\nsecond line', '/work/primary', { addDirs: ['/work/b', '/work/c'], env: { ...iso.env, STUB_CAPTURE: s.capture } });

  assert.equal(r.started, true);
  assert.equal(r.failure, null);
  assert.equal(r.authFailed, undefined);
  assert.deepEqual(r.commands, ['tool:Skill', 'git status']);
  assert.deepEqual(r.skillCalls, ['ship-it']);
  assert.equal(r.transcript[0].text, 'Loading the skill.');
  assert.equal(r.transcript.find((x) => x.tool_name === 'Bash').tool_response, 'clean');
  assert.equal(r.spendUnit, 'usd');
  assert.equal(r.usage.costUsd, 0.0123);
  assert.equal(r.usage.input, 1050, 'cache reads count as input');
  assert.equal(r.usage.turns, 2);

  const cap = JSON.parse(readFileSync(s.capture, 'utf8'));
  const arg = (name) => cap.argv[cap.argv.indexOf(name) + 1];
  assert.equal(arg('--provider'), 'anthropic');
  assert.equal(arg('--model'), 'claude-sonnet-5-5');
  assert.equal(arg('--effort'), 'medium');
  assert.equal(arg('--cwd'), '/work/primary');
  assert.equal(arg('--skills-dir'), iso.env.BENCH_AGENT_SKILLS_DIR);
  assert.deepEqual(cap.argv.reduce((acc, a, i) => (a === '--add-dir' ? [...acc, cap.argv[i + 1]] : acc), []), ['/work/b', '/work/c']);
  assert.equal(cap.stdin, 'do the thing\nsecond line', 'the prompt rides on stdin, not argv');
  assert.ok(!cap.argv.includes('do the thing'));
});

test('run(): a single-repo run gains no --add-dir, and the skills dir is not leaked into the child env', (t) => {
  const s = stub(t, SUCCESS);
  const adapter = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH } });
  adapter.run('x', '/w', { env: { BENCH_AGENT_SKILLS_DIR: '/skills', STUB_CAPTURE: s.capture } });
  const cap = JSON.parse(readFileSync(s.capture, 'utf8'));
  assert.equal(cap.argv.filter((a) => a === '--add-dir').length, 0);
  assert.equal('BENCH_AGENT_SKILLS_DIR' in cap.env, false);
});

test('run(): the child holds ONLY the agent provider\'s key', (t) => {
  const s = stub(t, SUCCESS);
  const adapter = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH, ...ALL_KEYS } });
  adapter.run('x', '/w', { env: { STUB_CAPTURE: s.capture } });
  const env = JSON.parse(readFileSync(s.capture, 'utf8')).env;
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-A');
  for (const k of ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'GH_TOKEN', 'SOME_API_TOKEN']) assert.equal(k in env, false, `${k} is not passed down`);

  const g = createAgentAdapter({ config: {}, provider: 'gemini', runScript: s.script, baseEnv: { PATH: process.env.PATH, ...ALL_KEYS } });
  g.run('x', '/w', { env: { STUB_CAPTURE: s.capture } });
  const cap = JSON.parse(readFileSync(s.capture, 'utf8'));
  assert.equal(cap.argv[cap.argv.indexOf('--provider') + 1], 'gemini');
  assert.equal(cap.argv[cap.argv.indexOf('--model') + 1], 'gemini-4-hydrogen', 'the provider\'s own default, not Anthropic\'s');
  assert.equal(cap.env.GEMINI_API_KEY, 'AIzaG');
  assert.equal('ANTHROPIC_API_KEY' in cap.env, false);
});

test('run(): BENCH_MODEL / BENCH_PROVIDER from the environment, and an explicit model, override the job', (t) => {
  const s = stub(t, SUCCESS);
  const base = { PATH: process.env.PATH, BENCH_MODEL: 'claude-opus-5-5' };
  const a = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: base });
  a.run('x', '/w', { env: { STUB_CAPTURE: s.capture } });
  assert.equal(JSON.parse(readFileSync(s.capture, 'utf8')).argv.at(JSON.parse(readFileSync(s.capture, 'utf8')).argv.indexOf('--model') + 1), 'claude-opus-5-5');
  a.run('x', '/w', { model: 'claude-haiku-5-5', env: { STUB_CAPTURE: s.capture } });
  const cap = JSON.parse(readFileSync(s.capture, 'utf8'));
  assert.equal(cap.argv[cap.argv.indexOf('--model') + 1], 'claude-haiku-5-5');
});

test('run(): every run is stamped harness (provider id), model, loopVersion and sandbox from the result event', (t) => {
  const s = stub(t, SUCCESS.replace(JSON.stringify(ms), JSON.stringify({ ...ms, model: 'claude-sonnet-5-5-20261201', sandbox: 'uid', loopVersion: 3 })));
  const adapter = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH } });
  const r = adapter.run('x', '/w', { env: {} });
  assert.equal(r.harness, 'anthropic');
  assert.equal(r.provider, 'anthropic');
  assert.equal(r.model, 'claude-sonnet-5-5-20261201', 'the model the loop reports it resolved');
  assert.equal(r.loopVersion, 3);
  assert.equal(r.sandbox, 'uid');
  assert.equal(r.stopReason, 'end');
});

test('run(): an unpriced run reads as unknown cost, never as free', (t) => {
  const s = stub(t, SUCCESS.replace('total_cost_usd: 0.0123', 'total_cost_usd: null'));
  const r = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH } }).run('x', '/w', { env: {} });
  assert.equal(r.usage.costUsd, null);
  assert.match(formatSpend(r), /spend unknown|k tok/);
  assert.ok(!formatSpend(r).includes('$0.00'));
});

test('a lost key is reported as authFailed — never scored as the task failing', (t) => {
  const s = stub(t, `
out({ type: 'system', subtype: 'init' });
out({ type: 'result', subtype: 'error_auth', is_error: true, result: 'Failed to authenticate: ANTHROPIC_API_KEY is not set (no API key for provider "anthropic").', num_turns: 0, total_cost_usd: null, usage: {}, ms_agent: ${JSON.stringify({ ...ms, stopReason: 'auth' })} });
process.exit(1);`);
  const r = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH } }).run('x', '/w', { env: {} });
  assert.equal(r.authFailed, true);
  assert.equal(r.envFailed, undefined);
  assert.equal(r.transcript, null, 'nothing measured');
  assert.equal(r.commands, null);
  assert.match(r.failure, /provider rejected the key/);
  assert.equal(r.harness, 'anthropic', 'even a failed run carries its stamp');
});

test('a 401 inside the loop (exit 0, is_error result) is also authFailed', (t) => {
  const s = stub(t, `
out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });
out({ type: 'result', subtype: 'error_error', is_error: true, result: 'Failed to authenticate with the model provider (invalid API key or permission denied): 401', num_turns: 1, total_cost_usd: 0, usage: {}, ms_agent: ${JSON.stringify(ms)} });`);
  const r = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH } }).run('x', '/w', { env: {} });
  assert.equal(r.authFailed, true);
  assert.equal(r.envFailed, undefined);
});

test('answer text that merely mentions an invalid api key is NOT an auth failure', (t) => {
  const s = stub(t, SUCCESS.replace("result: 'Done.'", "result: 'The fixture says: invalid api key'"));
  const r = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH } }).run('x', '/w', { env: {} });
  assert.equal(r.authFailed, undefined);
  assert.equal(r.failure, null);
});

test('a typed overload / rate-limit is an ENVIRONMENT failure (envFailed), not an error trial', (t) => {
  const s = stub(t, `
out({ type: 'result', subtype: 'error_error', is_error: true, result: 'Anthropic API error (rate-limit, status 429): slow down', num_turns: 3, total_cost_usd: 0.01, usage: { input_tokens: 5 }, ms_agent: ${JSON.stringify({ ...ms, stopReason: 'error' })} });`);
  const adapter = createAgentAdapter({ config: {}, runScript: s.script, retries: 0, baseEnv: { PATH: process.env.PATH } });
  const r = adapter.run('x', '/w', { env: {} });
  assert.equal(r.envFailed, true);
  assert.equal(r.authFailed, true, 'runners stop on it the same way');
  assert.match(r.failure, /overloaded or rate-limiting/);
  assert.equal(r.transcript, null);
  const o = stub(t, `out({ type: 'result', subtype: 'error_error', is_error: true, result: 'Anthropic API error (overloaded, status 529): busy', ms_agent: ${JSON.stringify(ms)} });`);
  assert.equal(createAgentAdapter({ config: {}, runScript: o.script, retries: 0, baseEnv: { PATH: process.env.PATH } }).run('x', '/w', { env: {} }).envFailed, true);
});

test('the environment-failure retry waits and retries, then recovers', (t) => {
  const counter = mkdtempSync(join(tmpdir(), 'stub-count-'));
  t.after(() => rmSync(counter, { recursive: true, force: true }));
  const file = join(counter, 'n');
  const s = stub(t, `
const n = existsSync(${JSON.stringify(file)}) ? +readFileSync(${JSON.stringify(file)}, 'utf8') : 0;
writeFileSync(${JSON.stringify(file)}, String(n + 1));
if (n < 2) out({ type: 'result', subtype: 'error_error', is_error: true, result: 'Anthropic API error (overloaded, status 529): busy', ms_agent: ${JSON.stringify(ms)} });
else { out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }); out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, usage: {}, ms_agent: ${JSON.stringify(ms)} }); }`);
  const r = createAgentAdapter({ config: {}, runScript: s.script, retries: 5, waitMs: 5, baseEnv: { PATH: process.env.PATH } }).run('x', '/w', { env: {} });
  assert.equal(r.envFailed, undefined, 'recovered on the third try');
  assert.equal(readFileSync(file, 'utf8'), '3');
});

test('a loop that crashed without a single event is an ENVIRONMENT failure, not an error trial', (t) => {
  const s = stub(t, `process.stderr.write('SyntaxError: boom\\n'); process.exit(2);`);
  const r = createAgentAdapter({ config: {}, runScript: s.script, retries: 0, baseEnv: { PATH: process.env.PATH } }).run('x', '/w', { env: {} });
  assert.equal(r.envFailed, true);
  assert.equal(r.authFailed, true);
  assert.match(r.failure, /did not start a session: exited with status 2: SyntaxError: boom/);
});

test('a budget stop (is_error, exit 0) is a measured trial: not auth, not env, and its trajectory is kept', (t) => {
  const s = stub(t, `
out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }] } });
out({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'partial work', num_turns: 40, total_cost_usd: 0.5, usage: { input_tokens: 9 }, ms_agent: ${JSON.stringify({ ...ms, stopReason: 'max_turns' })} });`);
  const r = createAgentAdapter({ config: {}, runScript: s.script, baseEnv: { PATH: process.env.PATH } }).run('x', '/w', { env: {} });
  assert.equal(r.authFailed, undefined);
  assert.equal(r.envFailed, undefined);
  assert.equal(r.failure, null);
  assert.equal(r.stopReason, 'max_turns');
  assert.deepEqual(r.commands, ['ls']);
});

test('a loop script that cannot be started reports it as a non-start, not as a trial that cost nothing', (t) => {
  const adapter = createAgentAdapter({ config: {}, runScript: '/nonexistent/run.mjs', retries: 0, baseEnv: { PATH: process.env.PATH } });
  const r = adapter.run('x', '/w', { env: {} });
  // node starts, cannot load the module, exits non-zero with no events: an environment failure the runners stop on.
  assert.equal(r.authFailed, true);
  assert.equal(r.envFailed, true);
  assert.match(r.failure, /did not start a session/);
});

// ───────────────────────────────────────── plumbing ────────────────────────────────────────────

test('spend is never rendered in the wrong unit, and unknown never renders as free', () => {
  assert.match(formatSpend({ usage: { total: 12345, costUsd: 1.5 }, durationMs: 4000 }), /\$1\.50/);
  const credits = formatSpend({ usage: { credits: 0.09, costUsd: null }, durationMs: 4000 });
  assert.match(credits, /0\.09 credits \(unpriced\)/);
  assert.ok(!credits.includes('$'), 'credits must never be printed with a dollar sign');
  assert.match(formatSpend({ usage: null, durationMs: 1000 }), /spend unknown/);
});

test('run directories are namespaced by evalId so a later session cannot overwrite an earlier one', () => {
  assert.equal(runDirName('lift-x-2026-01-01T00-00-00-000Z', 2), 'lift-x-2026-01-01T00-00-00-000Z__run2');
  assert.notEqual(runDirName('sessionA', 1), runDirName('sessionB', 1));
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

test('every runner that makes a checkout PREPARES it for the adapter, and stamps the provider id', () => {
  for (const f of ['run-skill-test.mjs', 'run-skill-regression.mjs', 'run-contract-lift.mjs', 'run-routing.mjs']) {
    const src = readFileSync(join(process.cwd(), 'bench', f), 'utf8');
    if (src.includes('addSkillFreeWorktree(')) assert.match(src, /adapter\.prepareWorktree\(/, `${f} makes a checkout but never calls prepareWorktree`);
    assert.match(src, /const harnessId = adapter\.provider;/, `${f}: the harness stamp is the provider id`);
    assert.match(src, /loopVersion: agent\?\.loopVersion/, `${f}: stamps loopVersion`);
    assert.match(src, /sandbox: agent\?\.sandbox/, `${f}: stamps sandbox`);
    assert.doesNotMatch(src, /getHarness\('(?:claude-code|kiro-cli)'\)|HARNESSES\.includes|BENCH_CLAUDE_BIN|process\.env\.BENCH_MODEL/, `${f}: no retired harness selection left`);
  }
});

test('the adapter source has no Claude or Kiro machinery left', () => {
  const src = readFileSync(join(process.cwd(), 'bench/lib/eval-harness.mjs'), 'utf8');
  for (const gone of ['BENCH_CLAUDE_BIN', 'resolveBinary', '.credentials.json', 'CLAUDE_CONFIG_DIR', 'kiroRunTranscript', 'KIRO_SKILLS_STEERING', 'openskills read']) {
    assert.ok(!src.includes(gone), `${gone} is gone`);
  }
});
