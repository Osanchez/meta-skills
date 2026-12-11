/**
 * openrouter.mjs — the OpenRouter provider, through the `openai` SDK pointed at OpenRouter.
 *
 * Contract: `chat({messages, responseFormat}, opts)` returns an OpenAI-shaped response (same as
 * lib/anthropic-api.mjs); `turn(...)` / `appendToolResults(...)` are the neutral agent-loop pair.
 *
 * Rules:
 *  - NO default models (decision Q4). The model comes from config; none configured = typed
 *    'bad-request' error. Lookup: `authoring.models.<job>` (string or {model, effort,...}), then
 *    `providers.openrouter.jobDefaults.<job>`. Model flags (`structuredOutputs`, `tools`) come from
 *    the model entry in `providers.openrouter.models`, or the job object itself.
 *  - Effort: OpenRouter documents `reasoning: { effort }` on Chat Completions
 *    (https://openrouter.ai/docs/use-cases/reasoning-tokens). Sent only when an effort is
 *    configured; otherwise omitted and the usage row records `effort: null`.
 *  - Cost: `usage.cost` is returned on every response (https://openrouter.ai/docs/use-cases/usage-accounting).
 *    reported, else computed from the rates table, else null (never 0).
 *  - No data-collection / provider-routing parameter is sent (decision Q4).
 *  - Retries and typed errors are the SDK's. KEY only from process.env.OPENROUTER_API_KEY; it is
 *    never logged, stored, put in an error message or returned.
 */

import { assertEgressSafe } from '../egress-guard.mjs';
import { extractJsonObject } from '../llm-json.mjs';
import { appendLine } from '../store.mjs';
import { LLM_USAGE_LOG_PATH } from '../paths.mjs';
import { assertWithinBudget } from '../usage.mjs';
import { ratesFor } from './registry.mjs';

export const PROVIDER_ID = 'openrouter';
export const BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_MAX_TOKENS = 32000;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Typed provider error. `code`: no-key | refusal | bad-request | rate-limit | overloaded | auth. */
export class OpenRouterError extends Error {
  constructor(message, { code, details, status } = {}) {
    super(message);
    this.name = 'OpenRouterError';
    this.code = code ?? null;
    this.status = status ?? null;
    this.details = details ?? null;
  }
}

/** Client constructor options. Exported so base URL and headers are testable. */
export function clientOptions(apiKey) {
  return { apiKey, baseURL: BASE_URL, defaultHeaders: { 'X-Title': 'meta-skills' } };
}

/**
 * Model, effort and capability flags for one job. Throws 'bad-request' when no model is configured.
 */
export function resolveModelSettings(config = {}, job) {
  const over = job ? config?.authoring?.models?.[job] : undefined;
  const o = typeof over === 'string' ? { model: over } : (over && typeof over === 'object' ? over : {});
  const model = o.model || (job ? config?.providers?.[PROVIDER_ID]?.jobDefaults?.[job] : null) || null;
  if (!model) {
    throw new OpenRouterError(
      `No OpenRouter model is set${job ? ` for the "${job}" job` : ''}. OpenRouter has no default model: pick one in Settings (Providers, OpenRouter).`,
      { code: 'bad-request' },
    );
  }
  const entry = (config?.providers?.[PROVIDER_ID]?.models ?? []).find((x) => x && x.id === model) ?? {};
  const effort = o.effort || config?.providers?.[PROVIDER_ID]?.effort || null;
  return {
    model,
    effort: EFFORTS.includes(effort) ? effort : null,
    structuredOutputs: (o.structuredOutputs ?? entry.structuredOutputs) === true,
    tools: (o.tools ?? entry.tools) !== false,
  };
}

/** Map an SDK error to a typed one. Anything unrecognised propagates unchanged. */
export function mapError(err) {
  if (err instanceof OpenRouterError || !err || typeof err !== 'object') return err;
  const status = Number(err.status);
  const name = String(err.name || err.constructor?.name || '');
  let code = null;
  if (status === 401 || status === 403 || status === 402 || /Authentication|PermissionDenied/.test(name)) code = 'auth';
  else if (status === 429 || /RateLimit/.test(name)) code = 'rate-limit';
  else if (status === 400 || status === 404 || status === 413 || status === 422 || /BadRequest|NotFound|UnprocessableEntity/.test(name)) code = 'bad-request';
  else if (status === 408 || status >= 500 || /InternalServer|APIConnection|Timeout/.test(name)) code = 'overloaded';
  if (!code) return err;
  const e = new OpenRouterError(`OpenRouter ${code} error${status ? ` (HTTP ${status})` : ''}: ${String(err.message || '').slice(0, 300)}`, { code, status: status || null });
  e.cause = err;
  return e;
}

