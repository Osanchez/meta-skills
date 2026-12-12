/**
 * gemini.mjs — the Gemini provider, through the official `@google/genai` SDK's Interactions API
 * (`client.interactions.create`).
 *
 * Verified against @google/genai 3.9.0 typings and the docs
 * (aistudio.google.com/docs/function-calling, /structured-output, /thinking, /caching):
 *  - stateless mode needs `store: false` plus the FULL step list in `input`. Model-generated steps
 *    (`thought`, `function_call`) go back exactly as received, signatures included.
 *  - tools are `{type:'function', name, description, parameters}`; calls arrive as `function_call`
 *    steps (`id`, `name`, `arguments`); results go back as `function_result` steps (`call_id`, `result`).
 *  - structured output: `response_format: {type:'text', mime_type:'application/json', schema}`.
 *  - usage: `total_input_tokens` (includes cached), `total_cached_tokens`, `total_output_tokens`
 *    (excludes thoughts) and `total_thought_tokens`. Thoughts are billed as output.
 *  - thinking: `generation_config.thinking_level` = minimal|low|medium|high|xhigh, per model. Neutral
 *    effort maps onto the levels the model supports; a model with no known control gets none.
 *
 * Two entry points share one request builder:
 *  - `chat({messages, responseFormat}, opts)`: the OpenAI-shaped single-shot contract.
 *  - `turn(...)` / `appendToolResults(...)`: the neutral agent-loop step.
 *
 * KEY: read only from `process.env.GEMINI_API_KEY`, handed to the SDK and nothing else. Never logged,
 * stored, put in an error message or returned. Retries and HTTP errors are the SDK's; there is no
 * hand-written retry loop.
 */

import { assertEgressSafe } from '../egress-guard.mjs';
import { extractJsonObject } from '../llm-json.mjs';
import { appendLine } from '../store.mjs';
import { LLM_USAGE_LOG_PATH } from '../paths.mjs';
import { assertWithinBudget } from '../usage.mjs';
import { ratesFor } from './registry.mjs';
import { resolveSettings, classifyCalls, resultFor, schemaOfTool } from './common.mjs';
import { stripSchemaKeywords } from './validate.mjs';

export const PROVIDER_ID = 'gemini';
export const DEFAULT_EFFORT = 'medium';
export const DEFAULT_MAX_TOKENS = 32000;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Thinking levels each model accepts (docs/thinking). Unlisted models get no thinking_level. */
const LEVELS_BY_MODEL = [
  [/^gemini-4-/, ['low', 'medium', 'high', 'xhigh']],
  [/^gemini-3/, ['minimal', 'low', 'medium', 'high']],
];

/** Typed provider error. `code`: no-key | refusal | bad-request | rate-limit | overloaded | auth. */
export class GeminiApiError extends Error {
  constructor(message, { code, details, status, cause } = {}) {
    super(message);
    this.name = 'GeminiApiError';
    this.code = code ?? null;
    this.details = details ?? null;
    this.status = status ?? null;
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Neutral effort -> `thinking_level`, or null when the model has no such control. `max` is the top
 * level the model offers (xhigh, else high); an unsupported level is clamped down to the nearest
 * supported one.
 */
export function thinkingLevelFor(model, effort) {
  const hit = LEVELS_BY_MODEL.find(([re]) => re.test(String(model || '')));
  if (!hit) return null;
  const levels = hit[1];
  const order = ['minimal', 'low', 'medium', 'high', 'xhigh'];
  const want = effort === 'max' ? 'xhigh' : (EFFORTS.includes(effort) ? effort : DEFAULT_EFFORT);
  for (let i = order.indexOf(want); i >= 0; i--) if (levels.includes(order[i])) return order[i];
  return null;
}

/**
 * Model and effort for one call: `opts.model`/`opts.effort`, else the registry's `resolveJob`. Throws
 * a typed bad-request when the job resolves to another provider and no `opts.model` was given.
 */
export function resolveModelSettings(config = {}, job, opts = {}) {
  const { model, effort } = resolveSettings(PROVIDER_ID, { config, job: job ?? 'author', model: opts.model, effort: opts.effort }, (m) => new GeminiApiError(m, { code: 'bad-request' }));
  return { model, effort: EFFORTS.includes(effort) ? effort : DEFAULT_EFFORT };
}

const textContent = (text) => [{ type: 'text', text: String(text ?? '') }];

/** A user_input step. Seed a `turn` history with this. */
export const userStep = (text) => ({ type: 'user_input', content: textContent(text) });

/** Accept native steps as-is; turn `{role, content}` entries into user_input / model_output steps. */
function toSteps(history = []) {
  return history.map((h) => {
    if (h && typeof h.type === 'string') return h;
    if (h && (h.role === 'user' || h.role === 'assistant')) {
      return h.role === 'user' ? userStep(h.content) : { type: 'model_output', content: textContent(h.content) };
    }
    throw new GeminiApiError('Unrecognised history entry.', { code: 'bad-request' });
  });
}

const stringify = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));
const stepText = (steps) => steps
  .map((s) => {
    if (s.type === 'user_input' || s.type === 'model_output') return (s.content || []).map((c) => c.text ?? '').join('');
    if (s.type === 'function_result') return stringify(s.result);
    if (s.type === 'function_call') return stringify(s.arguments);
    return '';
  })
  .join('\n');

