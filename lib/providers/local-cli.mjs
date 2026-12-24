/**
 * providers/local-cli.mjs — model jobs on the Claude Code or Codex program on the owner's Mac, through
 * the small helper there (helper/metaskills-helper.mjs). Same contract as the API adapters:
 * `({ messages, responseFormat }, opts) -> OpenAI-shaped response`.
 *
 * The hub sends text and a few checked values, never a path, a flag or a command. The egress guard runs
 * here, before a connection is opened, exactly as it does for an API.
 *
 * A call uses the owner's plan, not dollars: its log row says `costBasis: 'plan'`, never carries a
 * dollar cost field, and the monthly dollar cap is not checked. The helper's daily limit is the brake.
 *
 * TOKEN: read only from METASKILLS_HELPER_TOKEN, sent only to a helper on this machine, and never
 * logged, returned or put in an error message.
 */

import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { assertEgressSafe } from '../egress-guard.mjs';
import { getConfig } from '../config.mjs';
import { buildPrompt, extractJsonObject } from '../llm-json.mjs';
import { redactText } from '../redact.mjs';
import { appendLine } from '../store.mjs';
import { LLM_USAGE_LOG_PATH } from '../paths.mjs';
import { EFFORT_LEVELS, LOCAL_RUNNERS, localRunnerFor } from './registry.mjs';
import { resolveRunner, RunnerBlockedError } from './runner.mjs';
import { validateAgainstSchema } from './validate.mjs';

export const STATUS_TIMEOUT_MS = 3000;
const CONNECT_TIMEOUT_MS = 3000;
/** The helper pings every 10 s, so this much silence means it is gone. */
const IDLE_TIMEOUT_MS = 60_000;
/** Backstop: a full queue (8 waiting, 2 at once) of 600 s runs, then our own. */
const TOTAL_TIMEOUT_MS = 55 * 60_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_SCHEMA_BYTES = 64 * 1024;
/** The helper caps the program's output at 16 MB; it can arrive as progress, text and structured. */
const MAX_REPLY_BYTES = 64 * 1024 * 1024;
/** The only names the helper answers to (it checks the Host header). */
const HELPER_HOSTS = ['127.0.0.1', 'host.docker.internal'];

/** Codes the helper may send. Anything else is reported as `cli-error`. */
const HELPER_CODES = new Set(['not-installed', 'signed-out', 'usage-limit', 'daily-limit', 'busy', 'timeout',
  'output-limit', 'cancelled', 'cli-error', 'unexpected-setup', 'no-structured-output', 'bad-request', 'unauthorized', 'forbidden']);

/** Typed error. `code`: helper-down, refusal, or one of HELPER_CODES. */
export class LocalRunnerError extends Error {
  constructor(message, { code, details } = {}) {
    super(message);
    this.name = 'LocalRunnerError';
    this.code = code ?? null;
    this.details = details ?? null;
  }
}

const TOKEN_RE = /^[0-9a-f]{64}$/;
const helperToken = () => process.env.METASKILLS_HELPER_TOKEN?.trim() ?? '';

/** Without the helper token, which the redaction rules cannot know: bare hex looks like any digest.
 *  Also found when spaces or punctuation split it. */
function withoutToken(text) {
  const token = helperToken();
  return TOKEN_RE.test(token) ? text.replace(new RegExp([...token].join('[^0-9a-z]*'), 'gi'), '[REDACTED]') : text;
}

/** Text from the helper or the program: redacted BEFORE it is cut, so a cut cannot hide a secret. */
function cleanMessage(v) {
  if (typeof v !== 'string') return '';
  return redactText(withoutToken(v)).text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
}

/** Milliseconds for a reset time given in seconds, milliseconds or as a date; null for anything else. */
function resetMs(v) {
  const n = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : (typeof v === 'string' ? Date.parse(v) : NaN);
  return Number.isNaN(new Date(n).getTime()) ? null : n;
}

