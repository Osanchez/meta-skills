/**
 * call-site-schemas.test.mjs — every single-shot JSON call site passes a JSON Schema and its job
 * name to the provider, and each schema accepts the response shapes the parsers already handle.
 * The chat function is stubbed; nothing here reaches a model.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FILES_PROPOSAL_SCHEMA } from '../lib/schemas/files-proposal.mjs';
import { SKILL_CHAT_SCHEMA, INTAKE_SCHEMA } from '../lib/schemas/skill-chat.mjs';
import { PROBE_DRAFT_SCHEMA } from '../lib/schemas/probe-draft.mjs';
import { buildNamingSchema, SUGGEST_DOMAINS_SCHEMA } from '../lib/schemas/atlas.mjs';
import { buildSessionSummarySchema } from '../lib/schemas/session-summary.mjs';
import { buildWindowSummarySchema } from '../lib/schemas/window-summary.mjs';
import { autofixCandidate } from '../lib/autofix.mjs';
import { skillChatTurn, intakeChatTurn } from '../lib/skill-chat.mjs';
import { draftTestProposal } from '../lib/test-draft.mjs';
import { draftProbeProposal } from '../lib/probe-draft.mjs';
import { nameClusters, suggestDomains } from '../lib/atlas.mjs';
import { summariseSessionBatch, sessionFingerprint, loadSessionSummaryCache, saveSessionSummaryCache, WORK_TYPES } from '../lib/session-summary.mjs';
import { summariseBatch } from '../lib/window-summary.mjs';
import { saveSession } from '../lib/session-store/index.mjs';
import { createCandidate, transition } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { candidatePath, stagingSkillDir, SKILLS_DIR } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

/** Minimal validator for the subset we use: type, properties, required, additionalProperties:false, items, enum. */
function validate(schema, value, path = '$') {
  const errs = [];
  const t = schema.type;
  if (t === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path}: not an object`];
    for (const k of schema.required ?? []) if (!(k in value)) errs.push(`${path}.${k}: required`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties?.[k]) errs.push(...validate(schema.properties[k], v, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: additional property`);
    }
  } else if (t === 'array') {
    if (!Array.isArray(value)) return [`${path}: not an array`];
    value.forEach((v, i) => errs.push(...validate(schema.items, v, `${path}[${i}]`)));
  } else if (t === 'string') {
    if (typeof value !== 'string') errs.push(`${path}: not a string`);
    else if (schema.enum && !schema.enum.includes(value)) errs.push(`${path}: not in enum`);
  } else if (t === 'number') {
    if (typeof value !== 'number') errs.push(`${path}: not a number`);
  }
  return errs;
}
const ok = (schema, value) => assert.deepEqual(validate(schema, value), []);
const bad = (schema, value) => assert.notDeepEqual(validate(schema, value), []);

/** Structured-outputs subset: closed objects, no keywords the API rejects. */
function lint(schema, path = '$') {
  const banned = ['minLength', 'maxLength', 'minimum', 'maximum', 'pattern', 'maxItems', 'patternProperties', '$ref', 'oneOf'];
  for (const k of banned) assert.ok(!(k in schema), `${path} uses ${k}`);
  if (schema.type === 'object') {
    assert.equal(schema.additionalProperties, false, `${path} must close additionalProperties`);
    for (const r of schema.required ?? []) assert.ok(r in schema.properties, `${path}.${r} required but undeclared`);
    for (const [k, v] of Object.entries(schema.properties ?? {})) lint(v, `${path}.${k}`);
  }
  if (schema.type === 'array') lint(schema.items, `${path}[]`);
}

const reply = (obj) => async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }] });
/** A stub that records its arguments, then answers `obj`. */
function capture(obj) {
  const calls = [];
  const fn = async (req, opts) => { calls.push({ req, opts }); return reply(obj)(); };
  return { calls, fn };
}
const assertSchemaCall = (call, job, schema) => {
  assert.equal(call.req.responseFormat.type, 'json_schema');
  assert.equal(call.opts.job, job);
  if (schema) assert.deepEqual(call.req.responseFormat.schema, schema);
  lint(call.req.responseFormat.schema);
};

test('schemas are within the structured-outputs subset', () => {
  for (const s of [FILES_PROPOSAL_SCHEMA, SKILL_CHAT_SCHEMA, INTAKE_SCHEMA, PROBE_DRAFT_SCHEMA, SUGGEST_DOMAINS_SCHEMA,
    buildNamingSchema(['c-1']), buildSessionSummarySchema(['s-1'], WORK_TYPES), buildWindowSummarySchema(['s-1#1'])]) lint(s);
});

