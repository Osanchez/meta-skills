/**
 * providers/anthropic.mjs — Anthropic API provider (id `anthropic`, alias `api`): chat and agent turns. Moved from lib/anthropic-api.mjs, which re-exports it.
 *
 * Implements the provider contract, so callers cannot tell which adapter they got: `({ messages, responseFormat }, opts) -> OpenAI-shaped response`.
 *
 * Request rules (from the Claude API reference):
 *  - adaptive thinking only. No thinking budget, no disabled type (Opus 5.5 returns 400 for both).
 *  - `output_config.effort` is ALWAYS sent: Opus 5.5 and Haiku 5.5 default to medium, so omitting
 *    it would make the effective setting depend on the API's default rather than on config.
 *  - no assistant prefill, and none of the sampling knobs the newer models reject.
 *  - streaming with `finalMessage()`, so a long SKILL.md never hits a non-streaming timeout.
 *  - `output_config.format` carries the JSON schema when the caller passes one.
 *  - server-side refusal fallbacks (beta header + `fallbacks: "default"`).
 *  - retries and typed errors are the SDK's; there is no hand-written retry loop here.
 *
 * KEY: read only from `process.env.ANTHROPIC_API_KEY`, handed to the SDK and nothing else. It is
 * never logged, stored, put in an error message or returned.
 */

import { assertEgressSafe } from '../egress-guard.mjs';
import { extractJsonObject } from '../llm-json.mjs';
import { appendLine } from '../store.mjs';
import { LLM_USAGE_LOG_PATH } from '../paths.mjs';
import { assertWithinBudget } from '../usage.mjs';
import { resolveJob, ratesFor as registryRatesFor } from './registry.mjs';
import { resolveSettings, classifyCalls, resultFor } from './common.mjs';
import { stripSchemaKeywords } from './validate.mjs';

export { validateAgainstSchema } from './validate.mjs';

export const PROVIDER_ID = 'anthropic';
export const DEFAULT_MODEL = 'claude-opus-5-5';
export const DEFAULT_EFFORT = 'medium';
export const DEFAULT_MAX_TOKENS = 32000;
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Models the skill guide lists for server-side fallbacks. Haiku 5.5 has none and must not be sent the parameter. */
export const FALLBACK_MODELS = ['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Typed provider error. `code`: no-key | refusal | bad-request | rate-limit | overloaded | auth. */
export class AnthropicApiError extends Error {
  constructor(message, { code, details } = {}) {
    super(message);
    this.name = 'AnthropicApiError';
    this.code = code ?? null;
    this.details = details ?? null;
  }
}

/**
 * Model and effort for one job, from the registry resolver (`models.<job>`, the legacy keys, then the
 * job defaults). Kept as an export for callers and tests; it never throws.
 */
export function resolveModelSettings(config = {}, job) {
  const r = resolveJob(job ?? 'author', config);
  return { model: r.model ?? DEFAULT_MODEL, effort: EFFORTS.includes(r.effort) ? r.effort : DEFAULT_EFFORT };
}

/** opts.model/opts.effort, else resolveJob. A job routed to another provider is a caller bug: bad-request. */
function settingsFor(opts, defaultJob) {
  const { model, effort } = resolveSettings(PROVIDER_ID, { config: opts.config ?? {}, job: opts.job ?? defaultJob, model: opts.model, effort: opts.effort }, (m) => new AnthropicApiError(m, { code: 'bad-request' }));
  return { model: model ?? DEFAULT_MODEL, effort };
}

/** Split OpenAI-style messages into the API's `system` string and `messages` array. */
export function buildRequestMessages(messages = []) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system').map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content ?? ''),
  }));
  if (!rest.length) throw new AnthropicApiError('No user message to send.', { code: 'bad-request' });
  // A trailing assistant turn is a prefill, which the current models reject. Refuse rather than
  // silently reshape the caller's conversation.
  if (rest[rest.length - 1].role === 'assistant') {
    throw new AnthropicApiError('The conversation ends with an assistant message (prefill is not supported).', { code: 'bad-request' });
  }
  if (rest[0].role !== 'user') {
    throw new AnthropicApiError('The first message must be a user message.', { code: 'bad-request' });
  }
  return { system, messages: rest };
}