function resetTime(resetsAt, timeZone) {
  const n = resetMs(resetsAt);
  if (n === null) return null;
  const opts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  try { return new Date(n).toLocaleString('en-US', { ...opts, timeZone: timeZone || 'UTC' }); }
  catch { return new Date(n).toLocaleString('en-US', { ...opts, timeZone: 'UTC' }); }
}

/** What the user reads for an error code. `message` is the helper's own text, `timeZone` an IANA zone. */
export function messageFor(code, harness = 'claude', { message, resetsAt, timeZone } = {}) {
  const program = localRunnerFor(harness)?.program ?? 'The program';
  const said = cleanMessage(message);
  switch (code) {
    case 'helper-down':
      return 'The helper on this Mac isn\'t running. Run `./metaskills.sh up` in the docker folder, or `bash helper/install.sh` if it was never installed.';
    case 'not-installed': return `${program} isn't installed on this Mac.`;
    case 'signed-out': return `${program} is signed out. Run \`${harness === 'codex' ? 'codex login' : 'claude'}\` in Terminal and sign in.`;
    case 'usage-limit': {
      const at = resetTime(resetsAt, timeZone);
      return `You've reached your ${harness === 'codex' ? 'ChatGPT' : 'Claude'} plan's limit.${at ? ` It resets at ${at}.` : ''}`;
    }
    case 'daily-limit': return said || 'The helper\'s daily limit of program runs is used up. It starts again tomorrow.';
    case 'busy': return said || 'The helper is busy: 2 runs at once and 8 waiting is its limit. Try again in a few minutes.';
    case 'timeout': return said || `${program} did not finish within the helper's 600 second limit.`;
    case 'output-limit': return said || `${program}'s reply was larger than the helper's 16 MB limit.`;
    case 'cancelled': return said || `The ${program} run was cancelled.`;
    case 'unauthorized':
      return 'The helper on this Mac refused the hub\'s token. Run `./metaskills.sh up` in the docker folder so the hub gets the current one.';
    case 'forbidden': return 'The helper on this Mac refused the address the hub used. Check METASKILLS_HELPER_URL.';
    default: return said || `${program} failed without saying why.`;
  }
}

/** Where the helper is, and the token for it. Throws helper-down with no token: it was never installed. */
function helperTarget(harness) {
  const env = process.env;
  const inContainer = !/^(0|false)?$/i.test(String(env.METASKILLS_IN_CONTAINER ?? '').trim());
  const raw = env.METASKILLS_HELPER_URL?.trim() || `http://${inContainer ? 'host.docker.internal' : '127.0.0.1'}:8097`;
  let url = null;
  try { url = new URL(raw); } catch { /* refused below */ }
  if (!url || url.protocol !== 'http:' || !HELPER_HOSTS.includes(url.hostname)) {
    throw new LocalRunnerError(`METASKILLS_HELPER_URL must be an http address on this Mac (${HELPER_HOSTS.join(', ')}).`, { code: 'bad-request' });
  }
  const token = helperToken();
  if (!token) throw new LocalRunnerError(messageFor('helper-down', harness), { code: 'helper-down' });
  if (!TOKEN_RE.test(token)) {
    throw new LocalRunnerError('METASKILLS_HELPER_TOKEN is not a usable token: it must be the 64 characters `helper/install.sh` wrote. Run `./metaskills.sh up` in the docker folder so the hub gets it again.', { code: 'unauthorized' });
  }
  return { hostname: url.hostname, port: url.port || 80, token };
}

/**
 * One request to the helper. `onText(chunk, alive)` receives the body of a 200 as it arrives and returns
 * true once it has what it needs; it calls `alive()` for real news, which restarts the idle timer. Resolves on that or at the end of the body; every failure is a LocalRunnerError.
 * Closing the connection is what makes the helper stop the program, so every exit path destroys it.
 */
