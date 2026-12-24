/**
 * local-runner-routes.test.mjs — with "Use the program on this Mac" checked, every job reaches the
 * helper and none reaches an API, and skill tests are refused everywhere. Both ends are stubs on
 * loopback: a helper, and an "API" that only counts what arrives. A key is set on purpose, so a missed
 * call site would show up as an API request instead of failing for want of a key.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getConfig, resetConfigCache } from '../lib/config.mjs';
import { APP_ROOT, CONFIG_OVERRIDE_PATH, EVAL_QUEUE_PATH, LLM_USAGE_LOG_PATH } from '../lib/paths.mjs';
import { readNdjson } from '../lib/store.mjs';
import { LOCAL_JOBS } from '../lib/providers/registry.mjs';
import { BLOCKED_MESSAGES, RunnerBlockedError } from '../lib/providers/runner.mjs';
import { authorCandidate } from '../lib/author.mjs';
import { autofixCandidate } from '../lib/autofix.mjs';
import { intakeChatTurn, skillChatTurn } from '../lib/skill-chat.mjs';
import { draftTestProposal } from '../lib/test-draft.mjs';
import { draftProbeProposal } from '../lib/probe-draft.mjs';
import { nameClusters } from '../lib/atlas.mjs';
import { summariseSessionBatch } from '../lib/session-summary.mjs';
import { calibrateJudgeCase, judgeCalibrationStatus, judgeOutput, judgeSettings } from '../lib/judge.mjs';
import { authoringRepoAccess } from '../lib/repo-access.mjs';
import { exploreRepos } from '../lib/explore.mjs';
import { runTier3 } from '../lib/tier3-runner.mjs';
import { runTier3Watch } from '../lib/tier3-watch.mjs';
import { addEntries, loadQueue, startQueue } from '../lib/eval-queue.mjs';
import { createCandidate, getCandidate, transition } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { skillDir } from '../lib/skill-locator.mjs';
import { createAgentAdapter, getHarness } from '../bench/lib/eval-harness.mjs';
import { discoverContract } from '../bench/lib/discover.mjs';
import { createApp, start } from '../web/server.mjs';
import { randomHex } from './corpus.mjs';

const TOKEN = 'ab12'.repeat(16);
const LIVE_SKILL = 'write-regression-probe';
const NEEDS_KEY = BLOCKED_MESSAGES.local_executable;
const STATUS = {
  version: '1.0.0', runsToday: 3, maxRunsPerDay: 200, email: 'someone@example.test',
  harnesses: { claude: { installed: true, version: '2.1.358', signedIn: true, plan: 'max' }, codex: { installed: false, version: null, signedIn: false } },
};
const KEYS = { ANTHROPIC_API_KEY: 'stub-key', GEMINI_API_KEY: 'stub-key', OPENROUTER_API_KEY: 'stub-key' };

let helper; let api;
let runs; let statusCalls; let apiCalls;
let stopReason;

/** The smallest value a reply schema accepts. */
function sample(s) {
  if (s.const !== undefined) return s.const;
  if (s.enum) return s.enum[0];
  if (s.anyOf) return sample(s.anyOf[0]);
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  if (type === 'object') return Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, sample(v)]));
  if (type === 'array') return [sample(s.items)];
  if (type === 'string') return 'x';
  return type === 'boolean' ? true : type === 'null' ? null : 1;
}

const listen = async (handler) => {
  const s = createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return s;
};
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;

before(async () => {
  helper = await listen(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
    if (req.url === '/v1/status') { statusCalls++; res.end(JSON.stringify(STATUS)); return; }
    const body = JSON.parse(raw);
    runs.push(body);
    const structured = body.schema ? sample(body.schema) : null;
    const criteria = [{ n: 1, pass: !body.input.includes('BAD ANSWER'), reason: 'r' }];
    res.end(`${JSON.stringify({
      type: 'result', text: structured ? '' : JSON.stringify({ criteria }), structured, model: body.model,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, listPriceUsd: 0.1, stopReason, durationMs: 1, toolAttempts: 0,
    })}\n`);
  });
  api = await listen((req, res) => { apiCalls++; res.writeHead(500).end('{}'); });
  Object.assign(process.env, KEYS, {
    METASKILLS_HELPER_URL: urlOf(helper), METASKILLS_HELPER_TOKEN: TOKEN, ANTHROPIC_BASE_URL: urlOf(api),
  });
});
after(() => { for (const s of [helper, api]) { s.closeAllConnections(); s.close(); } });

