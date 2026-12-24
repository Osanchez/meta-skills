/**
 * agent-loop.test.mjs — bench/agent/loop.mjs with a scripted turnFn, plus FIDELITY: the loop's events,
 * fed through the EXISTING evaluator parsers, read commands, skill loads and the result correctly.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PREAMBLE, runLoop, skillsIndexBlock, buildSystem } from '../bench/agent/loop.mjs';
import { createTools } from '../bench/agent/tools.mjs';
import { readSkillsIndex } from '../bench/agent/run.mjs';
import { transcriptFromStream, commandsFromSteps, skillCallsFromSteps, resultFromStream, AUTH_FAILURE_RE } from '../bench/lib/eval-harness.mjs';
import { parseClaudeUsage } from '../lib/skill-eval-log.mjs';

const RUN_MJS = fileURLToPath(new URL('../bench/agent/run.mjs', import.meta.url));
/** A bare environment for a child: no key, but the suite's own state, never the developer's config. */
const childEnv = (extra = {}) => ({ PATH: process.env.PATH, METASKILLS_STATE_DIR: process.env.METASKILLS_STATE_DIR, METASKILLS_LOCAL_RUNNER: '0', ...extra });
const usage = (input = 100, output = 20) => ({ input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
const T = (o = {}) => ({ text: '', toolCalls: [], stop: 'end', usage: usage(), costUsd: 0.01, costBasis: 'computed', raw: {}, ...o });
const call = (id, name, input) => ({ id, name, input, runnable: true });

function scripted(turns) {
  const requests = [];
  let i = 0;
  const fn = async (req, opts) => { requests.push({ req, opts }); const t = turns[Math.min(i++, turns.length - 1)]; return typeof t === 'function' ? t(req, opts) : t; };
  fn.requests = requests;
  return fn;
}

async function go(turns, extra = {}) {
  const events = [];
  const turnFn = scripted(turns);
  const result = await runLoop({ task: 'do it', tools: [{ name: 'Bash' }], provider: 'anthropic', model: 'm1', emit: (e) => events.push(e), turnFn, toolExec: async () => ({ content: 'ok', isError: false }), ...extra });
  return { events, result, turnFn };
}

test('a plain answer ends the loop: init, assistant, result, with ms_agent', async () => {
  const { events, result, turnFn } = await go([T({ text: 'all done', usage: usage(1000, 50) })]);
  assert.deepEqual(events.map((e) => e.type), ['system', 'assistant', 'result']);
  assert.equal(result.is_error, false);
  assert.equal(result.result, 'all done');
  assert.equal(result.num_turns, 1);
  assert.equal(result.usage.input_tokens, 1000);
  assert.equal(result.usage.output_tokens, 50);
  assert.equal(result.total_cost_usd, 0.01);
  assert.deepEqual(result.modelUsage, { m1: { costUSD: 0.01 } });
  assert.deepEqual(result.ms_agent, { loopVersion: 1, provider: 'anthropic', model: 'm1', stopReason: 'end', sandbox: 'basic' });
  // Every call passes the agreed opts.
  const o = turnFn.requests[0].opts;
  assert.equal(o.job, 'agent');
  assert.equal(o.recordUsage, false);
  assert.equal(o.model, 'm1');
  assert.ok(o.signal);
});

test('the preamble is identical for every provider; only the skills index differs by condition', () => {
  const a = buildSystem({ systemExtra: skillsIndexBlock([]) });
  const b = buildSystem({ systemExtra: skillsIndexBlock([{ name: 's', description: 'does s' }]) });
  assert.ok(a.startsWith(PREAMBLE) && b.startsWith(PREAMBLE));
  assert.match(a, /none installed/);
  assert.match(b, /- s: does s/);
});

test('tool calls run sequentially in call order; results go back in one user event and through appendFn', async () => {
  const order = [];
  let live = 0; let maxLive = 0;
  const toolExec = async (c) => { live++; maxLive = Math.max(maxLive, live); order.push(c.id); await new Promise((r) => setTimeout(r, c.id === 'a' ? 30 : 1)); live--; return { content: `r-${c.id}`, isError: c.id === 'b' }; };
  const appended = [];
  const appendFn = (h, t, results) => { appended.push(results); return [...h, 'marker']; };
  const { events, turnFn } = await go(
    [T({ stop: 'tool_use', toolCalls: [call('a', 'Bash', { command: 'x' }), call('b', 'Bash', { command: 'y' }), call('c', 'Bash', { command: 'z' })] }), T({ text: 'fin' })],
    { toolExec, appendFn },
  );
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.equal(maxLive, 1);
  const user = events.filter((e) => e.type === 'user');
  assert.equal(user.length, 1);
  assert.deepEqual(user[0].message.content.map((c) => [c.tool_use_id, c.content, !!c.is_error]), [['a', 'r-a', false], ['b', 'r-b', true], ['c', 'r-c', false]]);
  assert.equal(appended.length, 1);
  assert.deepEqual(turnFn.requests[1].req.history.at(-1), 'marker', 'the history returned by appendFn is the one sent next');
});

test('a call marked invalid or not runnable is NOT executed; it gets an error result', async () => {
  const ran = [];
  const { events } = await go(
    [T({ stop: 'tool_use', toolCalls: [{ ...call('a', 'Bash', { command: 'rm -rf /' }), runnable: false, invalid: 'input.extra is not allowed' }, { id: 'b', name: 'Bash', input: {}, invalid: 'bad' }, call('c', 'Bash', { command: 'ls' })] }), T({ text: 'k' })],
    { toolExec: async (c) => { ran.push(c.id); return { content: 'ok', isError: false }; } },
  );
  assert.deepEqual(ran, ['c']);
  const res = events.find((e) => e.type === 'user').message.content;
  assert.equal(res[0].is_error, true);
  assert.match(res[0].content, /Not run: input\.extra/);
  assert.equal(res[1].is_error, true);
  assert.equal(res[2].is_error, undefined);
});

test('a throwing tool becomes an error result, not a crashed loop', async () => {
  const { events, result } = await go([T({ stop: 'tool_use', toolCalls: [call('a', 'Bash', { command: 'x' })] }), T({ text: 'ok' })], { toolExec: async () => { throw new Error('boom'); } });
  assert.match(events.find((e) => e.type === 'user').message.content[0].content, /boom/);
  assert.equal(result.is_error, false);
});

test('maxTurns stops the loop', async () => {
  const loopTurn = T({ stop: 'tool_use', toolCalls: [call('a', 'Bash', { command: 'x' })] });
  const { result } = await go([loopTurn], { budgets: { maxTurns: 3 } });
  assert.equal(result.ms_agent.stopReason, 'max_turns');
  assert.equal(result.num_turns, 3);
  assert.equal(result.is_error, true);
});

test('the cumulative token budget stops the loop', async () => {
  const loopTurn = T({ stop: 'tool_use', toolCalls: [call('a', 'Bash', { command: 'x' })], usage: usage(600, 100) });
  const { result } = await go([loopTurn], { budgets: { maxTokens: 1500 } });
  assert.equal(result.ms_agent.stopReason, 'token_budget');
  assert.equal(result.num_turns, 3);
});

test('the wall-clock budget stops a model call that hangs', async () => {
  const t0 = Date.now();
  const { result } = await go([() => new Promise(() => {})], { budgets: { maxWallMs: 80 } });
  assert.equal(result.ms_agent.stopReason, 'wall_clock');
  assert.ok(Date.now() - t0 < 3000);
});

test('the combined spend cap stops the loop, with plannedUsd = this trial spend so far', async () => {
  const planned = [];
  const costly = (req, opts) => { planned.push(opts.plannedUsd); return T({ stop: 'tool_use', toolCalls: [call('a', 'Bash', { command: 'x' })], costUsd: 0.02 }); };
  const { result } = await go([costly], { config: { budgets: { totalMonthlyUsd: 0.05 } } });
  assert.equal(result.ms_agent.stopReason, 'spend_cap');
  assert.match(result.result, /spend cap/i);
  assert.equal(result.num_turns, 3);
  assert.deepEqual(planned.map((p) => Math.round(p * 100)), [0, 2, 4]);
});

test('max_tokens WITH tool calls: not run, retried once with more room, then continues', async () => {
  const ran = [];
  const truncated = T({ stop: 'max_tokens', toolCalls: [call('a', 'Bash', { command: 'cat /half' })] });
  const good = T({ stop: 'tool_use', toolCalls: [call('b', 'Bash', { command: 'ls' })] });
  const { result, turnFn } = await go([truncated, good, T({ text: 'done' })], { toolExec: async (c) => { ran.push(c.id); return { content: 'ok', isError: false }; } });
  assert.deepEqual(ran, ['b'], 'the truncated call never ran');
  assert.ok(turnFn.requests[1].req.maxTokens > turnFn.requests[0].req.maxTokens);
  assert.equal(result.ms_agent.stopReason, 'end');
  assert.equal(result.num_turns, 2);
});

test('max_tokens twice with tool calls ends as max_tokens without running anything', async () => {
  const ran = [];
  const truncated = T({ stop: 'max_tokens', toolCalls: [call('a', 'Bash', { command: 'x' })] });
  const { result, turnFn } = await go([truncated], { toolExec: async (c) => { ran.push(c.id); return { content: '', isError: false }; } });
  assert.equal(turnFn.requests.length, 2, 'exactly one retry');
  assert.deepEqual(ran, []);
  assert.equal(result.ms_agent.stopReason, 'max_tokens');
  assert.equal(result.is_error, true);
});

test('max_tokens without tool calls ends the run; refusal and error stop too', async () => {
  assert.equal((await go([T({ stop: 'max_tokens', text: 'cut' })])).result.ms_agent.stopReason, 'max_tokens');
  const r = (await go([T({ stop: 'refusal', text: 'no' })])).result;
  assert.equal(r.ms_agent.stopReason, 'refusal');
  assert.equal(r.is_error, true);
  assert.equal((await go([T({ stop: 'error' })])).result.ms_agent.stopReason, 'error');
});

test('an auth or no-key failure reads like AUTH_FAILURE_RE and sets is_error', async () => {
  for (const code of ['auth', 'no-key']) {
    const boom = () => { throw Object.assign(new Error('ANTHROPIC_API_KEY is not set'), { code }); };
    const { result, events } = await go([boom]);
    assert.equal(result.is_error, true);
    assert.match(result.result, AUTH_FAILURE_RE, code);
    assert.match(resultFromStream(events.map((e) => JSON.stringify(e)).join('\n')).result, AUTH_FAILURE_RE);
  }
  const other = await go([() => { throw new Error('socket hang up'); }]);
  assert.equal(other.result.is_error, true);
  assert.doesNotMatch(other.result.result, AUTH_FAILURE_RE);
});

test('an unpriced model leaves the cost null (F6), never zero', async () => {
  const { result } = await go([T({ text: 'x', costUsd: null })]);
  assert.equal(result.total_cost_usd, null);
  assert.equal(result.modelUsage.m1.costUSD, null);
  assert.equal(parseClaudeUsage(result).costUsd, null);
});

test('reasoning tokens are billed as output; cache tokens stay separate', async () => {
  const { result } = await go([T({ text: 'x', usage: { input: 10, output: 5, reasoning: 7, cacheRead: 100, cacheWrite: 3 } })]);
  assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 12, cache_read_input_tokens: 100, cache_creation_input_tokens: 3 });
  const u = parseClaudeUsage(result);
  assert.equal(u.input, 113);
  assert.equal(u.output, 12);
});

