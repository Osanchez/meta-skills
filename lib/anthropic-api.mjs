/**
 * anthropic-api.mjs — authoring through the Anthropic API (the `api` provider).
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

import { assertEgressSafe } from './egress-guard.mjs';
import { extractJsonObject } from './claude-code.mjs';
import { appendLine } from './store.mjs';
import { LLM_USAGE_LOG_PATH } from './paths.mjs';
import { assertWithinBudget } from './usage.mjs';

export const DEFAULT_MODEL = 'claude-opus-5-5';
export const DEFAULT_EFFORT = 'medium';
export const DEFAULT_MAX_TOKENS = 32000;
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Models the skill guide lists for server-side fallbacks. Haiku 5.5 has none and must not be sent the parameter. */
export const FALLBACK_MODELS = ['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Typed provider error. `code`: 'refusal' | 'no-key' | 'bad-request'. */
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
