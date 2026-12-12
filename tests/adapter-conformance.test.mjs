/**
 * adapter-conformance.test.mjs — spec U7: runLoop driven with each provider adapter's REAL turn() and
 * appendToolResults() over a stub client (no network, no key). Two tool turns, then end.
 * Checks the history shape, that the tool results the adapter hands to its egress guard are the
 * redacted ones, and that a planted fake key never appears in any request body.
 * Run with: node --test --import ./tests/setup-isolated-state.mjs tests/adapter-conformance.test.mjs
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLoop } from '../bench/agent/loop.mjs';
import { createReadOnlyTools } from '../bench/agent/ro-tool-host.mjs';
import { EgressBlockedError } from '../lib/egress-guard.mjs';
import * as anthropic from '../lib/providers/anthropic.mjs';
import * as gemini from '../lib/providers/gemini.mjs';
import * as openrouter from '../lib/providers/openrouter.mjs';

const FAKE_KEY = `sk-ant-api03-${'X'.repeat(40)}`;
const RUN_OF_X = /X{12}/; // any slice of the planted key
const TASK = 'Explore the repo and report what you find.';

let root; let repo; let tools;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-conform-'));
  repo = realpathSync(root);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'config.txt'), `service: demo\nanthropic key for the demo: ${FAKE_KEY}\nend\n`);
  tools = createReadOnlyTools({ roots: [repo], gitLog: false });
});
after(() => { tools?.dispose(); rmSync(root, { recursive: true, force: true }); });

const U = { input: 10, output: 5 };

/** Per-adapter: a stub client whose replies are two tool turns (Read, Glob) then an end turn. */
const ADAPTERS = {
  anthropic: {
    mod: anthropic,
    client(bodies) {
      const replies = [
        { stop_reason: 'tool_use', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: join(repo, 'src', 'config.txt') } }] },
        { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Glob', input: { pattern: '**/*.txt' } }] },
        { stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done.' }] },
      ];
      let i = 0;
      return { beta: { messages: { stream(body) {
        bodies.push(JSON.parse(JSON.stringify(body)));
        const r = replies[i++];
        return { finalMessage: async () => ({ ...r, model: 'stub-model', usage: { input_tokens: 10, output_tokens: 5 } }) };
      } } } };
    },
    bodyHistory: (b) => b.messages,
  },
  gemini: {
    mod: gemini,
    client(bodies) {
      const replies = [
        { steps: [{ type: 'function_call', id: 'fc_1', name: 'Read', arguments: { file_path: join(repo, 'src', 'config.txt') } }] },
        { steps: [{ type: 'function_call', id: 'fc_2', name: 'Glob', arguments: { pattern: '**/*.txt' } }] },
        { steps: [{ type: 'model_output', content: [{ type: 'text', text: 'All done.' }] }], output_text: 'All done.' },
      ];
      let i = 0;
      return { interactions: { async create(body) {
        bodies.push(JSON.parse(JSON.stringify(body)));
        return { status: 'completed', model: 'stub-model', usage: { total_input_tokens: 10, total_output_tokens: 5 }, ...replies[i++] };
      } } };
    },
    bodyHistory: (b) => b.input,
  },
  openrouter: {
    mod: openrouter,
    client(bodies) {
      const msg = (calls, content = null) => ({ role: 'assistant', content, ...(calls ? { tool_calls: calls } : {}) });
      const replies = [
        { finish_reason: 'tool_calls', message: msg([{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: JSON.stringify({ file_path: join(repo, 'src', 'config.txt') }) } }]) },
        { finish_reason: 'tool_calls', message: msg([{ id: 'call_2', type: 'function', function: { name: 'Glob', arguments: JSON.stringify({ pattern: '**/*.txt' }) } }]) },
        { finish_reason: 'stop', message: msg(null, 'All done.') },
      ];
      let i = 0;
      return { chat: { completions: { async create(body) {
        bodies.push(JSON.parse(JSON.stringify(body)));
        return { model: 'stub-model', usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [replies[i++]] };
      } } } };
    },
    bodyHistory: (b) => b.messages,
  },
};

/** Drive the loop with the adapter's real turn and appendToolResults. */
async function drive(name) {
  const { mod, client } = ADAPTERS[name];
  const bodies = [];
  const c = client(bodies);
  const appended = []; // what the adapter was handed: the tool results
  const histories = [];
  const events = [];
  const result = await runLoop({
    task: TASK, tools: tools.definitions, toolExec: tools.execute, provider: name, model: 'stub-model',
    budgets: { maxTurns: 6 }, recordUsage: false, emit: (e) => events.push(e),
    turnFn: (req, opts) => mod.turn(req, { ...opts, client: c }),
    appendFn: (history, t, results) => {
      appended.push(JSON.parse(JSON.stringify(results)));
      const out = mod.appendToolResults(history, t, results);
      histories.push(out);
      return out;
    },
  });
  return { result, bodies, appended, histories, events };
}

