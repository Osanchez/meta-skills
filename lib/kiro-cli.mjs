/**
 * kiro-cli.mjs — authoring through the local Kiro CLI.
 *
 * The second provider, behind the same contract as `claude-code.mjs`:
 * `({ messages, responseFormat }, { config, candidateId }) -> OpenAI-shaped response`.
 *
 * Why it is worth having: it is a genuinely different model family. The steering rule says a skill
 * should be EVALUATED by a different family than authored it — "scoring a skill with the family
 * that wrote it measures agreement, not usefulness". Authoring here is ONE way to get that
 * separation (author with Kiro, evaluate with Claude).
 *
 * Note what this module does NOT do: it is the AUTHORING provider only. Choosing it does not change
 * which engine runs an evaluation — that is `--harness`, backed by bench/lib/eval-harness.mjs, which
 * has its own kiro-cli adapter. This comment previously claimed the provider switch gave you
 * evaluation separation on its own; it never did, and the evaluator was hardcoded to `claude`.
 *
 * Three things about this CLI that shape the implementation, all established by running it rather
 * than from documentation:
 *
 *  1. **Output is ANSI-coloured plain text**, not JSON. `--format` exists but only applies to
 *     `--list-models` / `--list-sessions`, never to the chat response. So the reply is scraped:
 *     escape codes stripped, then the JSON object extracted from a markdown fence.
 *  2. **It reports CREDITS, not tokens or dollars.** The footer reads `▸ Credits: 0.04 • Time: 2s`.
 *     Kiro publishes no $/credit rate and its local session store records token counts as zeros, so
 *     no dollar cost and no token count can be derived. They are recorded as `null` — NOT as 0.
 *     A zero cost would read as free, which is a claim; unknown is the truth.
 *  3. **`--no-interactive` plus `--trust-tools=` is the safety posture.** Authoring runs against the
 *     real repository, so it must not edit anything. Trusting no tools means any tool use would
 *     need confirmation, and non-interactive mode has nobody to confirm it.
 */

import { runCli } from './cli-run.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { assertEgressSafe } from './egress-guard.mjs';
import { repoAccessPromptBlock } from './repo-access.mjs';
import { extractJsonObject, buildPrompt } from './claude-code.mjs';
import { appendLine } from './store.mjs';
import { LLM_USAGE_LOG_PATH } from './paths.mjs';

export class KiroCliError extends Error {}

/**
 * Resolve the CLI. Note this is `kiro-cli`, NOT `kiro` — the latter is the IDE binary and takes
 * VS Code-style flags (`--diff`, `--goto`), with no agent mode at all. Picking the wrong one gives
 * a baffling failure, so the two are never conflated here.
 */
export function resolveKiroBinary(env = process.env) {
  if (env.METASKILLS_KIRO_BIN) return env.METASKILLS_KIRO_BIN;
  const candidates = [
    join(homedir(), '.local', 'bin', 'kiro-cli'),
    '/usr/local/bin/kiro-cli',
    '/opt/homebrew/bin/kiro-cli',
  ];
  for (const p of candidates) if (existsSync(p)) return p;
  return 'kiro-cli';
}

/** Terminal colour codes, cursor moves and the like. Left in place they corrupt any JSON parse. */
export function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/\[[0-9;?]*[A-Za-z]/g, '').replace(/\][^]*/g, '');
}

/**
 * Pull the credit figure out of the footer (`▸ Credits: 0.04 • Time: 2s`).
 * Returns null when absent — the footer is a UI affordance, not a documented contract, so its
 * disappearance must read as "unknown", never as zero spend.
 */
export function parseCredits(text) {
  const m = stripAnsi(text).match(/Credits:\s*([0-9]*\.?[0-9]+)/i);
  return m ? Number(m[1]) : null;
}

