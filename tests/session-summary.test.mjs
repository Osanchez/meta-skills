/**
 * session-summary.test.mjs — the atlas's summarisation contract: cached on content, validated on
 * return, guarded on egress, and absent-means-absent throughout.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  renderSession, sessionFingerprint, summariseSessionBatch, summariseSessions,
  cachedSessionSummary, loadSessionSummaryCache, WORK_TYPES,
} from '../lib/session-summary.mjs';
import { fakeBearerToken } from './corpus.mjs';

let seq = 0;
function fixtureSession(overrides = {}) {
  seq += 1;
  return {
    sessionId: `sess-${seq}`,
    source: 'claude',
    repoName: 'web-app',
    startedAt: '2026-08-20T10:00:00.000Z',
    endedAt: '2026-08-20T11:00:00.000Z',
    prompt: 'fix the report export API bug',
    title: 'report export bug',
    outcome: 'success',
    stepCount: 3,
    steps: [
      { tool_name: 'Bash', tool_input: { command: 'grep -rn mount_volume orders/' } },
      { tool_name: 'Edit', tool_input: { file_path: 'orders/views.py' } },
      { tool_name: 'Bash', tool_input: { command: 'podman exec app-tools pytest orders/tests' } },
    ],
    ...overrides,
  };
}

/** A chat stub answering the contract for every session id it is shown. */
function stubChat(perSession = {}) {
  const calls = [];
  const chatCompletion = async ({ messages }) => {
    calls.push(messages);
    const body = messages.find((m) => m.role === 'user')?.content ?? '';
    const ids = [...body.matchAll(/^### (\S+)$/gm)].map((m) => m[1]);
    const out = {};
    for (const id of ids) {
      out[id] = perSession[id]
        ?? { task: `worked on something in ${id}`, subject: 'report export API', workType: 'fix' };
    }
    return { choices: [{ message: { content: JSON.stringify(out) } }] };
  };
  return { calls, chatCompletion };
}

test('the fingerprint is content: a changed prompt changes it, a same session does not', () => {
  const s = fixtureSession();
  assert.equal(sessionFingerprint(s), sessionFingerprint({ ...s }));
  assert.notEqual(sessionFingerprint(s), sessionFingerprint({ ...s, prompt: 'a different ask' }));
});

test('renderSession names the skills invoked, or says none', () => {
  const bare = fixtureSession();
  assert.match(renderSession(bare), /skills invoked: none/);
  const withSkill = fixtureSession({
    steps: [...bare.steps, { tool_name: 'Skill', tool_input: { skill: 'report-view' } }],
  });
  assert.match(renderSession(withSkill), /skills invoked: report-view/);
});

test('a valid batch answer is parsed; workType outside the vocabulary becomes other, visibly', async () => {
  const a = fixtureSession();
  const b = fixtureSession();
  const { chatCompletion } = stubChat({
    [a.sessionId]: { task: 'fixed an invoice bug', subject: 'invoice API', workType: 'fix' },
    [b.sessionId]: { task: 'poked around', subject: 'unknown', workType: 'refactoring-spree' },
  });
  const got = await summariseSessionBatch([a, b], { chatCompletion });
  assert.equal(got.get(a.sessionId).workType, 'fix');
  assert.equal(got.get(b.sessionId).workType, 'other');
  assert.equal(got.get(b.sessionId).workTypeRaw, 'refactoring-spree');
  assert.ok(WORK_TYPES.includes('fix'));
});

test('an entry missing subject is dropped with a reason, never stored partial', async () => {
  const a = fixtureSession();
  const { chatCompletion } = stubChat({ [a.sessionId]: { task: 'did things', workType: 'fix' } });
  const got = await summariseSessionBatch([a], { chatCompletion });
  assert.equal(got.get(a.sessionId), undefined);
  assert.equal(got.dropped.length, 1);
  assert.match(got.dropped[0].why, /subject/);
});

test('dryRun previews the batch and writes nothing', async () => {
  const a = fixtureSession();
  const result = await summariseSessions([a], { dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.toSummarise, 1);
  assert.match(result.samplePrompt, new RegExp(a.sessionId));
  assert.equal(cachedSessionSummary(a, loadSessionSummaryCache()), null);
});

test('a real run writes through the cache, and the second run is free', async () => {
  const a = fixtureSession();
  const stub = stubChat();
  const first = await summariseSessions([a], { chatCompletion: stub.chatCompletion });
  assert.equal(first.written, 1);
  assert.ok(cachedSessionSummary(a));

  const second = await summariseSessions([a], { chatCompletion: stub.chatCompletion });
  assert.equal(second.cached, 1);
  assert.equal(second.written, 0);
  assert.equal(stub.calls.length, 1, 'a cached session must not be re-sent');
});

test('a credential-shaped session is BLOCKED by the egress guard, costs only itself, and stays unsummarised', async () => {
  const dirty = fixtureSession({
    steps: [{ tool_name: 'Bash', tool_input: { command: `curl -H "${fakeBearerToken()}" http://x` } }],
  });
  const clean = fixtureSession();
  const stub = stubChat();
  const result = await summariseSessions([dirty, clean], { chatCompletion: stub.chatCompletion });
  assert.equal(result.blocked.length, 1);
  assert.equal(result.blocked[0].sessionId, dirty.sessionId);
  assert.equal(result.written, 1, 'the clean session in the same run must still be summarised');
  assert.equal(cachedSessionSummary(dirty), null);
});