test('schemas accept the response shapes the parsers handle, and reject malformed ones', () => {
  const files = [{ path: 'SKILL.md', content: 'x' }];
  ok(FILES_PROPOSAL_SCHEMA, { files });
  bad(FILES_PROPOSAL_SCHEMA, { files: [{ path: 'a' }] });
  ok(SKILL_CHAT_SCHEMA, { reply: 'hi' });
  ok(SKILL_CHAT_SCHEMA, { reply: 'Here is a test.', files: [{ path: 'tests/x.md', content: 'body' }] });
  ok(INTAKE_SCHEMA, { reply: 'What goes wrong today?' });
  ok(INTAKE_SCHEMA, { reply: 'x', proposal: { skillName: 'a-skill', purpose: 'p', failureMode: 'f', testing: 't' } });
  bad(INTAKE_SCHEMA, { reply: 'x', proposal: { skillName: 'a-skill' } });
  ok(PROBE_DRAFT_SCHEMA, { files, rationale: 'r', coverageAdded: 'none' });
  ok(PROBE_DRAFT_SCHEMA, { files });
  ok(SUGGEST_DOMAINS_SCHEMA, { domains: [{ name: 'Invoice Work', description: 'd', covers: 4 }] });
  bad(SUGGEST_DOMAINS_SCHEMA, { domains: [{ name: 'Invoice Work' }] });
  ok(buildNamingSchema(['c-1']), { 'c-1': { name: 'Login Setup', description: 'did things' } });
  bad(buildNamingSchema(['c-1']), {});
  ok(buildSessionSummarySchema(['s-1'], WORK_TYPES), { 's-1': { task: 't', subject: 's', workType: 'fix' } });
  bad(buildSessionSummarySchema(['s-1'], WORK_TYPES), { 's-1': { task: 't', subject: 's', workType: 'nope' } });
  ok(buildWindowSummarySchema(['s-1#1']), { 's-1#1': { goal: 'g', covers: 'c', moves: 'm', proved: 'p' } });
  ok(buildWindowSummarySchema(['s-1#1']), { 's-1#1': { goal: 'g', covers: 'c', moves: 'm' } });
  bad(buildWindowSummarySchema(['s-1#1']), { 's-1#1': { goal: 'g', covers: 'c' } });
});

test('autofix passes the files schema and job "autofix"', async () => {
  const c = createCandidate({ skillName: `ms-cs-${randomHex(4)}`, clusterId: `c-${randomHex(3)}`, clusterKind: 'authoring' });
  const gate = { overallPass: false, structureScore: 40, rows: [{ id: 'structure.trigger.negative', label: 'x', pass: false }] };
  writeStagedSkill(c.id, c.skillName, [{ path: 'SKILL.md', content: 'original\n' }]);
  transition(c.id, 'authoring'); transition(c.id, 'gated', { gateResult: gate });
  transition(c.id, 'awaiting_review', { gateResult: gate });
  try {
    const stub = capture({ files: [{ path: 'SKILL.md', content: 'revised' }] });
    await autofixCandidate(c.id, { chatCompletion: stub.fn, runGates: async () => ({ overallPass: true, rows: [] }) });
    assertSchemaCall(stub.calls[0], 'autofix', FILES_PROPOSAL_SCHEMA);
  } finally {
    rmSync(candidatePath(c.id), { force: true });
    rmSync(stagingSkillDir(c.id, c.skillName), { recursive: true, force: true });
  }
});

test('skill chat and intake pass their schemas and job "chat"', async () => {
  const c = createCandidate({ skillName: `ms-cs-${randomHex(4)}`, clusterId: `c-${randomHex(3)}`, clusterKind: 'authoring' });
  const gate = { rows: [] };
  writeStagedSkill(c.id, c.skillName, [{ path: 'SKILL.md', content: 'body\n' }]);
  transition(c.id, 'authoring'); transition(c.id, 'gated', { gateResult: gate });
  transition(c.id, 'awaiting_review', { gateResult: gate });
  try {
    const chat = capture({ reply: 'ok' });
    await skillChatTurn(c.id, { message: 'hello' }, { chatCompletion: chat.fn });
    assertSchemaCall(chat.calls[0], 'chat', SKILL_CHAT_SCHEMA);
  } finally {
    rmSync(candidatePath(c.id), { force: true });
    rmSync(stagingSkillDir(c.id, c.skillName), { recursive: true, force: true });
  }
  const intake = capture({ reply: 'What goes wrong today?' });
  await intakeChatTurn({ message: 'a new skill' }, { chatCompletion: intake.fn, existingSkills: [] });
  assertSchemaCall(intake.calls[0], 'chat', INTAKE_SCHEMA);
});