/**
 * Build the request body. Exported so the posture (what is and is not sent) is testable without a
 * client. Never contains the key.
 */
export function buildRequest({ messages, responseFormat }, { model, effort, maxTokens }) {
  const { system, messages: msgs } = buildRequestMessages(messages);
  const schema = responseFormat?.type === 'json_schema' ? responseFormat.schema : null;
  const wantsJsonObject = responseFormat?.type === 'json_object' || (responseFormat?.type === 'json_schema' && !schema);
  const sys = [
    system,
    wantsJsonObject ? 'Respond with a single JSON object matching the shape above, and nothing else. No prose, no code fence.' : '',
  ].filter(Boolean).join('\n\n');
  const body = {
    model,
    max_tokens: maxTokens,
    thinking: { type: 'adaptive' },
    output_config: { effort },
    messages: msgs,
  };
  if (FALLBACK_MODELS.includes(model)) {
    body.betas = [FALLBACK_BETA];
    body.fallbacks = 'default';
  }
  if (sys) body.system = sys;
  if (schema) body.output_config.format = { type: 'json_schema', schema };
  return { body, wantsJsonObject, schema, egressText: `${sys}\n${msgs.map((m) => m.content).join('\n\n')}` };
}

/** Dollar cost computed from the registry rates; null (not 0) when the model has no rate. Cache rates default to the published multipliers. */
export function computeCostUsd(u, model, config) {
  const r = registryRatesFor(PROVIDER_ID, model, config);
  if (!r) return null;
  const input = Number(r.input) || 0;
  const cacheRead = r.cacheRead != null ? Number(r.cacheRead) : input * 0.1;
  const cacheWrite = r.cacheWrite != null ? Number(r.cacheWrite) : input * 1.25;
  return (u.input * input + u.output * (Number(r.output) || 0) + u.cacheRead * cacheRead + u.cacheWrite * cacheWrite) / 1e6;
}

function usageOf(message) {
  const u = message?.usage ?? {};
  return {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
}

async function makeClient(opts) {
  if (opts.client) return opts.client;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new AnthropicApiError('ANTHROPIC_API_KEY is not set. The Anthropic provider reads the key from the environment only.', { code: 'no-key' });
  }
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  return new Anthropic({ apiKey });
}

/**
 * One call. Returns an OpenAI-shaped response so `extractMessageContent`, the `finish_reason`
 * check and the usage read keep working unchanged. `opts.job` picks the per-job model.
 */
export async function chatCompletion({ messages, responseFormat }, opts = {}) {
  const config = opts.config ?? {};
  const { model, effort } = settingsFor(opts, 'author');
  const maxTokens = config.authoring?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const { body, wantsJsonObject, schema, egressText } = buildRequest({ messages, responseFormat }, { model, effort, maxTokens });

  assertWithinBudget(config);

  // THE guard: no credential-shaped string may reach an inference endpoint, whatever the transport.
  assertEgressSafe(egressText);

  const client = await makeClient(opts);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const startedAt = Date.now();

  let message;
  try {
    const stream = client.beta.messages.stream(body, opts.signal ? { signal: opts.signal } : undefined);
    if (onProgress && typeof stream.on === 'function') {
      stream.on('text', (text) => onProgress({ kind: 'text', text }));
    }
    message = await stream.finalMessage();
  } catch (err) {
    throw mapSdkError(err);
  }

  const u = usageOf(message);
  const resolvedModel = message.model || model;
  const costUsdComputed = computeCostUsd(u, resolvedModel, config);
  const refused = message.stop_reason === 'refusal';
  const finishReason = message.stop_reason === 'max_tokens' ? 'length' : (refused ? 'error' : 'stop');
  const promptTokens = u.input + u.cacheRead + u.cacheWrite;

  appendLine(LLM_USAGE_LOG_PATH, {
    ts: new Date().toISOString(),
    provider: PROVIDER_ID,
    model: resolvedModel,
    resolvedModel,
    effort,
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: u.output,
      total_tokens: promptTokens + u.output,
      input_tokens: u.input,
      cache_read_input_tokens: u.cacheRead,
      cache_creation_input_tokens: u.cacheWrite,
    },
    costUsdComputed,
    costBasis: 'computed',
    finishReason,
    durationMs: Date.now() - startedAt,
    candidateId: opts.candidateId || null,
  });

  if (refused) {
    throw new AnthropicApiError(
      `The model refused this request${message.stop_details?.category ? ` (${message.stop_details.category})` : ''}.`,
      { code: 'refusal', details: { category: message.stop_details?.category ?? null, explanation: message.stop_details?.explanation ?? null } },
    );
  }

  const text = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  return {
    choices: [{
      message: { role: 'assistant', content: wantsJsonObject && !schema ? extractJsonObject(text) : text },
      // max_tokens -> length keeps the author truncation guard live.
      finish_reason: finishReason,
    }],
    usage: { prompt_tokens: promptTokens, completion_tokens: u.output, total_tokens: promptTokens + u.output },
    model: resolvedModel,
    _provider: PROVIDER_ID,
  };
}

