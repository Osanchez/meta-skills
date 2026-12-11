/**
 * claude-code.mjs — authoring through the local Claude Code CLI (the default provider).
 *
 * Implements the same contract as `kiro-cli.mjs` so `author.mjs` cannot tell which one it got:
 * `({ messages, responseFormat }, { config, candidateId }) -> OpenAI-shaped response`.
 *
 * Why the CLI rather than an HTTP API:
 *
 *  1. **No output cap.** A full SKILL.md fits in one response.
 *  2. **Real cost, not estimated cost.** `claude -p --output-format json` returns `total_cost_usd`,
 *     so spend is measured rather than derived from a rates table.
 *  3. **One inference path, no credential.** The bench harness already shells out to `claude -p`,
 *     and the CLI uses the developer's own login.
 *
 * SAFETY: this runs against the real repository, not a throwaway worktree like the bench harness.
 * So it is constrained to pure text generation — no tools, bounded turns. A drafting step that can
 * edit files is a different and much larger change than a provider swap.
 */

import { runCli } from './cli-run.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { assertEgressSafe } from './egress-guard.mjs';
import { repoAccessPromptBlock } from './repo-access.mjs';
import { parseClaudeUsage } from './skill-eval-log.mjs';
import { appendLine } from './store.mjs';
import { LLM_USAGE_LOG_PATH } from './paths.mjs';
import { buildPrompt, extractJsonObject } from './llm-json.mjs';
import { requestTimeoutMs, parseStreamResult, claudeEventToProgress } from './providers/progress.mjs';

// Re-exported so existing importers keep working until this file is removed.
export { buildPrompt, extractJsonObject, requestTimeoutMs, parseStreamResult, claudeEventToProgress };

/** Tools are refused explicitly rather than by omission: `claude -p` grants its default set
 *  otherwise, and authoring must not be able to touch the repo it is describing. */