function callHelper({ method, path, body, harness, signal, timeZone, onText, connectMs = CONNECT_TIMEOUT_MS, idleMs, totalMs }) {
  return new Promise((resolve, reject) => {
    const { hostname, port, token } = helperTarget(harness);
    const fail = (code, message) => finish(new LocalRunnerError(messageFor(code, harness, { message }), { code }));
    if (signal?.aborted) {
      reject(new LocalRunnerError(messageFor('cancelled', harness), { code: 'cancelled' }));
      return;
    }
    let connected = false;
    let done = false;
    let idle = null;
    // agent:false = a fresh connection that ignores any proxy settings: this never leaves the machine.
    const req = httpRequest({
      method, hostname, port, path, agent: false,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
      },
    });
    const onAbort = () => fail('cancelled');
    const connectTimer = setTimeout(() => fail('helper-down'), connectMs);
    const totalTimer = totalMs ? setTimeout(() => fail(connected && path !== '/v1/status' ? 'timeout' : 'helper-down'), totalMs) : null;
    const touch = () => {
      if (!idleMs || done) return;
      clearTimeout(idle);
      idle = setTimeout(() => fail('cli-error', 'The helper stopped answering before the reply was finished.'), idleMs);
    };
    function finish(err) {
      if (done) return;
      done = true;
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      clearTimeout(idle);
      signal?.removeEventListener('abort', onAbort);
      req.destroy();
      if (err) reject(err); else resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('socket', (s) => s.once('connect', () => { connected = true; clearTimeout(connectTimer); touch(); }));
    req.on('error', () => (connected
      ? fail('cli-error', 'The helper stopped before the reply was finished.')
      : fail('helper-down')));
    req.on('response', (res) => {
      const ok = res.statusCode === 200;
      let size = 0;
      let errText = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (done) return;
        size += Buffer.byteLength(chunk);
        if (size > (ok ? MAX_REPLY_BYTES : MAX_SCHEMA_BYTES)) { fail('output-limit'); return; }
        if (!ok) { errText += chunk; return; }
        try { if (onText(chunk, touch)) finish(); } catch (err) { finish(err); }
      });
      const onEnd = () => { if (ok) finish(); else finish(httpError(res.statusCode, errText, harness, timeZone)); };
      res.on('end', onEnd);
      res.on('error', () => fail('cli-error', 'The helper stopped before the reply was finished.'));
    });
    req.end(body);
  });
}

/** An `error` object from the helper, as a line of a run or as the body of a refused request. */
function helperError(e, { harness, timeZone, status }) {
  const code = HELPER_CODES.has(e?.code) ? e.code : 'cli-error';
  const message = e?.message ?? (status ? `The helper answered with HTTP ${status}.` : undefined);
  // Rebuilt from the parsed time, so no other text can travel in this field.
  const resetsAt = resetMs(e?.resetsAt);
  const details = { ...(status ? { status } : {}), ...(resetsAt !== null ? { resetsAt: typeof e.resetsAt === 'number' ? e.resetsAt : new Date(resetsAt).toISOString() } : {}) };
  return new LocalRunnerError(messageFor(code, harness, { message, resetsAt: e?.resetsAt, timeZone }), { code, details });
}

/** A request refused before a run: the body is one `error` object. */
function httpError(status, text, harness, timeZone) {
  let e = null;
  try { e = JSON.parse(text); } catch { /* not from the helper: only the status is known */ }
  return helperError(e, { harness, timeZone, status });
}

// ---------------------------------------------------------------------------------------------
// Status and heartbeat
// ---------------------------------------------------------------------------------------------

const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const short = (v) => (typeof v === 'string' && v ? v.slice(0, 64) : null);

/**
 * The helper's status, or why there is none. Never throws. Only the listed fields are passed on, so
 * nothing else the helper might one day say (an email, an organization) reaches the page.
 * `signedIn` is null when the program gave no clear answer.
 * `codexGlobalInstructions`: whether Codex adds the owner's own AGENTS.md to every run; null = not said.
 * {ok: true, version, runsToday, maxRunsPerDay, codexGlobalInstructions, harnesses: {claude, codex}} | {ok: false, code, message}
 */