/** The provider-module name for the single-shot contract. */
export { chatCompletion as chat };

// ---------------------------------------------------------------------------------------------
// Agent turn (neutral interface, spec section 2). History is the provider-native message list.
// ---------------------------------------------------------------------------------------------

/** Map an SDK error to a typed AnthropicApiError by status or class name (never by message text). */
export function mapSdkError(err) {
  if (err instanceof AnthropicApiError) return err;
  const status = Number(err?.status);
  const name = String(err?.name || err?.constructor?.name || '');
  let code = null;
  if (status === 401 || status === 403 || /Authentication|PermissionDenied/.test(name)) code = 'auth';
  else if (status === 429 || /RateLimit/.test(name)) code = 'rate-limit';
  else if (status >= 500 || /InternalServer|APIConnection/.test(name)) code = 'overloaded';
  else if (status === 400 || status === 404 || status === 413 || status === 422 || /BadRequest|NotFound|UnprocessableEntity/.test(name)) code = 'bad-request';
  if (!code) return err;
  const e = new AnthropicApiError(
    `Anthropic API error (${code}${Number.isFinite(status) ? `, status ${status}` : ''}): ${err?.message ?? ''}`.trim(),
    { code, details: { status: Number.isFinite(status) ? status : null } },
  );
  e.cause = err;
  return e;
}

/** Neutral tool {name, description, inputSchema} -> client tool with strict: true. */
export function toClientTool(tool) {
  const schema = tool?.inputSchema;
  if (!tool?.name || !schema || typeof schema !== 'object') {
    throw new AnthropicApiError(`Tool "${tool?.name ?? ''}" needs a name and an inputSchema.`, { code: 'bad-request' });
  }
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    throw new AnthropicApiError(`Tool "${tool.name}": strict tools need additionalProperties:false.`, { code: 'bad-request' });
  }
  return {
    name: tool.name,
    description: tool.description ?? '',
    strict: true,
    input_schema: { type: 'object', ...stripSchemaKeywords(schema), additionalProperties: false, required: Array.isArray(schema.required) ? schema.required : [] },
  };
}

/** Text of the trailing user message (string or blocks), for the egress guard. */
function trailingUserText(history) {
  const last = history[history.length - 1];
  if (!last || last.role !== 'user') return '';
  if (typeof last.content === 'string') return last.content;
  return (last.content || []).map((b) => {
    if (b?.type === 'text') return b.text ?? '';
    if (b?.type === 'tool_result') return typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
    return '';
  }).join('\n');
}