const NO_TOOLS = ['Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'Task', 'WebFetch', 'WebSearch', 'NotebookEdit'];
// The mutating/exfiltrating subset — refused even when repo READ access is on. Read/Glob/Grep are
// dropped from the refusal list only when the caller passes repos to read, and never Bash (which
// could write or run anything) or the network tools.
const NO_TOOLS_WITH_READ = ['Bash', 'Edit', 'Write', 'Task', 'WebFetch', 'WebSearch', 'NotebookEdit'];

/**
 * Build the `claude -p` argv. Extracted and exported so the exact tool/permission posture is unit-
 * testable without spawning the CLI — the security-relevant part of this module.
 *
 * With `repoDirs`, the read-only tools are allowed and each repo is added with `--add-dir` (the CLI
 * refuses tool access to a path outside the cwd without it). Bash stays refused, so "read access"
 * cannot become "run access". Without `repoDirs`, the posture is exactly as before: every tool off.
 */
export function buildClaudeArgs({ composed, wantsJson, model, effort, repoDirs = [] } = {}) {
  const canRead = repoDirs.length > 0;
  const args = [
    '-p', composed,
    // stream-json, not json: one event per line WHILE the turn runs, so the review page can show
    // what the agent is doing. The final `result` event carries exactly what `json` used to (result
    // text, cost, usage, modelUsage). The CLI refuses stream-json under -p without --verbose.
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--disallowed-tools', ...(canRead ? NO_TOOLS_WITH_READ : NO_TOOLS),
  ];
  if (canRead) {
    args.push('--allowed-tools', 'Read', 'Glob', 'Grep');
    for (const dir of repoDirs) args.push('--add-dir', dir.path ?? dir);
  }
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

/**
 * Resolve the CLI. `claude` is typically installed under ~/.local/bin, which is NOT on PATH for a
 * systemd user unit — the same trap the service already hit with nvm's node shim. So look in the
 * usual places and fail with something actionable rather than a bare ENOENT.
 */
export function resolveClaudeBinary(env = process.env) {
  if (env.METASKILLS_CLAUDE_BIN) return env.METASKILLS_CLAUDE_BIN;
  const candidates = [
    join(homedir(), '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ];
  for (const p of candidates) if (existsSync(p)) return p;
  return 'claude'; // fall back to PATH; the error below explains what to do if that fails
}

export class ClaudeCodeError extends Error {}

/**
 * The CLI has no `response_format: json_object`. Asking for JSON is therefore a prompt instruction,
 * and the model may still wrap it in prose or a fence — so the caller's parse must be given the
 * best candidate rather than the raw stdout.
 */
/** The model the CLI actually used, from `modelUsage`'s keys. Suffixes like "[1m]" mark the
 *  context variant, not a different model, so they are stripped for costing. Null when the CLI
 *  reported nothing — never the literal "default", which would look like a model name. */
export function resolvedModelOf(parsed) {
  const keys = Object.keys(parsed?.modelUsage || {});
  if (!keys.length) return null;
  // More than one model in a turn (a subagent on another tier) — the costliest is the one that
  // characterises the call; report it rather than picking arbitrarily.
  const best = keys.sort((a, b) =>
    (parsed.modelUsage[b]?.costUSD ?? 0) - (parsed.modelUsage[a]?.costUSD ?? 0))[0];
  return best.replace(/\[[^\]]*\]$/, '') || null;
}

/**
 * One authoring call. Returns an OpenAI-shaped response so `extractMessageContent`,
 * the `finish_reason` check and the usage read in `author.mjs` all keep working unchanged.
 */
export async function chatCompletion({ messages, responseFormat }, opts = {}) {
  const config = opts.config ?? {};
  // json_schema is treated like json_object: the CLI has no schema support, so it keeps the prompt + extractJsonObject path.
  const wantsJson = responseFormat?.type === 'json_object' || responseFormat?.type === 'json_schema';
  const { system, prompt } = buildPrompt(messages);

  // THE guard: no credential-shaped string may reach an inference endpoint, whatever the transport.
  assertEgressSafe(`${system}\n${prompt}`);

  const bin = opts.binary ?? resolveClaudeBinary();
  // The system message is PREPENDED to the prompt rather than passed via --append-system-prompt.
  // That flag appends to Claude Code's own (large, agentic) system prompt, and the authoring schema
  // contract then competes with it: a live run asked for {kind, rationale, files[]} and got back
  // {name, description, skillMd, assets, files} — the model drifted to a shape of its own. Putting
  // the contract in the prompt itself is what kiro-cli.mjs already does.
  // Repo READ access (opts.repoDirs) is passed only by the authoring path, and only for the local
  // CLI harnesses — so summaries, atlas, and every other caller keep the tools-off posture. The
  // block tells the model WHERE the repos are; the --add-dir args below grant the tools to reach
  // them. See lib/repo-access.mjs for why this bypasses the prompt-body egress guard by design.
  const repoDirs = Array.isArray(opts.repoDirs) ? opts.repoDirs : [];
  const repoBlock = repoDirs.length ? repoAccessPromptBlock(repoDirs) : '';
  const composed = [
    system,
    wantsJson ? 'Respond with a single JSON object matching the shape above, and nothing else. No prose, no code fence.' : '',
    repoBlock,
    prompt,
  ].filter(Boolean).join('\n\n');

  // Per-harness settings: a Kiro model id must never reach `claude --model`.
  const { harnessSettings } = await import('./harness.mjs');
  const hs = harnessSettings(config, 'claude-code');
  const args = buildClaudeArgs({ composed, wantsJson, model: hs.model, effort: hs.effort, repoDirs });

  let stdout;
  const startedAt = Date.now();
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  try {
    ({ stdout } = await runCli(bin, args, {
      // Reading a worktree is an agentic loop, not one completion, so it needs longer than the
      // transcript-only default — and there is no --max-turns on this CLI, so the wall-clock
      // timeout IS the bound. A run that never reads still finishes well inside this.
      timeoutMs: requestTimeoutMs(config, repoDirs),
      onStdoutLine: onProgress
        ? (line) => {
          let evt;
          try { evt = JSON.parse(line); } catch { return; }
          for (const p of claudeEventToProgress(evt)) onProgress(p);
        }
        : undefined,
    }));
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new ClaudeCodeError(
        `Claude Code CLI not found (tried "${bin}"). Authoring runs through the local CLI. `
        + 'Install it, or set METASKILLS_CLAUDE_BIN to its full path in the meta-skills .env, '
        + 'because a systemd user service does not get your shell PATH.',
      );
    }
    // A timeout names itself; stderr from a killed process is usually empty or a partial line.
    const detail = (err.timedOut ? err.message : (err.stderr || err.message || '')).toString().slice(0, 400);
    throw new ClaudeCodeError(`Claude Code CLI failed: ${detail}`);
  }

  const parsed = parseStreamResult(stdout);
  if (!parsed) {
    throw new ClaudeCodeError('Claude Code CLI returned output that is not JSON, so the result and its cost cannot be read.');
  }

  const content = typeof parsed.result === 'string' ? parsed.result : '';
  const usage = parseClaudeUsage(parsed);

  // Same log kiro-cli.mjs writes, so the spend meter, the budget and the period filters work for
  // either provider. `costUsd` here is REPORTED by the CLI rather than derived from a rates
  // table, so it is recorded as such — a real number must not be mistaken for an estimate.
  appendLine(LLM_USAGE_LOG_PATH, {
    ts: new Date().toISOString(),
    provider: 'claude-code',
    // `parsed.model` does not exist — verified against a real `claude -p --output-format json`
    // response, whose top-level keys carry no `model`. The resolved model is a KEY of `modelUsage`
    // (e.g. "claude-opus-5[1m]"). Reading it is why rows no longer log the string "default", which
    // was never a model: it was the config sentinel for "let the CLI choose", and it made real
    // measured spend unattributable.
    model: hs.model || resolvedModelOf(parsed) || null,
    resolvedModel: resolvedModelOf(parsed),
    usage: usage
      ? { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.total }
      : null,
    costUsdReported: usage?.costUsd ?? null,
    // The CLI reports no OpenAI-style finish_reason. `is_error` is what it does report, and an
    // errored turn is not the same as a truncated one — mapping it to "length" would invent a cause.
    finishReason: parsed.is_error ? 'error' : 'stop',
    durationMs: Date.now() - startedAt,
    candidateId: opts.candidateId || null,
  });

  if (parsed.is_error) {
    throw new ClaudeCodeError(`Claude Code reported an error for this turn: ${String(content).slice(0, 300)}`);
  }

  return {
    choices: [{
      message: { role: 'assistant', content: wantsJson ? extractJsonObject(content) : content },
      // No cap to hit, so a completed turn is `stop`. author.mjs still checks this, and keeping the
      // field means the truncation guard stays live if a future limit appears.
      finish_reason: 'stop',
    }],
    usage: usage
      ? { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.total }
      : undefined,
    model: parsed.model ?? null,
    _provider: 'claude-code',
  };
}
