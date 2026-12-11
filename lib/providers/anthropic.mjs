/**
 * providers/anthropic.mjs — Anthropic API provider (id `anthropic`, alias `api`): chat and agent turns. Moved from lib/anthropic-api.mjs, which re-exports it.
 *
 * Implements the same contract as `claude-code.mjs` / `kiro-cli.mjs`, so callers cannot tell which
 * one they got: `({ messages, responseFormat }, opts) -> OpenAI-shaped response`.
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
 * Model and effort for one job. Precedence: `authoring.models.<job>` (a model string or
 * `{ model, effort }`), then `authoring.byHarness.api`, then the defaults. Effort is never empty.
 */
export function resolveModelSettings(config = {}, job) {
  const base = config?.authoring?.byHarness?.api ?? {};
  const over = job ? config?.authoring?.models?.[job] : undefined;
  const o = typeof over === 'string' ? { model: over } : (over ?? {});
  const effort = o.effort || base.effort || DEFAULT_EFFORT;
  return {
    model: o.model || base.model || DEFAULT_MODEL,
    effort: EFFORTS.includes(effort) ? effort : DEFAULT_EFFORT,
  };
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

/** Per-1M-token rates for a model; cache rates default to the published multipliers. */
function ratesFor(config, model) {
  const r = config?.authoring?.rates?.[model];
  if (!r) return null;
  const input = Number(r.inputPer1M) || 0;
  return {
    input,
    output: Number(r.outputPer1M) || 0,
    cacheRead: r.cacheReadPer1M != null ? Number(r.cacheReadPer1M) : input * 0.1,
    cacheWrite: r.cacheWritePer1M != null ? Number(r.cacheWritePer1M) : input * 1.25,
  };
}

/** Dollar cost computed from the rates table; null (not 0) when the model has no rate. */
export function computeCostUsd(u, model, config) {
  const r = ratesFor(config, model);
  if (!r) return null;
  return (u.input * r.input + u.output * r.output + u.cacheRead * r.cacheRead + u.cacheWrite * r.cacheWrite) / 1e6;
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
    throw new AnthropicApiError('ANTHROPIC_API_KEY is not set. The api provider reads the key from the environment only.', { code: 'no-key' });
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
  const { model, effort } = resolveModelSettings(config, opts.job);
  const maxTokens = config.authoring?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const { body, wantsJsonObject, schema, egressText } = buildRequest({ messages, responseFormat }, { model, effort, maxTokens });

  assertWithinBudget(config);

  // THE guard: no credential-shaped string may reach an inference endpoint, whatever the transport.
  assertEgressSafe(egressText);

  const client = await makeClient(opts);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const startedAt = Date.now();

  const stream = client.beta.messages.stream(body);
  if (onProgress && typeof stream.on === 'function') {
    stream.on('text', (text) => onProgress({ kind: 'text', text }));
  }
  const message = await stream.finalMessage(); // SDK errors propagate typed and unwrapped

  const u = usageOf(message);
  const resolvedModel = message.model || model;
  const costUsdComputed = computeCostUsd(u, resolvedModel, config);
  const refused = message.stop_reason === 'refusal';
  const finishReason = message.stop_reason === 'max_tokens' ? 'length' : (refused ? 'error' : 'stop');
  const promptTokens = u.input + u.cacheRead + u.cacheWrite;

  appendLine(LLM_USAGE_LOG_PATH, {
    ts: new Date().toISOString(),
    provider: 'api',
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
    _provider: 'api',
  };
}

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
    input_schema: { type: 'object', ...schema, additionalProperties: false, required: Array.isArray(schema.required) ? schema.required : [] },
  };
}

/** Minimal JSON-Schema check (type, enum, const, required, properties, additionalProperties:false, items, bounds). Returns a reason or null. */
export function validateAgainstSchema(value, schema, path = 'input') {
  if (!schema || typeof schema !== 'object') return null;
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const t = typeOf(value);
    if (!types.some((x) => x === t || (x === 'number' && t === 'integer'))) return `${path} must be ${types.join('|')}, got ${t}`;
  }
  if (schema.const !== undefined && value !== schema.const) return `${path} must equal ${JSON.stringify(schema.const)}`;
  if (Array.isArray(schema.enum) && !schema.enum.some((x) => JSON.stringify(x) === JSON.stringify(value))) {
    return `${path} must be one of ${JSON.stringify(schema.enum)}`;
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} below minimum ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} above maximum ${schema.maximum}`;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} shorter than ${schema.minLength}`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} longer than ${schema.maxLength}`;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const r = validateAgainstSchema(value[i], schema.items, `${path}[${i}]`);
      if (r) return r;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required ?? []) if (!(k in value)) return `${path}.${k} is required`;
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) {
        const r = validateAgainstSchema(v, props[k], `${path}.${k}`);
        if (r) return r;
      } else if (schema.additionalProperties === false) {
        return `${path}.${k} is not an allowed property`;
      }
    }
  }
  return null;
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
  const { model, effort } = resolveModelSettings(config, opts.job ?? 'agent');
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

  const schemas = new Map(tools.map((t) => [t.name, t.inputSchema]));
  const toolCalls = content.filter((b) => b.type === 'tool_use').map((b) => {
    const call = { id: b.id, name: b.name, input: b.input ?? {} };
    if (stop !== 'tool_use') return { ...call, runnable: false, invalid: `not run: turn ended with stop reason ${stop}` };
    if (!schemas.has(b.name)) return { ...call, runnable: false, invalid: `unknown tool "${b.name}"` };
    const reason = validateAgainstSchema(call.input, schemas.get(b.name));
    return reason ? { ...call, runnable: false, invalid: reason } : { ...call, runnable: true };
  });

  if (opts.recordUsage !== false) {
    const promptTokens = u.input + u.cacheRead + u.cacheWrite;
    appendLine(LLM_USAGE_LOG_PATH, {
      ts: new Date().toISOString(),
      provider: 'anthropic',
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
    const r = byId.get(c.id);
    const block = {
      type: 'tool_result',
      tool_use_id: c.id,
      content: r ? (typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '')) : 'Tool was not run.',
    };
    if (!r || r.isError) block.is_error = true;
    return block;
  });
  if (blocks.length) out.push({ role: 'user', content: blocks });
  return out;
}
