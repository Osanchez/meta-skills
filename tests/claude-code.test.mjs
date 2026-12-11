/**
 * claude-code.test.mjs — the Claude Code authoring provider.
 *
 * No real CLI calls: every test drives the pure functions or a stub binary. An authoring provider
 * that spends money per test run would not get run.
 *
 * The assertions that carry risk: the egress guard must still fire (the transport changed, the
 * guarantee must not), tools must be refused explicitly, and a CLI-reported error must not be
 * dressed up as a truncation — that would invent a cause the CLI never reported.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildPrompt, buildClaudeArgs, extractJsonObject, resolveClaudeBinary, chatCompletion, ClaudeCodeError,
} from '../lib/claude-code.mjs';
import { EgressBlockedError } from '../lib/egress-guard.mjs';

/** A fake `claude` that echoes a fixed JSON payload and records the argv it was given. */
function stubCli(t, payload, { exitCode = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-claude-'));
  const argvLog = join(dir, 'argv.txt');
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > ${argvLog}\ncat <<'EOF'\n${JSON.stringify(payload)}\nEOF\nexit ${exitCode}\n`);
  chmodSync(bin, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { bin, argv: () => readFileSync(argvLog, 'utf8').split('\n') };
}

const OK = { result: '{"skillName":"x"}', model: 'claude-sonnet-5', is_error: false, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } };

test('buildPrompt keeps the system message separate from the conversation', () => {
  const { system, prompt } = buildPrompt([
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'U1' },
    { role: 'assistant', content: 'A1' },
  ]);
  assert.equal(system, 'SYS');
  assert.match(prompt, /U1/);
  assert.match(prompt, /Assistant:\nA1/, 'assistant turns stay attributed');
  assert.doesNotMatch(prompt, /SYS/, 'the system message is not duplicated into the prompt');
});

test('extractJsonObject finds the object in fenced, prefixed and bare output', () => {
  // The CLI has no response_format, so the model may wrap its answer. All three shapes are real.
  assert.equal(extractJsonObject('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(extractJsonObject('Here you go:\n{"a":1}\nhope that helps'), '{"a":1}');
  assert.equal(extractJsonObject('{"a":1}'), '{"a":1}');
  assert.equal(extractJsonObject('no object here').trim(), 'no object here');
  assert.equal(extractJsonObject(null), '');
});

test('resolveClaudeBinary honours an explicit override before probing paths', () => {
  assert.equal(resolveClaudeBinary({ METASKILLS_CLAUDE_BIN: '/custom/claude' }), '/custom/claude');
  // Without one it still returns something callable rather than throwing at resolve time — the
  // actionable error belongs at the call, where it can name the fix.
  assert.ok(resolveClaudeBinary({}).length > 0);
});

test('the egress guard still fires — the transport changed, the guarantee did not', async () => {
  // The whole point: redaction is the only thing between session content and an inference endpoint,
  // and swapping HTTP for a subprocess must not quietly remove the check.
  await assert.rejects(
    () => chatCompletion({
      messages: [{ role: 'user', content: `the rotated secret for this integration is ghp_${'a'.repeat(36)} do not log it` }],
    }, { config: {}, binary: '/nonexistent-should-never-be-reached' }),
    EgressBlockedError,
  );
});

test('a successful call returns an OpenAI-shaped response author.mjs can read unchanged', async (t) => {
  const { bin } = stubCli(t, OK);
  const r = await chatCompletion(
    { messages: [{ role: 'user', content: 'draft it' }], responseFormat: { type: 'json_object' } },
    { config: { authoring: {} }, binary: bin },
  );
  assert.equal(r.choices[0].message.content, '{"skillName":"x"}');
  assert.equal(r.choices[0].finish_reason, 'stop');
  assert.equal(r.usage.total_tokens, 15);
  assert.equal(r._provider, 'claude-code');
});

test('tools are refused explicitly, not left to the CLI default', async (t) => {
  const { bin, argv } = stubCli(t, OK);
  await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }, { config: {}, binary: bin });
  const args = argv();
  // Authoring runs against the REAL repo, unlike the bench harness which uses a throwaway worktree.
  // A drafting step that can edit files is a different change entirely.
  assert.ok(args.includes('--disallowed-tools'), 'must pass --disallowed-tools');
  for (const tool of ['Bash', 'Edit', 'Write']) {
    assert.ok(args.includes(tool), `${tool} must be refused`);
  }
  assert.equal(args.includes('--permission-mode'), false, 'never bypassPermissions here');
});

test('a CLI-reported error is raised as an error, not disguised as truncation', async (t) => {
  // `is_error` and `finish_reason: length` are different facts. Mapping one to the other would
  // invent a cause the CLI never reported, and send the reader chasing a token limit that is not
  // the problem.
  const { bin } = stubCli(t, { ...OK, is_error: true, result: 'rate limit reached' });
  await assert.rejects(
    () => chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }, { config: {}, binary: bin }),
    (err) => err instanceof ClaudeCodeError && /rate limit reached/.test(err.message),
  );
});

test('non-JSON stdout fails loudly rather than yielding empty content', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-claude-bad-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, '#!/bin/sh\necho "not json at all"\n');
  chmodSync(bin, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Returning '' here would look like a model that answered nothing, and the retry loop would burn
  // every attempt on it.
  await assert.rejects(
    () => chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }, { config: {}, binary: bin }),
    ClaudeCodeError,
  );
});

test('a missing binary names the fix, including the systemd PATH trap', async () => {
  await assert.rejects(
    () => chatCompletion({ messages: [{ role: 'user', content: 'hi' }] },
      { config: {}, binary: join(tmpdir(), 'definitely-not-claude-xyz') }),
    (err) => err instanceof ClaudeCodeError
      && /METASKILLS_CLAUDE_BIN/.test(err.message)
      && /PATH/.test(err.message),
  );
});

test('buildClaudeArgs: no repos -> every tool refused, no --add-dir, no read grant', () => {
  const args = buildClaudeArgs({ composed: 'x', wantsJson: true });
  const dis = args.slice(args.indexOf('--disallowed-tools') + 1);
  for (const t of ['Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'Task', 'WebFetch', 'WebSearch', 'NotebookEdit']) {
    assert.ok(dis.includes(t), `${t} refused when no repos`);
  }
  assert.equal(args.includes('--add-dir'), false);
  assert.equal(args.includes('--allowed-tools'), false);
});

test('buildClaudeArgs: with repos -> read trio allowed, each repo --add-dir, Bash STILL refused', () => {
  const args = buildClaudeArgs({ composed: 'x', repoDirs: [{ name: 'web-app', path: '/r/web-app' }, { name: 'shared-lib', path: '/r/shared-lib' }] });
  const dis = args.slice(args.indexOf('--disallowed-tools') + 1, args.indexOf('--allowed-tools'));
  // Read access must never become run/write access.
  for (const t of ['Bash', 'Edit', 'Write', 'Task', 'WebFetch', 'WebSearch', 'NotebookEdit']) {
    assert.ok(dis.includes(t), `${t} STILL refused with repo read on`);
  }
  for (const t of ['Read', 'Glob', 'Grep']) assert.ok(!dis.includes(t), `${t} no longer refused`);
  const allowed = args.slice(args.indexOf('--allowed-tools') + 1);
  for (const t of ['Read', 'Glob', 'Grep']) assert.ok(allowed.includes(t), `${t} explicitly allowed`);
  // Each repo added, in order.
  const addDirs = args.filter((a, i) => args[i - 1] === '--add-dir');
  assert.deepEqual(addDirs, ['/r/web-app', '/r/shared-lib']);
});

test('chatCompletion passes repoDirs through as --add-dir and drops Read from the refusal list', async (t) => {
  const { bin, argv } = stubCli(t, OK);
  await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] },
    { config: {}, binary: bin, repoDirs: [{ name: 'web-app', path: '/r/web-app' }] });
  const args = argv();
  assert.ok(args.includes('--add-dir') && args.includes('/r/web-app'), 'repo added');
  const dis = args.slice(args.indexOf('--disallowed-tools') + 1, args.indexOf('--allowed-tools'));
  assert.ok(dis.includes('Bash'), 'Bash still refused');
  assert.ok(!dis.includes('Read'), 'Read allowed for repo access');
});

test('a json_schema request takes the same JSON path as json_object', async (t) => {
  const { bin, argv } = stubCli(t, { ...OK, result: 'Sure:\n```json\n{"skillName":"x"}\n```' });
  const res = await chatCompletion(
    { messages: [{ role: 'user', content: 'hi' }], responseFormat: { type: 'json_schema', schema: { type: 'object' } } },
    { config: {}, binary: bin });
  assert.equal(res.choices[0].message.content, '{"skillName":"x"}', 'fenced output is extracted to the bare object');
  assert.ok(argv().join('\n').includes('Respond with a single JSON object'), 'the JSON instruction is in the prompt');
});
