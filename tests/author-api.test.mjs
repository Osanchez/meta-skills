/**
 * author-api.test.mjs — authoring through the `api` provider end to end, against a stubbed client.
 * No network and no key: the real provider module runs, only the SDK client is faked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { authorCandidate, resolveProvider, AUTHORING_PROVIDERS } from '../lib/author.mjs';
import { chatCompletion as apiChat } from '../lib/anthropic-api.mjs';
import { AUTHOR_RESPONSE_SCHEMA } from '../lib/schemas/author.mjs';
import { authoringRepoAccess } from '../lib/repo-access.mjs';
import { HARNESSES, API_MODELS, harnessAvailable } from '../lib/harness.mjs';
import { createCandidate } from '../lib/candidates.mjs';
import { candidatePath, stagingSkillDir } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

const CLEARED = { pass: true, blocking: [], warnings: [], checks: [], support: 3, daySupport: 2 };
const noopPush = async (id, { candidate }) => candidate;
const goodFiles = (name) => [{ path: 'SKILL.md', content: `---\nname: ${name}\ndescription: x\n---\n## Procedure\n1. Do it.\n` }];

function stubClient(text, stopReason = 'end_turn') {
  const calls = [];
  return {
    calls,
    beta: { messages: { stream(body) {
      calls.push(body);
      return { on() {}, finalMessage: async () => ({
        model: 'claude-opus-5-5', stop_reason: stopReason,
        content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 },
      }) };
    } } },
  };
}

const apiConfig = {
  authoring: {
    provider: 'api', maxAttempts: 2, maxCallsPerCandidate: 6,
    byHarness: { api: { model: 'claude-opus-5-5', effort: 'medium' } },
    models: { author: { model: 'claude-opus-5-5', effort: 'high' } },
    rates: { 'claude-opus-5-5': { inputPer1M: 4, outputPer1M: 20 } },
  },
};

test('resolveProvider("api") returns the Anthropic provider, and api is a listed provider', async () => {
  assert.ok(AUTHORING_PROVIDERS.includes('api'));
  assert.equal(await resolveProvider({ authoring: { provider: 'api' } }), apiChat);
});

test('authorCandidate through the api provider: job-specific model, JSON schema sent, draft reaches review', async (t) => {
  const skillName = `ms-test-api-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => {
    rmSync(candidatePath(candidate.id), { force: true });
    rmSync(stagingSkillDir(candidate.id, candidate.skillName), { recursive: true, force: true });
  });

  const client = stubClient(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' }));
  // Real provider module, injected client; everything else (job, schema, effort) is what author.mjs passes.
  const chatCompletion = (req, opts) => apiChat(req, { ...opts, client });
  const runGates = async () => ({ overallPass: true, structureScore: 92, passingScore: 85, rows: [] });

  const result = await authorCandidate(candidate.id, { config: apiConfig, chatCompletion, runGates, pushCandidateBranch: noopPush, sessions: [] });
  assert.equal(result.status, 'awaiting_review');
  assert.equal(client.calls.length, 1);
  const body = client.calls[0];
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.output_config.effort, 'high', 'the author job setting wins over byHarness.api');
  assert.deepEqual(body.output_config.format, { type: 'json_schema', schema: AUTHOR_RESPONSE_SCHEMA });
});

test('a truncated api response (max_tokens) fails the candidate with the truncation message', async (t) => {
  const skillName = `ms-test-api-trunc-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => {
    rmSync(candidatePath(candidate.id), { force: true });
    rmSync(stagingSkillDir(candidate.id, candidate.skillName), { recursive: true, force: true });
  });
  const client = stubClient('{"files":[', 'max_tokens');
  await assert.rejects(
    authorCandidate(candidate.id, { config: apiConfig, chatCompletion: (r, o) => apiChat(r, { ...o, client }), runGates: async () => ({}), pushCandidateBranch: noopPush, sessions: [] }),
    /truncated/,
  );
});

test('CLI providers get the same json_schema request as api', async (t) => {
  const skillName = `ms-test-cli-fmt-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => {
    rmSync(candidatePath(candidate.id), { force: true });
    rmSync(stagingSkillDir(candidate.id, candidate.skillName), { recursive: true, force: true });
  });
  let seen;
  const chatCompletion = async (req) => { seen = req.responseFormat; return { choices: [{ message: { content: JSON.stringify({ files: goodFiles(skillName) }) } }] }; };
  await authorCandidate(candidate.id, {
    config: { authoring: { provider: 'claude-code', maxAttempts: 1, maxCallsPerCandidate: 6 } },
    chatCompletion, runGates: async () => ({ overallPass: true, rows: [] }), pushCandidateBranch: noopPush, sessions: [],
  });
  assert.equal(seen.type, 'json_schema', 'no provider-specific branch; the CLI providers ignore the schema themselves');
  assert.ok(seen.schema);
});

test('repo access is unsupported under every provider, with a reason', () => {
  const a = authoringRepoAccess({ authoring: {} }, 'api');
  assert.equal(a.supported, false);
  assert.match(a.reason, /session transcript only/);
  assert.equal(authoringRepoAccess({ authoring: {} }, 'claude-code').supported, false);
});

test('the api harness has a static model list and needs no binary', () => {
  assert.equal(HARNESSES.api.label, 'Anthropic API');
  assert.equal(HARNESSES.api.modelSource, 'static');
  assert.deepEqual(API_MODELS.map((m) => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.equal(harnessAvailable('api'), true);
});

test('resolveProvider(config, job) follows models.<job>.provider to the adapter chat', async () => {
  const gem = (await import('../lib/providers/gemini.mjs')).chat;
  const or = (await import('../lib/providers/openrouter.mjs')).chat;
  const cfg = { models: { judge: { provider: 'gemini' }, summaries: { provider: 'openrouter', model: 'vendor/m' } } };
  assert.equal(await resolveProvider(cfg, 'judge'), gem);
  assert.equal(await resolveProvider(cfg, 'summaries'), or);
  assert.equal(await resolveProvider(cfg, 'author'), apiChat); // unconfigured jobs default to anthropic
  assert.equal(await resolveProvider(cfg), apiChat); // job defaults to author
  assert.equal(await resolveProvider({ models: { author: { provider: 'api' } } }), apiChat); // alias
});

test('a stubbed Gemini client receives the single-shot call routed by resolveProvider', async () => {
  const cfg = { models: { tests: { provider: 'gemini', model: 'gemini-4-neon' } } };
  const chat = await resolveProvider(cfg, 'tests');
  const calls = [];
  const client = { interactions: { create: async (b) => { calls.push(b); return { status: 'completed', model: 'gemini-4-neon', output_text: '{}', steps: [], usage: {} }; } } };
  const schema = { type: 'object' };
  await chat({ messages: [{ role: 'user', content: 'x' }], responseFormat: { type: 'json_schema', schema } }, { config: cfg, job: 'tests', client, recordUsage: false });
  assert.equal(calls[0].model, 'gemini-4-neon');
  assert.deepEqual(calls[0].response_format.schema, schema);
});
