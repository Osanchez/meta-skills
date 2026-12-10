/**
 * kiro-adapter.test.mjs — the Kiro → Claude-shaped-payload mapping.
 *
 * Verifies parity: a folded Kiro session yields the same payload shape appendStepToSession expects,
 * with tool names mapped to their Claude equivalents so downstream classification is identical, and
 * with input/response fields named so redact.mjs scrubs them on the live path.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapKiroTool, kiroResultsToPayloads, promptText } from '../lib/kiro/adapter.mjs';

test('mapKiroTool maps each Kiro tool to its Claude equivalent with redactable field names', () => {
  assert.deepEqual(mapKiroTool('ExecuteCmd', { command: 'ls', working_dir: '.' }),
    { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '.' });
  assert.deepEqual(mapKiroTool('FileWrite', { command: 'create', path: 'a.js', content: 'x' }),
    { tool_name: 'Write', tool_input: { file_path: 'a.js', content: 'x' } });
  assert.deepEqual(mapKiroTool('FileRead', { operations: [{ path: 'b.md' }] }),
    { tool_name: 'Read', tool_input: { file_path: 'b.md' } });
  // MCP maps to Claude's mcp__<server>__<tool> naming so context_resolve classifies identically.
  assert.equal(mapKiroTool('Mcp', { serverName: 'context-mcp', toolName: 'context_resolve', params: {} }).tool_name,
    'mcp__context-mcp__context_resolve');
  // Non-actionable / unknown kinds fold to nothing.
  assert.equal(mapKiroTool('Summary', {}), null);
  assert.equal(mapKiroTool('SomethingNew', {}), null);
});

test('kiroResultsToPayloads flattens result stdout/stderr into a Claude-shaped tool_response', () => {
  const event = { kind: 'ToolResults', data: { results: {
    tooluse_abc: {
      tool: { kind: { BuiltIn: { ExecuteCmd: { command: 'echo hi', working_dir: '.' } } } },
      result: { Success: { items: [{ Json: { stdout: 'hi\n', stderr: '', exit_status: '0' } }] } },
    },
  } } };
  const [p] = kiroResultsToPayloads(event, 'sess-1', { repoCwd: '/repo/dev-tools' });
  assert.equal(p.session_id, 'sess-1');
  assert.equal(p.tool_name, 'Bash');
  assert.equal(p.tool_use_id, 'tooluse_abc');
  assert.equal(p.tool_input.command, 'echo hi');
  assert.equal(p.tool_response.stdout, 'hi\n');
  // working_dir "." falls back to the detected repo cwd so repoName resolves.
  assert.equal(p.cwd, '/repo/dev-tools');
});

test('an Error result becomes a stderr tool_response, still a valid payload', () => {
  const event = { kind: 'ToolResults', data: { results: {
    t1: { tool: { kind: { BuiltIn: { ExecuteCmd: { command: 'bad', working_dir: '/x' } } } },
          result: { Error: 'command failed: nonzero exit' } },
  } } };
  const [p] = kiroResultsToPayloads(event, 's');
  assert.equal(p.tool_response.stderr, 'command failed: nonzero exit');
});

test('promptText pulls the user prompt (a signal Claude capture lacks)', () => {
  const e = { kind: 'Prompt', data: { content: [{ kind: 'Text', data: 'spin up the stack' }] } };
  assert.equal(promptText(e), 'spin up the stack');
});