async function makeClient(opts) {
  if (opts.client) return opts.client;
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new OpenRouterError('OPENROUTER_API_KEY is not set. Add the OpenRouter key in Settings (Providers, OpenRouter); the provider reads it from the environment only.', { code: 'no-key' });
  }
  const { default: OpenAI } = await import('openai');
  return new OpenAI(clientOptions(apiKey));
}

function costOf(u, model, config) {
  const r = ratesFor(PROVIDER_ID, model, config);
  if (!r) return null;
  const input = Number(r.input) || 0;
  const cacheRead = r.cacheRead != null ? Number(r.cacheRead) : input;
  return (u.input * input + u.output * (Number(r.output) || 0) + u.cacheRead * cacheRead) / 1e6;
}

function readUsage(resp, model, config) {
  const u = resp?.usage ?? {};
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  const prompt = u.prompt_tokens ?? 0;
  const usage = {
    input: Math.max(0, prompt - cached),
    output: u.completion_tokens ?? 0,
    cacheRead: cached,
    cacheWrite: 0,
    reasoning: u.completion_tokens_details?.reasoning_tokens ?? 0,
  };
  if (typeof u.cost === 'number' && Number.isFinite(u.cost)) return { usage, costUsd: u.cost, costBasis: 'reported' };
  const computed = costOf(usage, resp?.model || model, config);
  return computed === null
    ? { usage, costUsd: null, costBasis: 'computed' }
    : { usage, costUsd: computed, costBasis: 'computed' };
}

function writeRow({ resolvedModel, effort, usage, costUsd, costBasis, finishReason, startedAt, opts }) {
  const promptTokens = usage.input + usage.cacheRead;
  const row = {
    ts: new Date().toISOString(),
    provider: PROVIDER_ID,
    model: resolvedModel,
    resolvedModel,
    effort,
    effortOmitted: effort === null,
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: usage.output,
      total_tokens: promptTokens + usage.output,
      input_tokens: usage.input,
      cache_read_input_tokens: usage.cacheRead,
      cache_creation_input_tokens: 0,
      reasoning_tokens: usage.reasoning,
    },
    finishReason,
    durationMs: Date.now() - startedAt,
    candidateId: opts.candidateId || null,
  };
  if (costUsd !== null) row[costBasis === 'reported' ? 'costUsdReported' : 'costUsdComputed'] = costUsd;
  appendLine(LLM_USAGE_LOG_PATH, row);
}

function egressTextOf(messages) {
  return messages.map((m) => {
    const calls = (m.tool_calls ?? []).map((c) => `${c.function?.name ?? ''} ${c.function?.arguments ?? ''}`).join('\n');
    const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    return `${c}\n${calls}`;
  }).join('\n\n');
}

const JSON_ONLY = 'Respond with a single JSON object matching the shape above, and nothing else. No prose, no code fence.';

/** One single-shot call. OpenAI-shaped response; `opts.job` picks the model. */
export async function chat({ messages, responseFormat }, opts = {}) {
  const config = opts.config ?? {};
  const { model, effort, structuredOutputs } = resolveModelSettings(config, opts.job);
  const maxTokens = config.authoring?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const schema = responseFormat?.type === 'json_schema' ? responseFormat.schema : null;
  const wantsJson = responseFormat?.type === 'json_object' || responseFormat?.type === 'json_schema';
  const native = Boolean(schema) && structuredOutputs;
  const msgs = messages.map((m) => ({ role: m.role, content: String(m.content ?? '') }));
  if (!msgs.some((m) => m.role !== 'system')) throw new OpenRouterError('No user message to send.', { code: 'bad-request' });
  if (wantsJson && !native) {
    const i = msgs.findIndex((m) => m.role === 'system');
    if (i >= 0) msgs[i] = { ...msgs[i], content: `${msgs[i].content}\n\n${JSON_ONLY}` };
    else msgs.unshift({ role: 'system', content: JSON_ONLY });
  }
  const body = { model, messages: msgs, max_tokens: maxTokens };
  if (effort) body.reasoning = { effort };
  if (native) {
    body.response_format = { type: 'json_schema', json_schema: { name: responseFormat.name || 'response', strict: true, schema } };
  }

  assertWithinBudget(config);
  assertEgressSafe(egressTextOf(msgs));

  const client = await makeClient(opts);
  const startedAt = Date.now();
  let resp;
  try {
    resp = await client.chat.completions.create(body, opts.signal ? { signal: opts.signal } : undefined);
  } catch (err) { throw mapError(err); }

  const choice = resp?.choices?.[0] ?? {};
  const resolvedModel = resp?.model || model;
  const { usage, costUsd, costBasis } = readUsage(resp, model, config);
  const refused = choice.finish_reason === 'content_filter' || Boolean(choice.message?.refusal);
  const finishReason = choice.finish_reason === 'length' ? 'length' : (refused ? 'error' : 'stop');
  if (opts.recordUsage !== false) writeRow({ resolvedModel, effort, usage, costUsd, costBasis, finishReason, startedAt, opts });
  if (refused) throw new OpenRouterError('The model refused this request.', { code: 'refusal' });

  const text = choice.message?.content ?? '';
  const promptTokens = usage.input + usage.cacheRead;
  return {
    choices: [{
      message: { role: 'assistant', content: wantsJson && !native ? extractJsonObject(text) : text },
      finish_reason: finishReason,
    }],
    usage: { prompt_tokens: promptTokens, completion_tokens: usage.output, total_tokens: promptTokens + usage.output },
    model: resolvedModel,
    _provider: PROVIDER_ID,
  };
}

