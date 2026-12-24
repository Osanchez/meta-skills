/** local-cli.test.mjs — the adapter against a stub helper that follows the helper contract. No program runs. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chat, helperStatus, startHelperHeartbeat, messageFor, toCodexSchema, dropAddedNulls, LocalRunnerError } from '../lib/providers/local-cli.mjs';
import { RunnerBlockedError } from '../lib/providers/runner.mjs';
import { EgressBlockedError } from '../lib/egress-guard.mjs';
import { validateAgainstSchema } from '../lib/providers/validate.mjs';
import { AUTHOR_RESPONSE_SCHEMA } from '../lib/schemas/author.mjs';
import { INTAKE_SCHEMA } from '../lib/schemas/skill-chat.mjs';
import { LLM_USAGE_LOG_PATH, APP_ROOT } from '../lib/paths.mjs';
import { readNdjson } from '../lib/store.mjs';

const TOKEN = 'ab12'.repeat(16);
const KEYS = ['requestId', 'harness', 'job', 'model', 'effort', 'system', 'input', 'schema'];
const result = (over = {}) => ({
  type: 'result', text: 'hello', structured: null, model: 'claude-opus-5-5', modelSource: 'reported',
  usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
  listPriceUsd: 0.12, stopReason: 'end_turn', durationMs: 5, toolAttempts: 0, ...over,
});
const STATUS = {
  version: '1.0.0', runsToday: 3, maxRunsPerDay: 200, codexGlobalInstructions: true,
  harnesses: { claude: { installed: true, version: '2.1.358', signedIn: true, plan: 'max' }, codex: { installed: true, version: '0.179.0', signedIn: null } },
};

let server;
let seen;      // every request the stub received
let respond;   // (req, res, body) for POST /v1/run
let status;    // (res) for GET /v1/status

before(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401).end(JSON.stringify({ type: 'error', code: 'unauthorized', message: 'The helper token is missing or wrong.' })); return; }
    if (req.url === '/v1/status') { status(res); return; }
    respond(req, res, body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});
after(() => { server.closeAllConnections(); server.close(); });

beforeEach(() => {
  process.env.METASKILLS_HELPER_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.METASKILLS_HELPER_TOKEN = TOKEN;
  seen = [];
  respond = lines([result()]);
  status = (res) => res.end(JSON.stringify(STATUS));
  rmSync(LLM_USAGE_LOG_PATH, { force: true });
});

const lines = (events) => (req, res) => res.end(events.map((e) => `${JSON.stringify(e)}\n`).join(''));
const cfg = (harness = 'claude', extra = {}) => ({ localRunner: { enabled: true, harness, models: {} }, ...extra });
const ask = (opts = {}, responseFormat = undefined, content = 'write it') => chat(
  { messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content }], responseFormat }, { config: cfg(), ...opts },
);
const failsWith = (p, code, pattern = /./) => assert.rejects(p, (e) => {
  assert.ok(e instanceof LocalRunnerError, String(e));
  assert.equal(e.code, code);
  assert.match(e.message, pattern);
  assert.equal(e.message.includes(TOKEN), false);
  return true;
});
const rows = () => readNdjson(LLM_USAGE_LOG_PATH) ?? [];

test('a call sends exactly the contract keys and returns the API adapters\' shape', async () => {
  const r = await ask({ job: 'chat', candidateId: 'c1' });
  assert.deepEqual(r, {
    choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 }, model: 'claude-opus-5-5', _provider: 'claude-cli',
  });
  const [q] = seen;
  assert.equal(`${q.method} ${q.url}`, 'POST /v1/run');
  assert.deepEqual(Object.keys(q.body).sort(), [...KEYS].sort());
  assert.match(q.body.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const { requestId, ...rest } = q.body;
  assert.deepEqual(rest, { harness: 'claude', job: 'chat', model: 'claude-opus-5-5', effort: 'medium', system: 'be brief', input: 'write it', schema: null });
  assert.equal(q.headers['content-type'], 'application/json');
  assert.equal(q.headers.origin, undefined);
});

test('the log row is a plan row: tokens and list price, no dollar cost field', async () => {
  await ask({ candidateId: 'c1', effort: 'high' });
  const [row] = rows();
  assert.equal(row.provider, 'claude-cli'); assert.equal(row.costBasis, 'plan'); assert.equal(row.listPriceUsd, 0.12);
  assert.equal(row.effort, 'high'); assert.equal(row.candidateId, 'c1'); assert.equal(row.modelSource, 'reported');
  assert.deepEqual(row.usage, { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20, input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 });
  assert.equal('costUsdReported' in row, false);
  assert.equal('costUsdComputed' in row, false);
  assert.equal(JSON.stringify(row).includes('write it'), false);
});

test('Codex: requested model recorded, cached input not counted twice, no price', async () => {
  respond = lines([result({ model: 'gpt-6.2-sol', modelSource: 'requested', listPriceUsd: null, stopReason: null, usage: { input: 60, output: 7, cacheRead: 40, cacheWrite: 0 } })]);
  const r = await ask({ config: cfg('codex') });
  assert.equal(r._provider, 'codex-cli');
  assert.equal(r.usage.prompt_tokens, 100);
  const [row] = rows();
  assert.equal(row.model, 'gpt-6.2-sol'); assert.equal(row.modelSource, 'requested'); assert.equal(row.listPriceUsd, null);
  assert.equal(row.usage.cache_read_input_tokens, 40);
});

test('the served model is recorded when it differs from the requested one', async () => {
  respond = lines([result({ model: 'claude-sonnet-5-5' })]);
  assert.equal((await ask()).model, 'claude-sonnet-5-5');
  assert.equal(rows()[0].resolvedModel, 'claude-sonnet-5-5');
});

test('the monthly dollar cap does not stop a plan call', async () => {
  const { appendLine } = await import('../lib/store.mjs');
  appendLine(LLM_USAGE_LOG_PATH, { ts: new Date().toISOString(), provider: 'anthropic', model: 'claude-opus-5-5', costUsdComputed: 99, costBasis: 'computed' });
  await ask({ config: cfg('claude', { budgets: { totalMonthlyUsd: 1 } }) });
  assert.equal(seen.length, 1);
});

test('a blocked prompt never leaves: in the user text, the system text or the schema', async () => {
  const secret = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
  const send = (messages, responseFormat) => chat({ messages, responseFormat }, { config: cfg() });
  const user = { role: 'user', content: 'hi' };
  await assert.rejects(send([{ role: 'user', content: `use ${secret}` }]), EgressBlockedError);
  await assert.rejects(send([{ role: 'system', content: `use ${secret}` }, user]), EgressBlockedError);
  await assert.rejects(send([user], { type: 'json_schema', schema: { type: 'object', properties: { a: { type: 'string', description: secret } } } }), EgressBlockedError);
  assert.equal(seen.length, 0);
  assert.equal(rows().length, 0);
});

test('jobs, models and settings that do not belong here are refused before anything is sent', async () => {
  await assert.rejects(ask({ job: 'agent' }), RunnerBlockedError);
  await failsWith(ask({ config: {} }), 'bad-request', /runs on the API provider/);
  await failsWith(ask({ model: '--dangerous' }), 'bad-request');
  await failsWith(ask({ model: 'gpt-6.2-sol' }), 'bad-request', /Claude Code cannot run/);
  await failsWith(ask({}, undefined, '  '), 'bad-request');
  await failsWith(ask({}, undefined, 'x '.repeat(4.5 * 1024 * 1024)), 'bad-request', /8 MB/);
  await failsWith(ask({}, { type: 'json_schema', schema: { type: 'object', description: 'x '.repeat(33000) } }), 'bad-request', /64 KB/);
  process.env.METASKILLS_HELPER_URL = 'http://helper.example.test:8097';
  await failsWith(ask(), 'bad-request', /on this Mac/);
  assert.equal(seen.length, 0);
});

test('conversation input is joined with assistant turns labelled', async () => {
  await chat({ messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }] }, { config: cfg() });
  assert.equal(seen[0].body.input, 'one\n\nAssistant:\ntwo\n\nthree');
});

test('progress is passed on, pings are not, and a line or character split across chunks is whole', async () => {
  const got = [];
  respond = async (req, res) => {
    const bytes = Buffer.from([{ type: 'ping' }, { type: 'progress', kind: 'status', text: 'started' }, { type: 'progress', kind: 'text', text: 'h\u00e9llo' }, { type: 'progress', kind: 'tool', text: 'no' }, result()].map((e) => JSON.stringify(e)).join('\n'));
    const cut = bytes.indexOf(0xc3) + 1;
    res.write(bytes.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 20));
    res.end(bytes.subarray(cut));
  };
  const r = await ask({ onProgress: (p) => { got.push(p); throw new Error('a broken listener'); } });
  assert.deepEqual(got, [{ kind: 'status', text: 'started' }, { kind: 'text', text: 'h\u00e9llo' }]);
  assert.equal(r.choices[0].message.content, 'hello');
});

test('Claude gets the schema unchanged and its structured reply becomes the content', async () => {
  const value = { files: [{ path: 'a.md', content: 'x' }] };
  respond = lines([result({ text: 'done', structured: value })]);
  const r = await ask({}, { type: 'json_schema', schema: AUTHOR_RESPONSE_SCHEMA });
  assert.deepEqual(seen[0].body.schema, AUTHOR_RESPONSE_SCHEMA);
  assert.deepEqual(JSON.parse(r.choices[0].message.content), value);
});

test('the Codex author schema round-trips: all required on the way out, added nulls gone on the way back', async () => {
  respond = lines([result({ structured: { files: [{ path: 'a.md', content: 'x' }], rationale: null, name: 'my-skill' } })]);
  const before = structuredClone(AUTHOR_RESPONSE_SCHEMA);
  const r = await ask({ config: cfg('codex') }, { type: 'json_schema', schema: AUTHOR_RESPONSE_SCHEMA });
  const sent = seen[0].body.schema;
  assert.deepEqual(sent.required, ['files', 'rationale', 'name']);
  assert.deepEqual(sent.properties.rationale, { type: ['string', 'null'] });
  assert.deepEqual(sent.properties.files, AUTHOR_RESPONSE_SCHEMA.properties.files);
  const value = JSON.parse(r.choices[0].message.content);
  assert.deepEqual(value, { files: [{ path: 'a.md', content: 'x' }], name: 'my-skill' });
  assert.equal(validateAgainstSchema(value, AUTHOR_RESPONSE_SCHEMA), null);
  assert.deepEqual(AUTHOR_RESPONSE_SCHEMA, before, 'the original is not changed');
});

test('Codex schemas: nested optional objects and enums; a null that was always allowed is kept', () => {
  const sent = toCodexSchema(INTAKE_SCHEMA);
  const [proposal, nul] = sent.properties.proposal.anyOf;
  assert.deepEqual(nul, { type: 'null' });
  assert.deepEqual(proposal.required, ['skillName', 'purpose', 'failureMode', 'testing']);
  assert.deepEqual(dropAddedNulls({ reply: 'r', proposal: { skillName: 's', purpose: 'p', failureMode: null, testing: null } }, INTAKE_SCHEMA), { reply: 'r', proposal: { skillName: 's', purpose: 'p' } });
  const s = { type: 'object', properties: { e: { type: 'string', enum: ['a'] }, n: { type: ['string', 'null'] }, r: { type: 'string' } }, required: ['r'] };
  assert.deepEqual(toCodexSchema(s).properties.e, { type: ['string', 'null'], enum: ['a', null] });
  assert.deepEqual(dropAddedNulls([{ e: null, n: null, r: null }], { type: 'array', items: s }), [{ n: null, r: null }], 'a null in a required property stays, so validation sees it');
  for (const bad of [{ anyOf: [] }, { type: 'object', properties: { a: { $ref: '#/x' } } }, { type: 'object', properties: {}, additionalProperties: { type: 'string' } }]) {
    assert.throws(() => toCodexSchema(bad), LocalRunnerError);
  }
});

test('a reply that breaks the original schema fails, but its plan use is still logged', async () => {
  const format = { type: 'json_schema', schema: AUTHOR_RESPONSE_SCHEMA };
  for (const structured of [{ files: null, rationale: null, name: null }, { files: [], extra: 1 }, null]) {
    respond = lines([result({ structured })]);
    await failsWith(ask({ config: cfg('codex') }, format), 'no-structured-output');
  }
  assert.equal(rows().length, 3);
});

test('a cut-off reply is finish_reason length, not a schema error; a refusal is an error', async () => {
  respond = lines([result({ text: '{"files":[', stopReason: 'max_tokens' })]);
  const r = await ask({}, { type: 'json_schema', schema: AUTHOR_RESPONSE_SCHEMA });
  assert.equal(r.choices[0].finish_reason, 'length');
  assert.equal(rows()[0].finishReason, 'length');
  respond = lines([result({ stopReason: 'refusal' })]);
  await failsWith(ask(), 'refusal');
});

test('json_object without a schema: asked for in the system text, and the object is taken out of the prose', async () => {
  respond = lines([result({ text: 'Sure: {"a":1} ok' })]);
  const r = await ask({}, { type: 'json_object' });
  assert.equal(r.choices[0].message.content, '{"a":1}');
  assert.match(seen[0].body.system, /^be brief\n\nRespond with a single JSON object/);
});

test('error events map to their code and message', async () => {
  const cases = [
    ['claude', { code: 'not-installed' }, 'not-installed', /^Claude Code isn't installed on this Mac\.$/],
    ['codex', { code: 'not-installed' }, 'not-installed', /^Codex isn't installed/],
    ['claude', { code: 'signed-out', message: 'Not logged in' }, 'signed-out', /Run `claude` in Terminal and sign in/],
    ['codex', { code: 'signed-out' }, 'signed-out', /Run `codex login`/],
    ['claude', { code: 'usage-limit', resetsAt: '2027-01-02T15:00:00Z' }, 'usage-limit', /Claude plan's limit\. It resets at Jan 2, 3:00\sPM UTC\.$/],
    ['claude', { code: 'usage-limit', resetsAt: 1798902000 }, 'usage-limit', /It resets at Jan 2, 3:00\sPM UTC\.$/],
    ['codex', { code: 'usage-limit' }, 'usage-limit', /^You've reached your ChatGPT plan's limit\.$/],
    ['claude', { code: 'daily-limit', message: 'The daily limit of 200 runs is used up.' }, 'daily-limit', /200 runs/],
    ['claude', { code: 'timeout' }, 'timeout', /600/],
    ['claude', { code: 'output-limit' }, 'output-limit', /16 MB/],
    ['claude', { code: 'unexpected-setup', message: 'a plugin was loaded' }, 'unexpected-setup', /plugin/],
    ['claude', { code: 'something-new', message: 'odd' }, 'cli-error', /^odd$/],
  ];
  for (const [harness, evt, code, pattern] of cases) {
    respond = lines([{ type: 'error', ...evt }]);
    await failsWith(ask({ config: cfg(harness) }), code, pattern);
  }
  assert.match(messageFor('usage-limit', 'claude', { resetsAt: '2027-01-02T15:00:00Z', timeZone: 'America/Chicago' }), /9:00\sAM CST/);
  assert.equal(rows().length, 0, 'a failed run logs no use');
});

test('a program message is redacted before it is cut to 300 characters', async () => {
  const secret = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
  respond = lines([{ type: 'error', code: 'cli-error', message: `${'x '.repeat(145)}${secret} and more` }]);
  await assert.rejects(ask(), (e) => e.code === 'cli-error' && e.message.length <= 300 && !e.message.includes('ghp_'));
});

test('the helper token never reaches an error message, whole or split', async () => {
  for (const echoed of [TOKEN, TOKEN.toUpperCase(), TOKEN.match(/.{8}/g).join(' '), TOKEN.match(/.{2}/g).join('\n')]) {
    respond = lines([{ type: 'error', code: 'cli-error', message: `failed with ${echoed} here` }]);
    await assert.rejects(ask(), (e) => { assert.equal(e.message, 'failed with [REDACTED] here'); return true; });
  }
});

test('resetsAt is kept only as a number or a date, and rebuilt from the date', async () => {
  const details = async (resetsAt) => {
    respond = lines([{ type: 'error', code: 'usage-limit', resetsAt }]);
    let got;
    await assert.rejects(ask(), (e) => { got = e; return true; });
    return got.details.resetsAt;
  };
  assert.equal(await details(1798902000), 1798902000);
  assert.equal(await details('2027-01-02T15:00:00Z'), '2027-01-02T15:00:00.000Z');
  for (const v of [{ echoed: TOKEN }, TOKEN, [1], 'soon', true, 1e300]) assert.equal(await details(v), undefined, JSON.stringify(v));
});

test('a model name that is not one of the program\'s is not recorded: the requested one is', async () => {
  for (const model of [TOKEN, 'gpt-6.2-sol', 'claude-x y', { a: 1 }, null]) {
    respond = lines([result({ model })]);
    assert.equal((await ask()).model, 'claude-opus-5-5');
    assert.deepEqual([rows().at(-1).resolvedModel, rows().at(-1).modelSource], ['claude-opus-5-5', 'requested']);
  }
});

test('no text, or an unknown way of ending, is a cli-error and never an empty success', async () => {
  for (const over of [{ text: '' }, { text: ' \n' }, { text: undefined }, { text: { a: 1 } }, { text: '', stopReason: 'max_tokens' }]) {
    respond = lines([result(over)]);
    await failsWith(ask(), 'cli-error', /without any reply text/);
  }
  for (const stopReason of ['weird', 'error', 'constructor', 7, {}, 'tool_use']) {
    respond = lines([result({ stopReason })]);
    await failsWith(ask(), 'cli-error', /in a way the hub does not know/);
  }
  assert.equal(rows().at(-1).finishReason, 'error', 'the plan use is still logged');
  respond = lines([result({ text: '', structured: { files: [] }, stopReason: 'tool_use' })]);
  assert.equal((await ask({}, { type: 'json_schema', schema: AUTHOR_RESPONSE_SCHEMA })).choices[0].finish_reason, 'stop', 'a structured reply needs no text');
});

test('blank lines and half lines do not count as a sign of life; pings do', async () => {
  const drip = (text) => (req, res) => { const i = setInterval(() => res.write(text), 15); res.on('close', () => clearInterval(i)); };
  for (const text of ['\n', ' \n', 'x']) {
    respond = drip(text);
    await failsWith(ask({ idleMs: 100 }), 'cli-error', /stopped answering/);
  }
  respond = (req, res) => { drip('{"type":"ping"}\n')(req, res); setTimeout(() => res.end(`${JSON.stringify(result())}\n`), 400); };
  assert.equal((await ask({ idleMs: 150 })).choices[0].message.content, 'hello');
});

test('a token of the wrong form is refused before anything is sent, without showing it', async () => {
  for (const bad of ['short-secret', `${TOKEN}\nx`, TOKEN.toUpperCase(), `${TOKEN}0`]) {
    process.env.METASKILLS_HELPER_TOKEN = bad;
    await assert.rejects(ask(), (e) => e.code === 'unauthorized' && /not a usable token/.test(e.message) && !e.message.includes(bad) && !e.message.includes(TOKEN));
    assert.equal((await helperStatus()).code, 'unauthorized');
  }
  assert.equal(seen.length, 0);
});

test('refused requests keep the code the helper gave; an answer from anything else is cli-error', async () => {
  const http = (code, body) => (req, res) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  respond = http(429, { type: 'error', code: 'busy', message: '2 running, 8 waiting' });
  await failsWith(ask(), 'busy', /8 waiting/);
  respond = http(429, { type: 'error', code: 'daily-limit', message: 'Today\'s limit of 200 runs is used up.' });
  await failsWith(ask(), 'daily-limit', /200 runs/);
  respond = http(503, { type: 'error', code: 'not-installed', message: 'x' });
  await failsWith(ask(), 'not-installed', /^Claude Code isn't installed/);
  respond = http(400, { type: 'error', code: 'bad-request', message: 'effort is not valid.' });
  await failsWith(ask(), 'bad-request', /effort is not valid/);
  respond = http(403, { type: 'error', code: 'forbidden', message: 'Refused.' });
  await failsWith(ask(), 'forbidden', /METASKILLS_HELPER_URL/);
  respond = http(500, 'nope');
  await failsWith(ask(), 'cli-error', /HTTP 500/);
  respond = (req, res) => { res.writeHead(302, { location: 'http://example.test/' }); res.end(); };
  await failsWith(ask(), 'cli-error', /HTTP 302/);
  process.env.METASKILLS_HELPER_TOKEN = 'cd34'.repeat(16);
  await failsWith(ask(), 'unauthorized', /refused the hub's token/);
});

test('helper down: refused connection, or no token because it was never installed', async () => {
  const free = createServer();
  await new Promise((r) => free.listen(0, '127.0.0.1', r));
  const { port } = free.address();
  await new Promise((r) => free.close(r));
  process.env.METASKILLS_HELPER_URL = `http://127.0.0.1:${port}`;
  await failsWith(ask(), 'helper-down', /`\.\/metaskills\.sh up` in the docker folder, or `bash helper\/install\.sh`/);
  delete process.env.METASKILLS_HELPER_TOKEN;
  await failsWith(ask(), 'helper-down');
});

test('a stream that ends, breaks, goes silent or is not JSON is a cli-error', async () => {
  respond = lines([{ type: 'progress', kind: 'text', text: 'half' }]);
  await failsWith(ask(), 'cli-error', /helper stopped/);
  respond = (req, res) => { res.write('{"type":"ping"}\n'); setTimeout(() => res.destroy(), 20); };
  await failsWith(ask(), 'cli-error', /helper stopped/);
  respond = (req, res) => { res.write('{"type":"ping"}\n'); };
  await failsWith(ask({ idleMs: 50 }), 'cli-error', /stopped answering/);
  respond = (req, res) => res.end('<html>\n');
  await failsWith(ask(), 'cli-error', /cannot read/);
});

test('aborting closes the connection, which is what makes the helper stop the program', async () => {
  const ctl = new AbortController();
  let closed;
  const gone = new Promise((r) => { closed = r; });
  respond = (req, res) => { res.on('close', closed); res.write('{"type":"ping"}\n'); setTimeout(() => ctl.abort(), 20); };
  await failsWith(ask({ signal: ctl.signal }), 'cancelled');
  await gone;
  await failsWith(ask({ signal: ctl.signal }), 'cancelled');
  assert.equal(seen.length, 1, 'an already aborted call sends nothing');
});

test('helperStatus passes on only the contract fields', async () => {
  status = (res) => res.end(JSON.stringify({ ...STATUS, email: 'a@example.test', harnesses: { ...STATUS.harnesses, claude: { ...STATUS.harnesses.claude, organization: 'Org' } } }));
  assert.deepEqual(await helperStatus(), { ok: true, ...STATUS });
  assert.equal(seen[0].url, '/v1/status');
});

test('helperStatus: no answer in time is helper-down; an unreadable one is cli-error; it never throws', async () => {
  status = () => {};
  const slow = await helperStatus({ timeoutMs: 50 });
  assert.equal(slow.ok, false); assert.equal(slow.code, 'helper-down');
  status = (res) => res.end('nope');
  assert.equal((await helperStatus()).code, 'cli-error');
  delete process.env.METASKILLS_HELPER_TOKEN;
  assert.equal((await helperStatus()).code, 'helper-down');
});

test('the heartbeat calls status while enabled, reads the setting each time, and stops', async () => {
  let enabled = false;
  const stop = startHelperHeartbeat({ intervalMs: 15, isEnabled: () => enabled });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(60);
  assert.equal(seen.length, 0, 'off: no calls');
  enabled = true;
  await wait(100);
  assert.ok(seen.length >= 2 && seen.every((s) => s.url === '/v1/status'));
  stop();
  await wait(30);
  const n = seen.length;
  await wait(60);
  assert.equal(seen.length, n);
});

test('the heartbeat alone does not keep the process alive, and a failing check does not crash it', () => {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { startHelperHeartbeat } from './lib/providers/local-cli.mjs';
    startHelperHeartbeat({ isEnabled: () => true, check: async () => { throw new Error('down'); } });
    console.log('ok');
  `], { cwd: APP_ROOT, encoding: 'utf8', timeout: 10_000 });
  assert.equal(out.trim(), 'ok');
});

/** Stands in for both programs, printing the events the real ones print. The prompt picks the outcome. */
const PROGRAM = `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), claude = process.argv[1].endsWith('claude');
const out = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o));
if (args[0] === '--version') { out('9.9.9'); process.exit(0); }
if (args[0] === 'auth' || args[0] === 'login') { out({ loggedIn: true, subscriptionType: 'max', email: 'owner@example.test' }); process.exit(0); }
const input = fs.readFileSync(0, 'utf8');
if (claude) {
  out({ type: 'system', subtype: 'init', tools: args.includes('--json-schema') ? ['StructuredOutput'] : [], mcp_servers: [], plugins: [] });
  const limited = input.includes('limit please');
  if (limited) out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1798902000 } });
  else out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } });
  out({ type: 'result', subtype: 'success', is_error: limited, result: 'Hello', stop_reason: 'end_turn', total_cost_usd: 0.5,
    usage: { input_tokens: 2, output_tokens: 8, cache_creation_input_tokens: 30, cache_read_input_tokens: 5 },
    modelUsage: { 'claude-haiku-5-5': { outputTokens: 8 } }, structured_output: { files: [] } });
  process.exitCode = limited ? 1 : 0;
} else {
  const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
  fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(Object.fromEntries(schema.required.map((k) => [k, k === 'files' ? [] : null]))));
  out({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } });
}
`;