/** Check or uncheck the box, the way the environment override does it. */
const box = (on) => { process.env.METASKILLS_LOCAL_RUNNER = on ? '1' : '0'; resetConfigCache(); };

beforeEach(() => {
  runs = []; statusCalls = 0; apiCalls = 0; stopReason = 'end_turn';
  rmSync(EVAL_QUEUE_PATH, { force: true });
  rmSync(LLM_USAGE_LOG_PATH, { force: true });
  box(true);
});

const GATES_PASS = async () => ({ overallPass: true, structureScore: 90, rows: [] });
const newName = () => `ms-test-local-${randomHex(4)}`;
const briefCandidate = () => createCandidate({ skillName: newName(), clusterId: null, clusterKind: 'brief', brief: { purpose: 'do one thing well', steps: 'a', constraints: 'b' } });
function reviewCandidate() {
  const c = createCandidate({ skillName: newName(), clusterId: 'c1', clusterKind: 'authoring' });
  writeStagedSkill(c.id, c.skillName, [{ path: 'SKILL.md', content: `---\nname: ${c.skillName}\ndescription: x\n---\nbody\n` }]);
  const gateResult = { overallPass: false, structureScore: 40, rows: [{ id: 'structure.trigger.negative', label: 'Structure', pass: false }] };
  transition(c.id, 'authoring');
  transition(c.id, 'gated', { gateResult });
  return transition(c.id, 'awaiting_review', { gateResult });
}
const judgeCase = () => ({ name: 'c', task: `t ${randomHex(4)}`, judge: ['says why'], judgeSamples: { good: 'GOOD ANSWER', bad: 'BAD ANSWER' } });

/** One real entry point per job. A step after the reply may refuse the minimal reply; the call is what counts. */
const JOB_RUNS = {
  author: () => authorCandidate(briefCandidate().id, { runGates: GATES_PASS, sessions: [] }),
  autofix: () => autofixCandidate(reviewCandidate().id, { runGates: GATES_PASS }),
  chat: async () => {
    await skillChatTurn(reviewCandidate().id, { message: 'hello' });
    await intakeChatTurn({ message: 'hello' }, { existingSkills: [] });
  },
  tests: () => draftTestProposal(LIVE_SKILL, { force: true }),
  probes: () => draftProbeProposal({ brief: 'a small check' }),
  judge: () => calibrateJudgeCase(judgeCase()),
  atlas: () => nameClusters([{ id: 'k1', memberTasks: [`task ${randomHex(6)}`] }]),
  summaries: () => summariseSessionBatch([{ sessionId: 's1', prompt: 'do it', steps: [] }]),
};

test('every job the program can run is covered here', () => {
  assert.deepEqual(Object.keys(JOB_RUNS).sort(), [...LOCAL_JOBS].sort());
});

for (const [job, run] of Object.entries(JOB_RUNS)) {
  test(`checked: ${job} runs on the program and never reaches an API`, async () => {
    await run().catch((e) => { if (e instanceof RunnerBlockedError || /Local/.test(e.name)) throw e; });
    assert.ok(runs.length > 0, 'the helper was asked');
    assert.deepEqual([...new Set(runs.map((r) => r.job))], [job]);
    assert.equal(apiCalls, 0);
    const rows = readNdjson(LLM_USAGE_LOG_PATH);
    assert.equal(rows.length, runs.length);
    assert.ok(rows.every((r) => r.provider === 'claude-cli' && r.costBasis === 'plan'));
  });
}