function parseArgs(s) {
  if (s && typeof s === 'object') return s;
  try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

function stopOf(reason, hasCalls) {
  if (hasCalls) return reason === 'length' ? 'max_tokens' : 'tool_use';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  if (reason === 'error') return 'error';
  return 'end';
}

/**
 * One agent turn. `history` is OpenAI-format messages (system is added here). Returns the neutral
 * turn; `raw` is the assistant message exactly as returned, for replay.
 */
export async function turn({ system, history = [], tools = [], maxTokens } = {}, opts = {}) {
  const { config = {}, job, signal, recordUsage = true } = opts;
  const { model, effort, tools: toolsOk } = resolveModelSettings(config, job);
  if (tools.length && !toolsOk) {
    throw new OpenRouterError(`The OpenRouter model "${model}" is flagged as not supporting tools, so it cannot run as an agent. Pick another model in Settings.`, { code: 'bad-request' });
  }
  const msgs = [...(system ? [{ role: 'system', content: system }] : []), ...history];
  const body = { model, messages: msgs, max_tokens: maxTokens ?? config.authoring?.maxTokens ?? DEFAULT_MAX_TOKENS };
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description ?? '', parameters: t.parameters ?? t.input_schema ?? t.inputSchema ?? { type: 'object', properties: {} } },
    }));
  }
  if (effort) body.reasoning = { effort };

  assertWithinBudget(config);
  assertEgressSafe(egressTextOf(msgs));

  const client = await makeClient(opts);
  const startedAt = Date.now();
  let resp;
  try {
    resp = await client.chat.completions.create(body, signal ? { signal } : undefined);
  } catch (err) { throw mapError(err); }

  const choice = resp?.choices?.[0] ?? {};
  const message = choice.message ?? { role: 'assistant', content: '' };
  const resolvedModel = resp?.model || model;
  const toolCalls = (message.tool_calls ?? []).map((c) => ({ id: c.id, name: c.function?.name, input: parseArgs(c.function?.arguments) }));
  const { usage, costUsd, costBasis } = readUsage(resp, model, config);
  const stop = message.refusal ? 'refusal' : stopOf(choice.finish_reason, toolCalls.length > 0);
  if (recordUsage) {
    writeRow({ resolvedModel, effort, usage, costUsd, costBasis, finishReason: choice.finish_reason === 'length' ? 'length' : (stop === 'refusal' ? 'error' : 'stop'), startedAt, opts });
  }
  return { text: message.content ?? '', toolCalls, stop, usage, costUsd, costBasis, raw: message };
}

/** Append the assistant message as returned, then one role:'tool' message per call, in call order. Mutates and returns `history`. */
export function appendToolResults(history, turnResult, results = []) {
  history.push(turnResult.raw);
  const byId = new Map(results.map((r) => [r.id, r]));
  for (const call of turnResult.toolCalls) {
    const r = byId.get(call.id);
    const content = r ? (typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '')) : 'No result was recorded for this call.';
    history.push({ role: 'tool', tool_call_id: call.id, content: r?.isError ? `Error: ${content}` : content });
  }
  return history;
}