export async function chatCompletion({ messages, responseFormat }, opts = {}) {
  const config = opts.config ?? {};
  // json_schema is treated like json_object: the CLI has no schema support, so it keeps the prompt + extractJsonObject path.
  const wantsJson = responseFormat?.type === 'json_object' || responseFormat?.type === 'json_schema';
  const { system, prompt } = buildPrompt(messages);

  // The same guard as every other provider. Transport changes; the guarantee does not.
  assertEgressSafe(`${system}\n${prompt}`);

  // There is no separate system-prompt flag on `kiro-cli chat`, so the system message is prepended
  // to the prompt. Stated rather than hidden: the model sees it as user text, not as a system role.
  // Repo READ access: authoring passes opts.repoDirs for the local harnesses only. Kiro's fs_read
  // reads absolute paths, so it needs no --add-dir equivalent; it just needs to be TRUSTED for that
  // one tool and told where to look. fs_write is never trusted — read access must not become write.
  const repoDirs = Array.isArray(opts.repoDirs) ? opts.repoDirs : [];
  const parts = [];
  if (system) parts.push(system);
  if (wantsJson) parts.push('Reply with a single JSON object and nothing else. No prose.');
  if (repoDirs.length) parts.push(repoAccessPromptBlock(repoDirs));
  parts.push(prompt);

  const bin = opts.binary ?? resolveKiroBinary();
  const args = [
    'chat',
    '--no-interactive',
    // Trust ONLY fs_read when reading repos, nothing otherwise. Authoring must never be able to
    // write to the repo it is describing, so fs_write and shell tools stay untrusted either way.
    repoDirs.length ? '--trust-tools=fs_read' : '--trust-tools=',
    // Never wrap: auto-detection would fold long lines at the terminal width and corrupt the JSON.
    '-w', 'never',
  ];
  const { harnessSettings } = await import('./harness.mjs');
  const hs = harnessSettings(config, 'kiro-cli');
  if (hs.model) args.push('--model', hs.model);
  if (hs.effort) args.push('--effort', hs.effort);
  args.push(parts.join('\n\n'));

  let stdout;
  let stderr = '';
  const startedAt = Date.now();
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  try {
    // Both streams are captured because they carry DIFFERENT things: the reply is on stdout, the
    // credits footer is on stderr. Verified by running the CLI with the streams separated — an
    // earlier version read stdout only and reported spend as null on every call.
    // Kiro has no structured chat output (`--format` only applies to list commands), so the live
    // view is its stdout, line by line, with the colour codes removed.
    ({ stdout, stderr } = await runCli(bin, args, {
      timeoutMs: Math.max((config.authoring?.requestTimeoutSeconds ?? 120), repoDirs.length ? 600 : 0) * 1000,
      onStdoutLine: onProgress
        ? (line) => { const t = stripAnsi(line).trimEnd(); if (t.trim()) onProgress({ kind: 'line', text: t }); }
        : undefined,
    }));
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new KiroCliError(
        `Kiro CLI not found (tried "${bin}"). This needs kiro-cli, not kiro. The plain kiro binary is the IDE `
        + 'and has no agent mode. Install kiro-cli, or set METASKILLS_KIRO_BIN to its full path in '
        + '.env in the meta-skills folder, because a systemd user service does not get your shell PATH.',
      );
    }
    const detail = (err.timedOut ? err.message : (err.stderr || err.message || '')).toString().slice(0, 400);
    throw new KiroCliError(`Kiro CLI failed: ${detail}`);
  }

  const clean = stripAnsi(stdout);
  // Credits are on stderr; stdout is checked too so a future CLI version moving it does not silently
  // turn real spend into "unknown".
  const credits = parseCredits(stderr) ?? parseCredits(stdout);
  // Drop the footer before extracting content, so "Credits: 0.04" cannot end up inside the answer.
  const body = clean.replace(/\n\s*▸[^\n]*\n?/g, '\n').trim();
  const content = wantsJson ? extractJsonObject(body) : body;

  appendLine(LLM_USAGE_LOG_PATH, {
    ts: new Date().toISOString(),
    provider: 'kiro-cli',
    // Null, not "default": the CLI reports no model and "default" is a config sentinel, not a
    // model name. The meter renders null as "model not recorded" rather than inventing one.
    model: hs.model || null,
    resolvedModel: null,
    // Kiro's local session store records token counts as zeros and publishes no $/credit rate, so
    // neither can be derived. Null, never 0 — a zero here would render as "free" in the spend meter.
    usage: null,
    costUsdReported: null,
    creditsUsed: credits,
    finishReason: 'stop',
    durationMs: Date.now() - startedAt,
    candidateId: opts.candidateId || null,
  });

  if (!content) {
    throw new KiroCliError('Kiro CLI returned nothing usable. The reply was empty once formatting was removed.');
  }

  return {
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    // Deliberately no `usage`: author.mjs reads usage.completion_tokens only to enrich a truncation
    // message, and a fabricated token count would be worse than its absence.
    usage: undefined,
    model: hs.model || null,
    _provider: 'kiro-cli',
    _creditsUsed: credits,
  };
}