test('against the real helper file, with stub programs', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ms-local-cli-')));
  const bin = (name) => join(dir, 'bin', name);
  mkdirSync(join(dir, 'bin'));
  for (const name of ['claude', 'codex']) writeFileSync(bin(name), PROGRAM, { mode: 0o755 });
  const free = createServer();
  await new Promise((r) => free.listen(0, '127.0.0.1', r));
  const { port } = free.address();
  await new Promise((r) => free.close(r));
  const token = 'ab'.repeat(32);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ token, port, programs: { claude: bin('claude'), codex: bin('codex') }, limits: { maxRunsPerDay: 3 } }), { mode: 0o600 });
  // A copy, as install.sh makes: the helper keeps its config and log beside its own file.
  copyFileSync(join(APP_ROOT, 'helper', 'metaskills-helper.mjs'), join(dir, 'metaskills-helper.mjs'));
  const helper = spawn(process.execPath, [join(dir, 'metaskills-helper.mjs'), 'serve'], { stdio: 'ignore' });
  const exited = new Promise((r) => { helper.on('exit', r); });
  t.after(async () => { helper.kill('SIGTERM'); await exited; rmSync(dir, { recursive: true, force: true }); });
  process.env.METASKILLS_HELPER_URL = `http://127.0.0.1:${port}`;
  process.env.METASKILLS_HELPER_TOKEN = token;

  let s;
  for (let i = 0; i < 100 && !s?.ok; i++) { s = await helperStatus(); if (!s.ok) await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(s.ok, true, s.message);
  assert.equal(s.maxRunsPerDay, 3);
  assert.equal(typeof s.codexGlobalInstructions, 'boolean');
  assert.deepEqual([s.harnesses.claude.signedIn, s.harnesses.claude.plan, s.harnesses.codex.signedIn], [true, 'max', true]);
  assert.equal(JSON.stringify(s).includes('owner@'), false);

  const format = { type: 'json_schema', schema: AUTHOR_RESPONSE_SCHEMA };
  const progress = [];
  const viaClaude = await ask({ onProgress: (p) => progress.push(p) }, format);
  assert.deepEqual(JSON.parse(viaClaude.choices[0].message.content), { files: [] });
  assert.ok(progress.some((p) => p.kind === 'text' && p.text === 'Hel'));
  const viaCodex = await ask({ config: cfg('codex') }, format);
  assert.deepEqual(JSON.parse(viaCodex.choices[0].message.content), { files: [] }, 'nulls added for Codex are gone');
  assert.deepEqual(rows().map((r) => [r.provider, r.model, r.modelSource, r.usage.prompt_tokens, r.usage.input_tokens, r.listPriceUsd]), [
    ['claude-cli', 'claude-haiku-5-5', 'reported', 37, 2, 0.5], ['codex-cli', 'gpt-6.2-sol', 'requested', 100, 60, null],
  ]);

  await failsWith(ask({}, undefined, 'limit please'), 'usage-limit', /resets at Jan 2, 3:00\sPM UTC/);
  await failsWith(ask(), 'daily-limit', /3 runs/);
  rmSync(bin('codex'));
  await failsWith(ask({ config: cfg('codex') }), 'not-installed');
  process.env.METASKILLS_HELPER_TOKEN = 'cd'.repeat(32);
  await failsWith(ask(), 'unauthorized');
});