test('test-draft passes the files schema and job "tests"', async (t) => {
  const skill = `zz-schema-scratch-${randomHex(3)}`;
  const dir = join(SKILLS_DIR, skill);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: x\ndescription: x\n---\nbody\n');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = capture({ files: [{ path: 'tests/a.md', content: 'x' }] });
  await draftTestProposal(skill, { chatCompletion: stub.fn, config: {} }).catch(() => {}); // validation may reject the stub body
  assertSchemaCall(stub.calls[0], 'tests', FILES_PROPOSAL_SCHEMA);
});

test('probe-draft passes the probe schema and job "probes"', async () => {
  const stub = capture({ files: [{ path: 'x.test.md', content: 'x' }] });
  await draftProbeProposal({ chatCompletion: stub.fn }).catch(() => {}); // validation rejects the stub body
  assertSchemaCall(stub.calls[0], 'probes', PROBE_DRAFT_SCHEMA);
});

test('atlas naming and suggest-domains pass schemas and job "atlas"', async () => {
  const stub = capture({ [`c-${randomHex(3)}`]: { name: 'X', description: 'y' } });
  const id = `c-${randomHex(4)}`;
  await nameClusters([{ id, memberTasks: [`task ${randomHex(4)}`] }], { chatCompletion: stub.fn, config: {} });
  assertSchemaCall(stub.calls[0], 'atlas', buildNamingSchema([id]));

  const sessions = [];
  for (let i = 0; i < 4; i++) {
    const s = {
      sessionId: `schema-sess-${randomHex(4)}`, source: 'claude', repoName: 'web-app',
      startedAt: '2026-08-20T10:00:00.000Z', endedAt: '2026-08-20T11:00:00.000Z', finalizedAt: '2026-08-20T11:05:00.000Z',
      prompt: `schema job ${i}`, title: `t${i}`, outcome: 'success', stepCount: 1, turnCount: 1,
      steps: [{ tool_name: 'Bash', tool_input: { command: 'git status' } }],
    };
    await saveSession(s);
    const cache = loadSessionSummaryCache();
    cache[sessionFingerprint(s)] = { task: `did schema thing ${i}`, subject: 'schemas', workType: 'implement', at: '2026-08-20T12:00:00.000Z' };
    saveSessionSummaryCache(cache);
    sessions.push(s);
  }
  const sug = capture({ domains: [{ name: 'Schemas', description: 'd', covers: 4 }] });
  await suggestDomains({ chatCompletion: sug.fn });
  assertSchemaCall(sug.calls[0], 'atlas', SUGGEST_DOMAINS_SCHEMA);
});

test('session and window summaries pass schemas and job "summaries"', async () => {
  const s = {
    sessionId: 'sch-sess-1', source: 'claude', repoName: 'web-app', prompt: 'fix it', title: 't', outcome: 'success',
    startedAt: '2026-08-20T10:00:00.000Z', endedAt: '2026-08-20T11:00:00.000Z', stepCount: 1,
    steps: [{ tool_name: 'Bash', tool_input: { command: 'pytest' } }],
  };
  const a = capture({ 'sch-sess-1': { task: 'fixed it', subject: 'the thing', workType: 'fix' } });
  await summariseSessionBatch([s], { chatCompletion: a.fn });
  assertSchemaCall(a.calls[0], 'summaries', buildSessionSummarySchema(['sch-sess-1'], WORK_TYPES));

  const motif = { motifId: 'sch-1#1', sessionId: 'sch-1', startStep: 0, endStep: 0 };
  const w = capture({ 'sch-1#1': { goal: 'g', covers: 'c', moves: 'm', proved: 'p' } });
  await summariseBatch([{ motif, session: { sessionId: 'sch-1', prompt: 'x', steps: [{ tool_name: 'Bash', tool_input: { command: 'ls' } }] }, turns: null }], { chatCompletion: w.fn });
  assertSchemaCall(w.calls[0], 'summaries', buildWindowSummarySchema(['sch-1#1']));
});