export async function helperStatus({ signal, timeoutMs = STATUS_TIMEOUT_MS } = {}) {
  let text = '';
  try {
    await callHelper({ method: 'GET', path: '/v1/status', signal, connectMs: timeoutMs, totalMs: timeoutMs, onText: (t) => { text += t; } });
    const s = JSON.parse(text);
    const flag = (v) => (typeof v === 'boolean' ? v : null);
    const one = (h) => ({ installed: h?.installed === true, version: short(h?.version), signedIn: flag(h?.signedIn) });
    return {
      ok: true, version: short(s?.version), runsToday: count(s?.runsToday), maxRunsPerDay: count(s?.maxRunsPerDay),
      codexGlobalInstructions: flag(s?.codexGlobalInstructions),
      harnesses: {
        claude: { ...one(s?.harnesses?.claude), plan: short(s?.harnesses?.claude?.plan) },
        codex: one(s?.harnesses?.codex),
      },
    };
  } catch (err) {
    if (err instanceof LocalRunnerError) return { ok: false, code: err.code, message: err.message };
    return { ok: false, code: 'cli-error', message: 'The helper on this Mac sent a status the hub cannot read.' };
  }
}

/**
 * Keep the on-demand helper alive while the hub runs: it exits by itself after 10 minutes without a
 * request. The setting is read on every tick, so the checkbox works without a restart. Returns stop().
 */
export function startHelperHeartbeat({ intervalMs = 60_000, isEnabled = () => getConfig().localRunner?.enabled === true, check = helperStatus } = {}) {
  const stopper = new AbortController();
  const tick = async () => {
    try { if (isEnabled()) await check({ signal: stopper.signal }); } catch { /* the next job reports what is wrong */ }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return () => { clearInterval(timer); stopper.abort(); };
}

// ---------------------------------------------------------------------------------------------
// Codex schemas: every property must be required, so an optional one becomes "required, may be null"
// ---------------------------------------------------------------------------------------------

const allowsNull = (s) => s?.type === 'null' || (Array.isArray(s?.type) && s.type.includes('null'));

/** `schema` for Codex. Refuses what dropAddedNulls could not undo, rather than returning stray nulls. */
export function toCodexSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  for (const k of ['$ref', 'anyOf', 'oneOf', 'allOf']) {
    if (k in schema) throw new LocalRunnerError(`Codex cannot be given this reply schema: "${k}" is not supported here.`, { code: 'bad-request' });
  }
  const out = { ...schema };
  if (schema.items) out.items = toCodexSchema(schema.items);
  if (schema.properties) {
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      throw new LocalRunnerError('Codex cannot be given this reply schema: open-ended properties are not supported.', { code: 'bad-request' });
    }
    const required = new Set(schema.required ?? []);
    out.properties = Object.fromEntries(Object.entries(schema.properties)
      .map(([k, s]) => [k, required.has(k) || allowsNull(s) ? toCodexSchema(s) : nullable(toCodexSchema(s))]));
    out.required = Object.keys(schema.properties);
    out.additionalProperties = false;
  }
  return out;
}

function nullable(s) {
  const scalar = typeof s.type === 'string' && s.type !== 'object' && s.type !== 'array' && s.const === undefined;
  if (!scalar) return { anyOf: [s, { type: 'null' }] };
  return { ...s, type: [s.type, 'null'], ...(Array.isArray(s.enum) ? { enum: [...s.enum, null] } : {}) };
}

/** Undo toCodexSchema in a reply: a null in an optional property that never allowed null means "absent". */
export function dropAddedNulls(value, schema) {
  if (Array.isArray(value)) return schema?.items ? value.map((v) => dropAddedNulls(v, schema.items)) : value;
  if (!value || typeof value !== 'object' || !schema?.properties) return value;
  const required = new Set(schema.required ?? []);
  const known = (k) => (Object.hasOwn(schema.properties, k) ? schema.properties[k] : null);
  return Object.fromEntries(Object.entries(value)
    .filter(([k, v]) => !(v === null && known(k) && !required.has(k) && !allowsNull(known(k))))
    .map(([k, v]) => [k, dropAddedNulls(v, known(k))]));
}