// ───────────────────────────────────────── FIDELITY ─────────────────────────────────────────

test('FIDELITY: the loop with the real tools is read correctly by the existing evaluator parsers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ms-fid-'));
  try {
    const wt = join(root, 'wt'); const skills = join(root, 'skills');
    mkdirSync(wt); mkdirSync(join(skills, 'alpha-skill'), { recursive: true }); mkdirSync(join(skills, 'beta-skill'), { recursive: true });
    execFileSync('git', ['-C', wt, 'init', '-q']);
    writeFileSync(join(skills, 'alpha-skill', 'SKILL.md'), '---\nname: alpha-skill\ndescription: >\n  Does alpha things.\n---\nALPHA BODY\n');
    writeFileSync(join(skills, 'beta-skill', 'SKILL.md'), '---\nname: beta-skill\ndescription: Does beta\n---\nBETA BODY\n');
    const tools = createTools({ worktree: wt, skillsDir: skills, parentEnv: { PATH: process.env.PATH }, home: root });
    const index = readSkillsIndex(skills);
    assert.deepEqual(index.map((s) => s.name), ['alpha-skill', 'beta-skill']);
    assert.equal(index[0].description, 'Does alpha things.');

    const turns = [
      T({ text: 'Looking around.', stop: 'tool_use', toolCalls: [call('c1', 'Bash', { command: 'echo hello > greeting.txt && git status --short' }), call('c2', 'Skill', { skill: 'alpha-skill' })] }),
      T({ stop: 'tool_use', toolCalls: [call('c3', 'Read', { file_path: join(skills, 'beta-skill', 'SKILL.md') }), call('c4', 'Edit', { file_path: 'greeting.txt', old_string: 'hello', new_string: 'hi' })] }),
      T({ text: 'Finished the task.', usage: usage(2000, 100), costUsd: 0.5 }),
    ];
    const events = [];
    const result = await runLoop({
      task: 't', tools: tools.definitions, provider: 'gemini', model: 'g1', emit: (e) => events.push(e),
      turnFn: scripted(turns), toolExec: (c) => tools.execute(c), sandbox: () => tools.sandbox.mode, cwd: wt,
    });
    const stdout = events.map((e) => JSON.stringify(e)).join('\n');

    const steps = transcriptFromStream(stdout);
    assert.ok(Array.isArray(steps));
    assert.deepEqual(commandsFromSteps(steps), ['echo hello > greeting.txt && git status --short', 'tool:Skill', 'tool:Read', 'tool:Edit']);
    assert.deepEqual(skillCallsFromSteps(steps), ['alpha-skill', 'beta-skill'], 'a Skill call and a successful Read of SKILL.md both count as loads');
    const bash = steps.find((s) => s.tool_name === 'Bash');
    assert.match(bash.tool_response, /\[exit code: 0\]/, 'results are joined to calls by id');
    assert.match(steps.find((s) => s.tool_name === 'Skill').tool_response, /ALPHA BODY/);
    assert.ok(steps.some((s) => s.tool === 'text' && s.text === 'Looking around.'));

    const fin = resultFromStream(stdout);
    assert.equal(fin.type, 'result');
    assert.equal(fin.result, 'Finished the task.');
    assert.equal(fin.ms_agent.sandbox, 'basic');
    assert.deepEqual(result.ms_agent, fin.ms_agent);
    const u = parseClaudeUsage(fin);
    assert.equal(u.turns, 3);
    assert.ok(Math.abs(u.costUsd - 0.52) < 1e-9);
    assert.equal(u.isError, false);
    assert.equal(u.input, 100 + 100 + 2000);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('FIDELITY: a failed read of a missing SKILL.md is not counted as a load', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ms-fid-'));
  try {
    const wt = join(root, 'wt'); mkdirSync(wt);
    const tools = createTools({ worktree: wt, skillsDir: join(root, 'skills'), parentEnv: { PATH: process.env.PATH }, home: root });
    const events = [];
    await runLoop({
      task: 't', tools: tools.definitions, provider: 'openrouter', model: 'o1', emit: (e) => events.push(e),
      turnFn: scripted([T({ stop: 'tool_use', toolCalls: [call('c1', 'Read', { file_path: 'skills/ghost/SKILL.md' }), call('c2', 'Skill', { skill: 'ghost' })] }), T({ text: 'gave up' })]),
      toolExec: (c) => tools.execute(c),
    });
    const stdout = events.map((e) => JSON.stringify(e)).join('\n');
    // The Skill call is recorded (the agent tried), the Read failed with "No such file".
    assert.deepEqual(skillCallsFromSteps(transcriptFromStream(stdout)), ['ghost']);
    const steps = transcriptFromStream(stdout);
    assert.match(steps[0].tool_response, /No such file/);
    assert.match(steps[1].tool_response, /No skills are installed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run.mjs without the provider key prints an auth-failure result and exits 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-cli-'));
  try {
    const r = spawnSync(process.execPath, [RUN_MJS, '--provider', 'anthropic', '--model', 'claude-sonnet-5-5', '--cwd', dir, '--skills-dir', join(dir, 'skills')], {
      input: 'task text', encoding: 'utf8', env: childEnv({ HOME: dir }),
    });
    assert.equal(r.status, 1);
    const fin = resultFromStream(r.stdout);
    assert.equal(fin.is_error, true);
    assert.match(fin.result, AUTH_FAILURE_RE);
    assert.equal(fin.ms_agent.provider, 'anthropic');
    assert.equal(fin.total_cost_usd, null);
    const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].type, 'system');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run.mjs refuses bad usage with exit 2', () => {
  const r = spawnSync(process.execPath, [RUN_MJS, '--provider', 'anthropic'], { input: 'x', encoding: 'utf8', env: childEnv() });
  assert.equal(r.status, 2);
});

// ---- U1 loop options (agentic skill drafting): preamble, job, recordUsage, candidateId, maxUsd, usd_unknown, finalizeOnStop ----
const toolTurn = (id = 'a', o = {}) => T({ stop: 'tool_use', toolCalls: [call(id, 'Bash', { command: 'ls' })], ...o });

test('Tier-3 defaults: the request and options passed to turnFn are unchanged (snapshot)', async () => {
  const { turnFn } = await go([toolTurn('a'), T({ text: 'fin' })], { systemExtra: 'EXTRA', tools: [{ name: 'Bash', description: 'd', inputSchema: { type: 'object' } }] });
  const strip = ({ signal, ...rest }) => { assert.ok(signal); return rest; };
  const [r0, r1] = turnFn.requests;
  assert.equal(JSON.stringify(r0.req), JSON.stringify({
    system: `${PREAMBLE}\n\nEXTRA`, history: [{ role: 'user', content: 'do it' }],
    tools: [{ name: 'Bash', description: 'd', inputSchema: { type: 'object' } }], maxTokens: 32000,
  }));
  assert.equal(JSON.stringify(strip(r0.opts)), JSON.stringify({ config: {}, job: 'agent', model: 'm1', recordUsage: false, plannedUsd: 0 }));
  assert.equal(strip(r1.opts).plannedUsd, 0.01, 'plannedUsd is the spend so far when usage is not recorded');
  assert.equal('candidateId' in r0.opts, false);
  assert.equal(r1.req.history.length, 3);
});

test('preamble replaces the default preamble; the default is unchanged', async () => {
  const { turnFn } = await go([T()], { preamble: 'EXPLORER PREAMBLE', systemExtra: 'ctx' });
  assert.equal(turnFn.requests[0].req.system, 'EXPLORER PREAMBLE\n\nctx');
  assert.equal(buildSystem({ preamble: 'P' }), 'P');
  assert.equal(buildSystem({}), PREAMBLE);
});

test('job is passed through to turnFn', async () => {
  const { turnFn } = await go([T()], { job: 'author' });
  assert.equal(turnFn.requests[0].opts.job, 'author');
});

test('recordUsage and candidateId are passed through, and plannedUsd is 0 so spend is not counted twice', async () => {
  const { turnFn } = await go([toolTurn('a'), T({ text: 'fin' })], { recordUsage: true, candidateId: 'cand-1' });
  for (const { opts } of turnFn.requests) {
    assert.equal(opts.recordUsage, true);
    assert.equal(opts.candidateId, 'cand-1');
    assert.equal(opts.plannedUsd, 0);
  }
});

test('maxUsd stops the loop with usd_budget before the next call', async () => {
  const { result, turnFn } = await go([toolTurn('a', { costUsd: 0.6 })], { maxUsd: 1 });
  assert.equal(result.ms_agent.stopReason, 'usd_budget');
  assert.equal(result.subtype, 'error_usd_budget');
  assert.equal(result.is_error, true);
  assert.equal(turnFn.requests.length, 2, 'two turns at $0.60 reach $1.20, then stop');
  assert.equal(result.total_cost_usd, 1.2);
});

test('maxUsd is also read from budgets.maxUsd', async () => {
  const { result } = await go([toolTurn('a', { costUsd: 2 })], { budgets: { maxUsd: 1 } });
  assert.equal(result.ms_agent.stopReason, 'usd_budget');
  assert.equal(result.num_turns, 1);
});

test('without maxUsd nothing changes: a costly run is not stopped', async () => {
  const { result } = await go([toolTurn('a', { costUsd: 50 }), T({ text: 'fin', costUsd: 50 })]);
  assert.equal(result.ms_agent.stopReason, 'end');
});

test('usd_unknown: maxUsd set, a turn with no cost and no rates stops the loop after that turn', async () => {
  const { result, turnFn } = await go([toolTurn('a', { costUsd: null }), T({ text: 'never' })], { maxUsd: 1, provider: 'anthropic', model: 'no-such-model-xyz' });
  assert.equal(result.ms_agent.stopReason, 'usd_unknown');
  assert.equal(result.subtype, 'error_usd_unknown');
  assert.equal(result.num_turns, 1);
  assert.equal(turnFn.requests.length, 1);
  assert.equal(result.total_cost_usd, null);
});

test('a turn with no cost is estimated from rates when they exist, and maxUsd still applies', async () => {
  const config = { providers: { anthropic: { rates: { 'm-rated': { input: 1_000_000, output: 0 } } } } };
  const { result } = await go([toolTurn('a', { costUsd: null, usage: usage(1, 0) }), T({ text: 'never' })], { maxUsd: 1, config, model: 'm-rated' });
  assert.equal(result.ms_agent.stopReason, 'usd_budget', 'estimated $1.00 reaches the cap; it is not usd_unknown');
});

test('without maxUsd an unknown cost is not a stop (Tier-3 behaviour)', async () => {
  const { result } = await go([toolTurn('a', { costUsd: null }), T({ text: 'fin', costUsd: null })]);
  assert.equal(result.ms_agent.stopReason, 'end');
  assert.equal(result.total_cost_usd, null);
});

test('finalizeOnStop makes exactly one call (same tools, no tool run) after a budget stop and uses its text', async () => {
  const { result, turnFn, events } = await go([toolTurn('a'), toolTurn('b'), T({ text: 'FINDINGS' })], { budgets: { maxTurns: 2 }, finalizeOnStop: true });
  assert.equal(turnFn.requests.length, 3);
  const last = turnFn.requests[2].req;
  assert.deepEqual(last.tools, turnFn.requests[0].req.tools, 'the finalize call sends the same tools as the normal turns');
  assert.match(last.system, /Write your findings now/);
  assert.ok(turnFn.requests.every((r) => r.req.tools.length === 1));
  assert.equal(result.ms_agent.stopReason, 'max_turns', 'the original stop reason is kept');
  assert.equal(result.ms_agent.finalized, true);
  assert.equal(result.result, 'FINDINGS');
  assert.equal(result.is_error, true);
  assert.equal(events.filter((e) => e.type === 'assistant').length, 3);
});

test('finalizeOnStop: a tool call in the final reply is not run and no second call is made', async () => {
  const ran = [];
  const { turnFn, result } = await go([toolTurn('a'), toolTurn('b'), toolTurn('c')], { budgets: { maxTurns: 1 }, finalizeOnStop: true, toolExec: async (c) => { ran.push(c.id); return { content: 'ok' }; } });
  assert.equal(turnFn.requests.length, 2);
  assert.deepEqual(ran, ['a']);
  assert.equal(result.ms_agent.finalizeIgnoredToolCalls, 1, 'the tool call in the finalize reply is counted, not run');
  assert.equal(result.ms_agent.stopReason, 'max_turns');
});

test('finalizeOnStop reserves 10% of the dollar budget and also fires on usd_budget', async () => {
  const { result, turnFn } = await go([toolTurn('a', { costUsd: 0.95 }), T({ text: 'SUM', costUsd: 0.04 })], { maxUsd: 1, finalizeOnStop: true });
  assert.equal(result.ms_agent.stopReason, 'usd_budget', '$0.95 is over the 90% slice of $1');
  assert.equal(turnFn.requests.length, 2);
  assert.deepEqual(turnFn.requests[1].req.tools, turnFn.requests[0].req.tools);
  assert.equal(result.result, 'SUM');
});

test('finalizeOnStop does not run after a normal end or an error', async () => {
  const a = await go([T({ text: 'done' })], { finalizeOnStop: true });
  assert.equal(a.turnFn.requests.length, 1);
  assert.equal(a.result.ms_agent.stopReason, 'end');
  const b = await go([() => { throw new Error('boom'); }], { finalizeOnStop: true });
  assert.equal(b.result.ms_agent.stopReason, 'error');
  assert.equal(b.turnFn.requests.length, 1);
});

test('finalizeOnStop: a failing final call keeps the original stop reason and does not throw', async () => {
  const { result, turnFn } = await go([toolTurn('a'), () => { throw new Error('nope'); }], { budgets: { maxTurns: 1 }, finalizeOnStop: true });
  assert.equal(turnFn.requests.length, 2);
  assert.equal(result.ms_agent.stopReason, 'max_turns');
  assert.equal(result.ms_agent.finalized, true);
});

test('finalizeOnStop off: no extra call and no finalized key in ms_agent', async () => {
  const { result, turnFn } = await go([toolTurn('a'), toolTurn('b')], { budgets: { maxTurns: 1 } });
  assert.equal(turnFn.requests.length, 1);
  assert.equal('finalized' in result.ms_agent, false);
});