/** Build the request body. Exported so what is and is not sent is testable. Never contains the key. */
export function buildRequest({ system, steps, tools, maxTokens, responseFormat }, { model, effort }) {
  if (!steps.length) throw new GeminiApiError('No user message to send.', { code: 'bad-request' });
  if (steps[steps.length - 1].type === 'model_output') {
    throw new GeminiApiError('The conversation ends with a model message (prefill is not supported).', { code: 'bad-request' });
  }
  const schema = responseFormat?.type === 'json_schema' ? responseFormat.schema : null;
  const wantsJsonObject = responseFormat?.type === 'json_object' || (responseFormat?.type === 'json_schema' && !schema);
  const sys = [
    system,
    wantsJsonObject ? 'Respond with a single JSON object matching the shape above, and nothing else. No prose, no code fence.' : '',
  ].filter(Boolean).join('\n\n');
  const level = thinkingLevelFor(model, effort);
  const generation_config = { max_output_tokens: maxTokens };
  if (level) generation_config.thinking_level = level;
  const body = { model, store: false, input: steps, generation_config };
  if (sys) body.system_instruction = sys;
  if (schema) body.response_format = { type: 'text', mime_type: 'application/json', schema };
  else if (wantsJsonObject) body.response_format = { type: 'text', mime_type: 'application/json' };
  if (tools?.length) {
    body.tools = tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: stripSchemaKeywords(schemaOfTool(t)) ?? { type: 'object', properties: {} } }));
  }
  const toolText = tools?.length ? JSON.stringify(tools) : '';
  return { body, wantsJsonObject, schema, thinkingLevel: level, egressText: `${sys}\n${stepText(steps)}\n${toolText}` };
}

/** Dollar cost from the registry rates (config overrides win); null, never 0, when unpriced. Thoughts bill as output. */
export function computeCostUsd(u, model, config) {
  const r = ratesFor(PROVIDER_ID, model, config);
  if (!r) return null;
  const cacheRead = r.cacheRead != null ? Number(r.cacheRead) : Number(r.input) * 0.1;
  return (u.input * Number(r.input) + (u.output + u.reasoning) * Number(r.output) + u.cacheRead * cacheRead) / 1e6;
}

function usageOf(interaction) {
  const u = interaction?.usage ?? {};
  const cached = u.total_cached_tokens ?? 0;
  return {
    input: Math.max(0, (u.total_input_tokens ?? 0) - cached), // total_input_tokens includes cached
    output: u.total_output_tokens ?? 0,
    cacheRead: cached,
    cacheWrite: 0,
    reasoning: u.total_thought_tokens ?? 0,
  };
}

async function makeClient(opts) {
  if (opts.client) return opts.client;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new GeminiApiError('GEMINI_API_KEY is not set. Add it in Settings (Google Gemini key); the provider reads the key from the environment only.', { code: 'no-key' });
  }
  const { GoogleGenAI } = await import('@google/genai');
  return new GoogleGenAI({ apiKey });
}

/** SDK HTTP errors -> typed codes. Anything without a status is rethrown untouched. */
function mapError(err) {
  const status = err?.status ?? err?.statusCode;
  if (typeof status !== 'number') return err;
  let code = null;
  if (status === 401 || status === 403) code = 'auth';
  else if (status === 429) code = 'rate-limit';
  else if (status === 503 || status === 529 || status >= 500) code = 'overloaded';
  else if (status >= 400) code = 'bad-request';
  if (!code) return err;
  return new GeminiApiError(`Gemini API error (HTTP ${status}).`, { code, status, cause: err });
}

async function send(client, body, signal) {
  try {
    return await client.interactions.create(body, signal ? { signal } : undefined);
  } catch (err) {
    throw mapError(err);
  }
}

function isRefusal(interaction) {
  if (interaction.status !== 'failed' && interaction.status !== 'cancelled') return false;
  return /safety|blocked|prohibited|recitation|refus/i.test(JSON.stringify(interaction.errors ?? ''));
}

function writeUsageRow({ model, effort, thinkingLevel, u, costUsd, finishReason, startedAt, opts, recordUsage }) {
  if (!recordUsage) return;
  const completion = u.output + u.reasoning;
  const prompt = u.input + u.cacheRead;
  appendLine(LLM_USAGE_LOG_PATH, {
    ts: new Date().toISOString(),
    provider: PROVIDER_ID,
    model,
    resolvedModel: model,
    effort,
    thinkingLevel,
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      input_tokens: u.input,
      cache_read_input_tokens: u.cacheRead,
      cache_creation_input_tokens: 0,
      reasoning_tokens: u.reasoning,
    },
    costUsdComputed: costUsd,
    costBasis: 'computed',
    finishReason,
    durationMs: Date.now() - startedAt,
    candidateId: opts.candidateId || null,
  });
}