// ---------------------------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------------------------

/** The helper's token counts. `input` leaves out cached tokens for both programs. */
const usageOf = (u) => ({
  input: count(u?.input) ?? 0, output: count(u?.output) ?? 0, cacheRead: count(u?.cacheRead) ?? 0, cacheWrite: count(u?.cacheWrite) ?? 0,
});

/** How a finished run may say it ended. null: the program did not say (Codex never does). */
const STOP_REASONS = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', refusal: 'error' };
function finishReasonOf(stopReason, hasSchema) {
  if (stopReason === null || stopReason === undefined) return 'stop';
  // Claude Code delivers a structured reply through a tool call, so it can end on one.
  if (stopReason === 'tool_use' && hasSchema) return 'stop';
  return typeof stopReason === 'string' && Object.hasOwn(STOP_REASONS, stopReason) ? STOP_REASONS[stopReason] : null;
}

/** Send one run and return its `result` line. */
async function run(body, { harness, signal, timeZone, onProgress, idleMs = IDLE_TIMEOUT_MS }) {
  let buffer = '';
  let result = null;
  const onLine = (line, alive) => {
    if (!line.trim()) return false;
    let evt;
    try { evt = JSON.parse(line); } catch { evt = null; }
    if (!evt || typeof evt !== 'object' || Array.isArray(evt)) throw new LocalRunnerError('The helper sent a reply the hub cannot read.', { code: 'cli-error' });
    alive?.();
    if (evt.type === 'result') { result = evt; return true; }
    if (evt.type === 'error') {
      throw helperError(evt, { harness, timeZone });
    }
    if (evt.type === 'progress' && onProgress && (evt.kind === 'text' || evt.kind === 'status') && typeof evt.text === 'string') {
      // A listener that throws must not end a run that is going well.
      try { onProgress({ kind: evt.kind, text: evt.text }); } catch { /* progress is only a view */ }
    }
    return false;
  };
  await callHelper({
    method: 'POST', path: '/v1/run', body, harness, signal, timeZone, idleMs, totalMs: TOTAL_TIMEOUT_MS,
    onText: (chunk, alive) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      return lines.some((line) => onLine(line, alive));
    },
  });
  if (!result && buffer) onLine(buffer);
  if (!result) throw new LocalRunnerError('The helper stopped before the reply was finished.', { code: 'cli-error' });
  return result;
}

/**
 * One call. Returns the same OpenAI-shaped response as the API adapters. `opts`: {config, job, model,
 * effort, signal, onProgress, candidateId}. The runner comes from the config the job started with.
 */
