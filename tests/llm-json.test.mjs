import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, extractJsonObject } from '../lib/llm-json.mjs';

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
  assert.equal(extractJsonObject('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(extractJsonObject('Here you go:\n{"a":1}\nhope that helps'), '{"a":1}');
  assert.equal(extractJsonObject('{"a":1}'), '{"a":1}');
  assert.equal(extractJsonObject('no object here').trim(), 'no object here');
  assert.equal(extractJsonObject(null), '');
});

test('extractJsonObject does not search a reply that is already an object for a fence', () => {
  const reply = '{"text":"a\n```\n## Positive\n```\nb"}';
  assert.equal(extractJsonObject(reply), reply);
});