/** Shared request path: budget, egress guard, client, call. */
async function run(args, opts, job) {
  const config = opts.config ?? {};
  const { model, effort } = resolveModelSettings(config, job, opts);
  const maxTokens = args.maxTokens ?? config.authoring?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const built = buildRequest({ ...args, maxTokens }, { model, effort });
  assertWithinBudget(config);
  assertEgressSafe(built.egressText); // THE guard, whatever the transport
  const client = await makeClient(opts);
  const startedAt = Date.now();
  const interaction = await send(client, built.body, opts.signal);
  const resolvedModel = interaction.model || model;
  const u = usageOf(interaction);
  return { config, model: resolvedModel, effort, built, interaction, u, startedAt, costUsd: computeCostUsd(u, resolvedModel, config) };
}

/** One single-shot call, OpenAI-shaped, so callers cannot tell which provider they got. */
export async function chat({ messages, responseFormat }, opts = {}) {
  const system = (messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const steps = toSteps((messages || []).filter((m) => m.role !== 'system'));
  const r = await run({ system, steps, responseFormat }, opts, opts.job);
  const { interaction, u } = r;
  const refused = isRefusal(interaction);
  const finishReason = interaction.status === 'incomplete' ? 'length' : (refused || interaction.status === 'failed' ? 'error' : 'stop');
  writeUsageRow({ model: r.model, effort: r.effort, thinkingLevel: r.built.thinkingLevel, u, costUsd: r.costUsd, finishReason, startedAt: r.startedAt, opts, recordUsage: true });
  if (refused) {
    throw new GeminiApiError('The model refused this request.', { code: 'refusal', details: { errors: interaction.errors ?? null } });
  }
  const text = interaction.output_text ?? (interaction.steps || []).filter((s) => s.type === 'model_output').flatMap((s) => s.content || []).map((c) => c.text ?? '').join('');
  const promptTokens = u.input + u.cacheRead;
  const completion = u.output + u.reasoning;
  return {
    choices: [{
      message: { role: 'assistant', content: r.built.wantsJsonObject && !r.built.schema ? extractJsonObject(text) : text },
      finish_reason: finishReason, // incomplete (max output) -> length keeps the truncation guard live
    }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completion, total_tokens: promptTokens + completion },
    model: r.model,
    _provider: PROVIDER_ID,
  };
}

/**
 * One neutral agent step. `history` is native steps (seed with `userStep`); `{role, content}` pairs
 * are also accepted. Stateless: the whole history is sent each time.
 */
export async function turn({ system, history, tools, maxTokens } = {}, opts = {}) {
  const recordUsage = opts.recordUsage !== false;
  const r = await run({ system, steps: toSteps(history), tools: tools ?? [], maxTokens }, { ...opts, config: opts.config }, opts.job ?? 'agent');
  const { interaction, u } = r;
  const steps = interaction.steps ?? [];
  const rawCalls = steps.filter((s) => s.type === 'function_call').map((s) => ({ id: s.id, name: s.name, input: s.arguments ?? {} }));
  const text = interaction.output_text ?? steps.filter((s) => s.type === 'model_output').flatMap((s) => s.content || []).map((c) => c.text ?? '').join('');
  let stop = 'end';
  if (isRefusal(interaction)) stop = 'refusal';
  else if (interaction.status === 'incomplete') stop = 'max_tokens';
  else if (interaction.status === 'failed' || interaction.status === 'cancelled' || interaction.status === 'budget_exceeded') stop = 'error';
  else if (rawCalls.length) stop = 'tool_use';
  const toolCalls = classifyCalls(rawCalls, tools, stop);
  const finishReason = stop === 'max_tokens' ? 'length' : (stop === 'refusal' || stop === 'error' ? 'error' : 'stop');
  writeUsageRow({ model: r.model, effort: r.effort, thinkingLevel: r.built.thinkingLevel, u, costUsd: r.costUsd, finishReason, startedAt: r.startedAt, opts, recordUsage });
  return { text, toolCalls, stop, usage: u, costUsd: r.costUsd, costBasis: 'computed', raw: steps };
}

/**
 * New history (the input is never mutated) = old history + the model's steps replayed unchanged
 * (thoughts and function_call steps keep their signatures) + one function_result step per call, all in
 * this one append. A call with no result gets an is_error "Tool was not run." result.
 */
export function appendToolResults(history, turnResult, results = []) {
  const byId = new Map(results.map((x) => [x.id, x]));
  const out = [...toSteps(history), ...(turnResult.raw ?? [])];
  for (const call of turnResult.toolCalls ?? []) {
    const res = resultFor(byId, call);
    const step = { type: 'function_result', name: call.name, call_id: call.id, result: textContent(res.content) };
    if (res.isError) step.is_error = true;
    out.push(step);
  }
  return out;
}