export async function chat({ messages, responseFormat }, opts = {}) {
  const config = opts.config ?? {};
  const job = opts.job ?? 'author';
  const runner = resolveRunner(job, config);
  if (runner.kind === 'blocked') throw new RunnerBlockedError(runner.reason);
  const bad = (message) => new LocalRunnerError(message, { code: 'bad-request' });
  if (runner.kind !== 'local') throw bad(`The "${job}" job runs on the API provider "${runner.provider}", not on the program on this Mac.`);
  const { harness, provider } = runner;
  const model = opts.model || runner.model;
  const effort = EFFORT_LEVELS.includes(opts.effort) ? opts.effort : runner.effort;
  if (typeof model !== 'string' || !LOCAL_RUNNERS[provider].modelPattern.test(model)) {
    throw bad(`${LOCAL_RUNNERS[provider].program} cannot run the model "${String(model).slice(0, 80)}". Pick another for the "${job}" job in Settings.`);
  }

  const schema = responseFormat?.type === 'json_schema' ? responseFormat.schema ?? null : null;
  const wantsJsonObject = !schema && (responseFormat?.type === 'json_object' || responseFormat?.type === 'json_schema');
  const { system, prompt } = buildPrompt(messages ?? []);
  if (!prompt.trim()) throw bad('No user message to send.');
  const request = {
    requestId: randomUUID(), harness, job, model, effort,
    system: [system, wantsJsonObject ? 'Respond with a single JSON object matching the shape above, and nothing else. No prose, no code fence.' : ''].filter(Boolean).join('\n\n'),
    input: prompt,
    schema: schema && harness === 'codex' ? toCodexSchema(schema) : schema,
  };
  const schemaText = schema ? JSON.stringify(request.schema) : '';
  if (Buffer.byteLength(schemaText) > MAX_SCHEMA_BYTES) throw bad('The reply schema is larger than the helper\'s 64 KB limit.');
  const body = Buffer.from(JSON.stringify(request));
  if (body.length > MAX_BODY_BYTES) throw bad('The prompt is larger than the helper\'s 8 MB limit.');

  // THE guard: no credential-shaped string may reach a model, whatever the transport.
  assertEgressSafe(`${request.system}\n${request.input}\n${schemaText}`);

  const startedAt = Date.now();
  const result = await run(body, {
    harness, signal: opts.signal, idleMs: opts.idleMs, timeZone: config.web?.displayTimeZone,
    onProgress: typeof opts.onProgress === 'function' ? opts.onProgress : null,
  });

  const u = usageOf(result.usage);
  const promptTokens = u.input + u.cacheRead + u.cacheWrite;
  const usage = { prompt_tokens: promptTokens, completion_tokens: u.output, total_tokens: promptTokens + u.output };
  // `requested`: the program did not say which model answered (Codex never does), or not in a usable form.
  const named = typeof result.model === 'string' && LOCAL_RUNNERS[provider].modelPattern.test(result.model);
  const resolvedModel = named ? result.model : model;
  const finishReason = finishReasonOf(result.stopReason, Boolean(schema));

  appendLine(LLM_USAGE_LOG_PATH, {
    ts: new Date().toISOString(),
    provider,
    model: resolvedModel,
    resolvedModel,
    modelSource: named && result.modelSource === 'reported' ? 'reported' : 'requested',
    effort,
    usage: { ...usage, input_tokens: u.input, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: u.cacheWrite },
    listPriceUsd: count(result.listPriceUsd),
    costBasis: 'plan',
    finishReason: finishReason ?? 'error',
    durationMs: Date.now() - startedAt,
    ...(count(result.toolAttempts) ? { toolAttempts: result.toolAttempts } : {}),
    candidateId: opts.candidateId || null,
  });

  const { program } = LOCAL_RUNNERS[provider];
  if (finishReason === 'error') throw new LocalRunnerError('The model refused this request.', { code: 'refusal' });
  if (!finishReason) throw new LocalRunnerError(`${program} ended the reply in a way the hub does not know, so it was not used.`, { code: 'cli-error' });

  let content = typeof result.text === 'string' ? result.text : '';
  if (!schema && !content.trim()) throw new LocalRunnerError(`${program} finished without any reply text.`, { code: 'cli-error' });
  // A cut-off reply is not checked: finish_reason `length` tells the caller what really happened.
  if (schema && finishReason === 'stop') {
    const raw = result.structured ?? null;
    const value = harness === 'codex' ? dropAddedNulls(raw, schema) : raw;
    const problem = value === null ? 'it had no structured answer' : validateAgainstSchema(value, schema, 'reply');
    if (problem) throw new LocalRunnerError(`${program}'s reply did not have the expected form: ${cleanMessage(problem)}.`, { code: 'no-structured-output' });
    content = JSON.stringify(value);
  } else if (wantsJsonObject) content = extractJsonObject(content);

  return {
    choices: [{ message: { role: 'assistant', content }, finish_reason: finishReason }],
    usage,
    model: resolvedModel,
    _provider: provider,
  };
}

export { chat as chatCompletion };