test('checked, with the helper stopped: the job fails with the reason and does not use the API', async (t) => {
  t.after(() => { process.env.METASKILLS_HELPER_URL = urlOf(helper); });
  const gone = await listen(() => {});
  process.env.METASKILLS_HELPER_URL = urlOf(gone);
  await new Promise((r) => gone.close(r));
  const c = briefCandidate();
  await assert.rejects(authorCandidate(c.id, { runGates: GATES_PASS, sessions: [] }), (e) => e.code === 'helper-down');
  assert.equal(getCandidate(c.id).status, 'failed');
  assert.match(getCandidate(c.id).failureReason, /helper on this Mac isn't running/);
  assert.equal(apiCalls, 0);
});

test('unchecked: the same job goes to the API and not to the helper', async () => {
  box(false);
  const config = { ...getConfig(), models: { ...getConfig().models, atlas: { provider: 'anthropic', model: 'claude-haiku-5-5' } } };
  await nameClusters([{ id: 'k1', memberTasks: [`task ${randomHex(6)}`] }], { config });
  assert.ok(apiCalls > 0, 'the stub API does see a call when one is made');
  assert.equal(runs.length, 0);
});

test('a truncated draft names the program, not an API setting', async () => {
  stopReason = 'max_tokens';
  await assert.rejects(authorCandidate(briefCandidate().id, { runGates: GATES_PASS, sessions: [] }), (e) => {
    assert.match(e.message, /using Claude Code \(plan\)/);
    assert.doesNotMatch(e.message, /maxTokens|anthropic/);
    return true;
  });
});

test('the judge: the program\'s calibration is its own, its Settings model is used, and a bad program choice is explained', async () => {
  const c = judgeCase();
  assert.equal((await calibrateJudgeCase(c)).calibrated, true);
  assert.equal(judgeSettings().provider, 'claude-cli');
  assert.equal(judgeCalibrationStatus(c).status, 'calibrated');
  box(false);
  assert.equal(judgeCalibrationStatus(c).status, 'unmeasured', 'an API judge needs its own calibration');

  const asked = { rubric: ['a'], task: 't', output: 'o' };
  runs = [];
  // The job's own Anthropic model and effort are what Claude Code takes when nothing else is chosen.
  const r = await judgeOutput(asked, { config: { localRunner: { enabled: true, harness: 'claude' }, models: { judge: { provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'high' } } } });
  assert.deepEqual([r.provider, r.model, runs[0].model, runs[0].effort], ['claude-cli', 'claude-haiku-5-5', 'claude-haiku-5-5', 'high']);

  const bad = await judgeOutput(asked, { config: { localRunner: { enabled: true, harness: 'kiro' } } });
  assert.ok(bad.error.includes(BLOCKED_MESSAGES.unknown_harness), bad.error);
  assert.equal(apiCalls, 0);
});

test('repo exploration is skipped as local_executable, and the draft goes on even when onFailure is "fail"', async () => {
  const config = structuredClone(getConfig());
  config.authoring.explore = { ...config.authoring.explore, enabled: true, onFailure: 'fail' };
  const access = authoringRepoAccess(config, { readable: { available: [{ name: 'web-app', path: APP_ROOT }], missing: [] } });
  assert.deepEqual([access.supported, access.skipReason, access.provider, access.available], [false, 'local_executable', 'claude-cli', []]);
  config.authoring.explore.enabled = false;
  assert.equal(authoringRepoAccess(config).skipReason, 'disabled', 'turned off is still said as turned off');
  config.authoring.explore.enabled = true;

  // The function itself refuses too, whatever its caller decided.
  let turns = 0;
  const direct = await exploreRepos({ id: 'c', skillName: 's' }, [], { available: [{ name: 'web-app', path: APP_ROOT }] }, config, { turnFn: async () => { turns++; throw new Error('no'); } });
  assert.deepEqual([direct.status, direct.reason, turns], ['skipped', 'local_executable', 0]);

  const c = createCandidate({ skillName: newName(), clusterId: 'c1', clusterKind: 'authoring', preAuthor: { pass: true, blocking: [], warnings: [], checks: [], support: 3, daySupport: 2 } });
  await authorCandidate(c.id, { config, runGates: GATES_PASS, sessions: [] }).catch(() => {});
  assert.equal(getCandidate(c.id).repoAccess.exploration.reason, 'local_executable');
  assert.equal(getCandidate(c.id).repoAccess.provider, 'claude-cli');
  assert.equal(runs[0]?.job, 'author', 'the draft was still asked for');
  assert.equal(apiCalls, 0);
});

// ── skill tests ──────────────────────────────────────────────────────────────

async function hub(t) {
  const { server } = createApp(getConfig());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return async (method, path, body) => {
    const res = await fetch(`${urlOf(server)}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
}

test('every route that starts a skill test answers 409, and a queued entry stays queued', async (t) => {
  addEntries({ skills: [LIVE_SKILL], harness: 'anthropic' });
  const call = await hub(t);
  const c = reviewCandidate();
  for (const path of [`/api/skills/${LIVE_SKILL}/tier3/lift/run`, `/api/candidates/${c.id}/tier3/test/run`, '/api/routing/run', '/api/eval-queue/start', '/api/eval-queue/add']) {
    for (const confirmed of [false, true]) {
      const r = await call('POST', path, { confirmed, skills: [LIVE_SKILL], harness: 'gemini' });
      assert.deepEqual([r.status, r.body.error, r.body.code], [409, NEEDS_KEY, 'local_executable'], path);
    }
  }
  assert.deepEqual(loadQueue().entries.map((e) => e.status), ['queued']);

  box(false);
  assert.equal((await call('POST', '/api/eval-queue/start', { confirmed: false })).status, 200, 'unchecked: the plan is back');
});

test('the runner, the watch job and the harness refuse on their own', async () => {
  await assert.rejects(runTier3({ kind: 'lift', skill: LIVE_SKILL, scriptPath: '/nonexistent.mjs' }), RunnerBlockedError);
  for (const id of [undefined, 'gemini']) assert.throws(() => getHarness(id), RunnerBlockedError);

  const said = [];
  const queue = { loadQueue: () => ({ entries: [] }), addEntries: () => assert.fail('queued'), startQueue: () => assert.fail('started'), queueLoopActive: () => false };
  const rows = [{ skill: 'a', uses: 1, contract: { measured: false }, regression: null, cost: { contract: 1 } }];
  const r = await runTier3Watch({
    log: (l) => said.push(l), deps: { queue, rows },
    config: { localRunner: { enabled: true }, evaluation: { schedule: { monthlyInvocations: 50 } } },
  });
  assert.deepEqual([r.queued, r.reason], [[], 'local_executable']);
  assert.match(said.join('\n'), /need an API key/);
});

for (const [script, args] of [
  ['run-skill-test.mjs', [LIVE_SKILL]], ['run-skill-regression.mjs', [LIVE_SKILL]], ['run-contract-lift.mjs', [LIVE_SKILL]], ['run-routing.mjs', []],
]) {
  test(`bench/${script} exits with the reason, --harness and --yes or not`, async () => {
    const child = spawn(process.execPath, [join(APP_ROOT, 'bench', script), ...args, '--yes', '--harness', 'anthropic'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
    const code = await new Promise((r) => child.on('close', r));
    assert.notEqual(code, 0);
    assert.ok(out.includes(NEEDS_KEY), out);
    assert.equal(apiCalls, 0);
  });
}

test('checking the box while the queue drains leaves the rest queued, and the queue says why', async (t) => {
  box(false);
  addEntries({ skills: ['one', 'two', 'three'], harness: 'anthropic' });
  const ran = []; const events = [];
  const opts = {
    confirmed: true, chargeFn: async () => ({}), onEvent: (_n, d) => events.push(d),
    runFn: async ({ skill }) => { ran.push(skill); if (skill === 'one') box(true); return { status: 'success' }; },
  };
  await startQueue(opts);
  assert.deepEqual(ran, ['one']);
  assert.deepEqual(loadQueue().entries.map((e) => [e.status, e.runId === null]), [['done', false], ['queued', true], ['queued', true]]);
  const call = await hub(t);
  const { queue, running } = (await call('GET', '/api/eval-queue')).body;
  assert.deepEqual([queue.status, queue.blocked, running], ['blocked', { code: 'local_executable', message: NEEDS_KEY }, false]);
  assert.equal(events.at(-1).blocked.message, NEEDS_KEY);

  box(false);
  await startQueue(opts);
  assert.deepEqual(ran, ['one', 'two', 'three'], 'unchecked and started again, it goes on where it stopped');
  assert.deepEqual([loadQueue().status, loadQueue().blocked], ['done', undefined]);
});

/** Run a bench script to its end and return its exit code and everything it printed. */
async function bench(script, args, input = null) {
  const child = spawn(process.execPath, [join(APP_ROOT, 'bench', script), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
  child.stdin.on('error', () => {});
  child.stdin.end(input ?? '');
  return { code: await new Promise((r) => child.on('close', r)), out };
}

test('judge calibration on the program: --yes is enough without a terminal, and it says plan and call count', async (t) => {
  // No shipped contract has a judge rubric, so one case of the fixture library gets one for this test.
  const file = join(skillDir(LIVE_SKILL), 'eval-contract.md');
  const before = readFileSync(file, 'utf8');
  t.after(() => writeFileSync(file, before));
  writeFileSync(file, before
    .replace('forbidden:\n  - write .*test_', 'judge:\n  - names the shared pool\nforbidden:\n  - write .*test_')
    .replace('```trace\n', '```judge-good\nGOOD ANSWER\n```\n```judge-bad\nBAD ANSWER\n```\n```trace\n'));
  assert.equal(discoverContract(skillDir(LIVE_SKILL)).contract.cases.filter((c) => c.judge?.length).length, 1, 'the fixture edit took');

  const refused = await bench('calibrate-judge.mjs', [LIVE_SKILL]);
  assert.notEqual(refused.code, 0, refused.out);
  assert.equal(runs.length, 0, 'still asks when nobody said yes');

  // A stopped helper is an error, not a verdict: counted, not cached, so the same command retries it.
  const token = process.env.METASKILLS_HELPER_TOKEN;
  delete process.env.METASKILLS_HELPER_TOKEN;
  const down = await bench('calibrate-judge.mjs', [LIVE_SKILL, '--yes']).finally(() => { process.env.METASKILLS_HELPER_TOKEN = token; });
  assert.equal(down.code, 1, down.out);
  assert.match(down.out, /ERROR — good sample: .*helper on this Mac isn't running/);
  assert.match(down.out, /1 of 1 case\(s\) failed/);
  assert.doesNotMatch(down.out, /CALIBRATED/);

  const r = await bench('calibrate-judge.mjs', [LIVE_SKILL, '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 call\(s\) to Claude Code \(plan\)\. They use your plan/);
  assert.doesNotMatch(r.out, /\$|UNKNOWN|dollars will be spent/);
  assert.match(r.out, /: CALIBRATED/);
  assert.deepEqual(runs.map((x) => x.job), ['judge', 'judge']);
  assert.equal(apiCalls, 0);
});

test('bench/agent/run.mjs refuses at start when run by hand, and a run already allowed keeps going', async () => {
  const args = ['--provider', 'anthropic', '--model', 'claude-sonnet-5-5', '--cwd', process.env.METASKILLS_STATE_DIR, '--max-turns', '1'];
  const r = await bench('agent/run.mjs', args, 'task text');
  assert.deepEqual([r.code, r.out.trim()], [1, NEEDS_KEY]);
  assert.equal(apiCalls, 0);

  // The adapter was allowed with the box unchecked; its next trial starts after the box was checked.
  const script = join(process.env.METASKILLS_STATE_DIR, 'print-runner.mjs');
  writeFileSync(script, 'process.stderr.write(`runner=${process.env.METASKILLS_LOCAL_RUNNER}`); process.exit(1);\n');
  const trial = (config) => createAgentAdapter({ config, runScript: script, retries: 0 }).run('x', process.env.METASKILLS_STATE_DIR).failure;
  assert.match(trial({}), /runner=0/);
  assert.match(trial({ localRunner: { enabled: true } }), /runner=1/, 'one that was never allowed is not let through');
});

for (const [script, args] of [
  ['run-skill-test.mjs', [LIVE_SKILL]], ['run-skill-regression.mjs', [LIVE_SKILL]], ['run-contract-lift.mjs', [LIVE_SKILL]], ['run-routing.mjs', []],
]) {
  test(`bench/${script} --skip-agent makes no model call, so it is not refused`, async () => {
    const r = await bench(script, [...args, '--skip-agent']);
    assert.ok(!r.out.includes(NEEDS_KEY), r.out);
    // The fixture library has no probes, which the regression run says and exits 1 for, box or no box.
    if (script === 'run-skill-regression.mjs') assert.match(r.out, /^no probes to run/); else assert.equal(r.code, 0, r.out);
    assert.deepEqual([apiCalls, runs.length], [0, 0]);
  });
}

// ── what the pages are told ──────────────────────────────────────────────────

test('GET /api/local-runner passes on the helper\'s status, or why there is none, and no secret', async (t) => {
  const call = await hub(t);
  const up = await call('GET', '/api/local-runner');
  assert.equal(up.status, 200);
  assert.deepEqual([up.body.enabled, up.body.harness, up.body.status.ok, up.body.status.runsToday], [true, 'claude', true, 3]);
  assert.equal(up.body.status.harnesses.claude.signedIn, true);
  assert.doesNotMatch(JSON.stringify(up.body), /stub-helper-token|example\.test/);

  box(false);
  const off = await call('GET', '/api/local-runner');
  assert.deepEqual([off.body.enabled, off.body.status.ok], [false, true], 'the state can be seen before the box is checked');

  delete process.env.METASKILLS_HELPER_TOKEN;
  t.after(() => { process.env.METASKILLS_HELPER_TOKEN = TOKEN; });
  const down = await call('GET', '/api/local-runner');
  assert.deepEqual([down.status, down.body.status.ok, down.body.status.code], [200, false, 'helper-down']);
});

test('health and settings name the program; the API setup under it is unchanged', async (t) => {
  const call = await hub(t);
  const health = (await call('GET', '/api/health')).body.authoring;
  assert.deepEqual([health.runner, health.provider, health.canRun], ['local', 'claude-cli', null]);
  assert.equal(statusCalls, 0, 'health does not wait for the helper');
  const s = (await call('GET', '/api/settings')).body;
  assert.deepEqual(s.provider.runner, { kind: 'local', provider: 'claude-cli' });
  assert.equal(s.provider.current, 'anthropic');
  assert.equal(s.evaluation.blocked, NEEDS_KEY);

  box(false);
  const api2 = (await call('GET', '/api/health')).body.authoring;
  assert.deepEqual([api2.runner, api2.provider, api2.canRun], ['api', 'anthropic', true]);
  assert.equal((await call('GET', '/api/settings')).body.evaluation.blocked, null);
});

test('a chat turn and an auto-fix say which program runs them, with its 600 s limit', async () => {
  const { createRouter } = await import('../web/router.mjs');
  const { registerCandidateRoutes } = await import('../web/routes/candidates.mjs');
  const started = async (action) => {
    let done;
    const ended = new Promise((r) => { done = r; });
    let event = null;
    const sseHub = { isRunning: () => false, begin() {}, end: () => done(), publish: (_t, name, data) => { if (name === 'started') event = data; } };
    const router = createRouter();
    registerCandidateRoutes(router, { sseHub });
    const server = await listen((req, res) => router.handle(req, res));
    try {
      const res = await fetch(`${urlOf(server)}/api/candidates/${reviewCandidate().id}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hello' }) });
      assert.equal(res.status, 202);
      await ended;
    } finally { server.closeAllConnections(); server.close(); }
    return [event.provider, event.providerLabel, event.timeoutMs];
  };
  for (const action of ['chat', 'autofix']) assert.deepEqual(await started(action), ['claude-cli', 'Claude Code (plan)', 600_000], action);
  assert.equal(apiCalls, 0);
});