for (const name of Object.keys(ADAPTERS)) {
  test(`${name}: two tool turns then end, the loop is not killed by the egress guard`, async () => {
    const { result, bodies } = await drive(name);
    assert.equal(result.ms_agent.stopReason, 'end', result.result);
    assert.equal(result.is_error, false);
    assert.equal(result.num_turns, 3);
    assert.equal(bodies.length, 3, 'one request per turn');
  });

  test(`${name}: history grows in the adapter's native shape`, async () => {
    const { bodies } = await drive(name);
    const h = ADAPTERS[name].bodyHistory(bodies[2]); // the request that carries both tool rounds
    const shape = h.map((m) => {
      if (name === 'anthropic') return `${m.role}:${typeof m.content === 'string' ? 'text' : m.content.map((b) => b.type).join('+')}`;
      if (name === 'gemini') return m.type;
      return m.role === 'assistant' ? `assistant${m.tool_calls ? ':tool_calls' : ''}` : m.role;
    });
    const expected = {
      anthropic: ['user:text', 'assistant:text+tool_use', 'user:tool_result', 'assistant:tool_use', 'user:tool_result'],
      gemini: ['user_input', 'function_call', 'function_result', 'function_call', 'function_result'],
      openrouter: ['system', 'user', 'assistant:tool_calls', 'tool', 'assistant:tool_calls', 'tool'],
    }[name];
    assert.deepEqual(shape, expected);
    // Tool results answer the call ids, in call order.
    const ids = h.flatMap((m) => {
      if (name === 'anthropic') return Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : [];
      if (name === 'gemini') return m.type === 'function_result' ? [m.call_id] : [];
      return m.role === 'tool' ? [m.tool_call_id] : [];
    });
    assert.deepEqual(ids, { anthropic: ['toolu_1', 'toolu_2'], gemini: ['fc_1', 'fc_2'], openrouter: ['call_1', 'call_2'] }[name]);
  });

  test(`${name}: appendToolResults does not mutate the old history`, async () => {
    const { histories } = await drive(name);
    assert.equal(histories.length, 2);
    assert.ok(histories[1].length > histories[0].length);
    assert.notEqual(histories[0], histories[1]);
  });

  test(`${name}: the results handed to the adapter are redacted, and the key is in no request`, async () => {
    const { appended, bodies, histories, events } = await drive(name);
    assert.equal(appended.length, 2);
    const read = appended[0][0];
    assert.equal(read.isError, false);
    assert.match(read.content, /service: demo/, 'the file was read');
    assert.doesNotMatch(read.content, RUN_OF_X, 'the key is redacted before the adapter sees it');
    assert.match(read.content, /REDACTED/i);
    for (const h of histories) assert.doesNotMatch(JSON.stringify(h), RUN_OF_X);
    for (const b of bodies) assert.doesNotMatch(JSON.stringify(b), RUN_OF_X, 'no request body carries the key');
    for (const e of events) assert.doesNotMatch(JSON.stringify(e), RUN_OF_X, 'no emitted event carries the key');
  });

  test(`${name}: control, the same key unredacted WOULD be stopped by this adapter's egress guard`, async () => {
    const { mod, client } = ADAPTERS[name];
    const c = client([]);
    const leaky = (text) => {
      const turnResult = {
        raw: name === 'gemini' ? [{ type: 'function_call', id: 'x1', name: 'Read', arguments: {} }]
          : name === 'anthropic' ? { role: 'assistant', content: [{ type: 'tool_use', id: 'x1', name: 'Read', input: {} }] }
            : { role: 'assistant', content: null, tool_calls: [{ id: 'x1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
        toolCalls: [{ id: 'x1', name: 'Read', input: {}, runnable: true }],
      };
      return mod.appendToolResults([{ role: 'user', content: TASK }], turnResult, [{ id: 'x1', content: text, isError: false }]);
    };
    const history = leaky(`anthropic key for the demo: ${FAKE_KEY}`);
    await assert.rejects(
      () => mod.turn({ system: 'sys', history, tools: tools.definitions, maxTokens: 100 }, { client: c, model: 'stub-model', recordUsage: false }),
      (e) => e instanceof EgressBlockedError || e?.name === 'EgressBlockedError',
    );
  });
}
