import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStreamResult, claudeEventToProgress, requestTimeoutMs } from '../lib/providers/progress.mjs';

const RESULT = { type: 'result', subtype: 'success', result: '{"files":[]}', is_error: false, total_cost_usd: 0.37, duration_ms: 19475, usage: { input_tokens: 10, output_tokens: 5 } };

test('parseStreamResult takes the final result event, and still accepts a single json object', () => {
  const stream = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-5' }),
    'a warning line that is not json',
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }),
    JSON.stringify(RESULT),
  ].join('\n');
  assert.equal(parseStreamResult(stream).total_cost_usd, 0.37);
  assert.equal(parseStreamResult(JSON.stringify({ result: 'x', is_error: false })).result, 'x');
  assert.equal(parseStreamResult('not json'), null);
});

test('claudeEventToProgress: deltas, tool calls and lifecycle', () => {
  assert.deepEqual(claudeEventToProgress({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'ab' } } }), [{ kind: 'text', text: 'ab' }]);
  assert.deepEqual(claudeEventToProgress({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'hmm' } } }), [{ kind: 'thinking', text: 'hmm' }]);
  assert.deepEqual(claudeEventToProgress({
    type: 'assistant', message: { content: [{ type: 'text', text: 'already streamed' }, { type: 'tool_use', name: 'Read', input: { file_path: '/r/SKILL.md' } }] },
  }), [{ kind: 'tool', name: 'Read', detail: '/r/SKILL.md' }]);
  assert.match(claudeEventToProgress(RESULT)[0].text, /Model reply received in 19s · \$0\.37/);
  assert.deepEqual(claudeEventToProgress({ type: 'user' }), []);
  assert.deepEqual(claudeEventToProgress(null), []);
});

test('requestTimeoutMs defaults to 120s and extends to 600s with repo access', () => {
  assert.equal(requestTimeoutMs(), 120000);
  assert.equal(requestTimeoutMs({ authoring: { requestTimeoutSeconds: 30 } }), 30000);
  assert.equal(requestTimeoutMs({}, ['/r']), 600000);
  assert.equal(requestTimeoutMs({ authoring: { requestTimeoutSeconds: 900 } }, ['/r']), 900000);
});