test('the server asks the helper for its status at start and every minute, and stops when it closes', async (t) => {
  const until = async (n) => { for (let i = 0; i < 100 && statusCalls < n; i++) await new Promise((r) => setTimeout(r, 20)); };
  const free = await listen(() => {});
  const { port } = free.address();
  await new Promise((r) => free.close(r));
  process.env.METASKILLS_PORT = String(port);
  t.after(() => { delete process.env.METASKILLS_PORT; });
  t.mock.timers.enable({ apis: ['setInterval'] });

  const app = await start(getConfig());
  app.supervisor.stop();
  await until(1);
  assert.equal(statusCalls, 1);
  t.mock.timers.tick(60_000);
  await until(2);
  assert.equal(statusCalls, 2);

  await new Promise((r) => { app.server.close(r); app.server.closeAllConnections(); });
  t.mock.timers.tick(180_000);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(statusCalls, 2);
});

test('checking the box in Settings takes effect on the next job, with no restart', async (t) => {
  delete process.env.METASKILLS_LOCAL_RUNNER;
  resetConfigCache();
  const saved = existsSync(CONFIG_OVERRIDE_PATH) ? readFileSync(CONFIG_OVERRIDE_PATH, 'utf8') : null;
  t.after(() => {
    if (saved === null) rmSync(CONFIG_OVERRIDE_PATH, { force: true }); else writeFileSync(CONFIG_OVERRIDE_PATH, saved);
  });
  const call = await hub(t);
  assert.equal((await call('GET', '/api/health')).body.authoring.runner, 'api', 'off as shipped');
  assert.equal((await call('PATCH', '/api/settings', { 'localRunner.enabled': true, 'localRunner.harness': 'codex' })).status, 200);
  await intakeChatTurn({ message: 'hello' }, { existingSkills: [] });
  assert.deepEqual(runs.map((r) => [r.harness, r.job]), [['codex', 'chat']]);
  assert.equal(apiCalls, 0);
});