/**
 * One agent turn. Returns {text, toolCalls:[{id,name,input,runnable,invalid?}], stop, usage, costUsd,
 * costBasis:'computed', raw, model, effort}. `raw` is the assistant message exactly as returned
 * (content blocks unchanged, thinking included): replay it, never rebuild it.
 * opts: {config, job='agent', client, signal, recordUsage=true, plannedUsd, candidateId}.
 */
export async function turn({ system = '', history, tools = [], maxTokens } = {}, opts = {}) {
  const config = opts.config ?? {};
  const { model, effort } = settingsFor(opts, 'agent');
  if (!Array.isArray(history) || !history.length) throw new AnthropicApiError('turn needs a non-empty history.', { code: 'bad-request' });
  const clientTools = tools.map(toClientTool);
  const body = {
    model,
    max_tokens: maxTokens ?? config.authoring?.maxTokens ?? DEFAULT_MAX_TOKENS,
    thinking: { type: 'adaptive' },
    output_config: { effort },
    messages: history,
  };
  if (system) body.system = system;
  if (clientTools.length) {
    body.tools = clientTools;
    body.tool_choice = { type: 'auto' };
  }
  if (FALLBACK_MODELS.includes(model)) {
    body.betas = [FALLBACK_BETA];
    body.fallbacks = 'default';
  }

  assertWithinBudget(config, { plannedUsd: opts.plannedUsd ?? 0 });
  assertEgressSafe(`${system}\n${trailingUserText(history)}`);

  const startedAt = Date.now();
  let message;
  try {
    const client = await makeClient(opts);
    const stream = client.beta.messages.stream(body, opts.signal ? { signal: opts.signal } : undefined);
    message = await stream.finalMessage();
  } catch (err) {
    throw mapSdkError(err);
  }

  const u = usageOf(message);
  const resolvedModel = message.model || model;
  const costUsd = computeCostUsd(u, resolvedModel, config);
  const content = message.content || [];
  const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const sr = message.stop_reason;
  const stop = sr === 'tool_use' ? 'tool_use' : sr === 'max_tokens' ? 'max_tokens' : sr === 'refusal' ? 'refusal'
    : (sr === 'end_turn' || sr === 'stop_sequence') ? 'end' : 'error';

  const toolCalls = classifyCalls(
    content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input ?? {} })),
    tools,
    stop,
  );

  if (opts.recordUsage !== false) {
    const promptTokens = u.input + u.cacheRead + u.cacheWrite;
    appendLine(LLM_USAGE_LOG_PATH, {
      ts: new Date().toISOString(),
      provider: PROVIDER_ID,
      model: resolvedModel,
      resolvedModel,
      effort,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: u.output,
        total_tokens: promptTokens + u.output,
        input_tokens: u.input,
        cache_read_input_tokens: u.cacheRead,
        cache_creation_input_tokens: u.cacheWrite,
      },
      costUsdComputed: costUsd,
      costBasis: 'computed',
      finishReason: sr === 'max_tokens' ? 'length' : (sr === 'refusal' ? 'error' : 'stop'),
      durationMs: Date.now() - startedAt,
      candidateId: opts.candidateId || null,
    });
  }

  return {
    text,
    toolCalls,
    stop,
    usage: { ...u, reasoning: 0 },
    costUsd,
    costBasis: 'computed',
    raw: { role: 'assistant', content },
    model: resolvedModel,
    effort,
  };
}

/**
 * Returns a NEW history: the assistant `raw` (unless already the last entry), then ONE user message
 * holding a tool_result per call in call order. results = [{id, content, isError}]. A call with no
 * result gets an error result so the next request is never rejected for a gap.
 */
export function appendToolResults(history, turnResult, results = []) {
  const out = [...history];
  if (out[out.length - 1] !== turnResult.raw) out.push(turnResult.raw);
  const byId = new Map(results.map((r) => [r.id, r]));
  const blocks = turnResult.toolCalls.map((c) => {
    const r = resultFor(byId, c);
    const block = { type: 'tool_result', tool_use_id: c.id, content: r.content };
    if (r.isError) block.is_error = true;
    return block;
  });
  if (blocks.length) out.push({ role: 'user', content: blocks });
  return out;
}
