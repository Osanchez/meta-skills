#!/usr/bin/env node
/**
 * run.mjs — one Tier-3 agent trial as a child process (spec 3a, option C).
 *
 *   node bench/agent/run.mjs --provider anthropic --model claude-sonnet-5-5 --effort medium \
 *        --cwd <worktree> --skills-dir <dir> [--add-dir <dir>]... [prompt-file]
 *
 * The prompt comes from the file argument, or stdin when there is none. stdout is Claude-Code-compatible
 * stream-json, one event per line (system init, assistant, user tool_result, final result with
 * `ms_agent`), so transcriptFromStream / commandsFromSteps / skillCallsFromSteps / resultFromStream
 * read it unchanged. Exit code: 0 when the loop finished (even with is_error), 1 on an auth/no-key
 * failure or while the program on this Mac is selected, 2 on bad usage.
 *
 * The provider key lives only in THIS process. Tool processes get the sandbox's allowlisted env.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { LOOP_VERSION, repoContextBlock, runLoop, skillsIndexBlock } from './loop.mjs';
import { createTools } from './tools.mjs';
import { BLOCKED_MESSAGES, resolveRunner } from '../../lib/providers/runner.mjs';

/** One field from SKILL.md frontmatter; handles plain and `|` / `>` block scalars. */
export function skillDescription(content = '') {
  const fm = (String(content).match(/^---\r?\n([\s\S]*?)\r?\n---/) || [null, ''])[1];
  const m = fm.match(/^description:[ \t]*(\|[-+]?|>[-+]?)?[ \t]*(.*)$/m);
  if (!m) return '';
  if (!m[1]) return m[2].trim().replace(/^["']|["']$/g, '');
  const lines = [];
  for (const line of fm.slice(fm.indexOf(m[0]) + m[0].length).split(/\r?\n/)) {
    if (line.trim() === '') { lines.push(''); continue; }
    if (!/^[ \t]/.test(line)) break;
    lines.push(line.trim());
  }
  return lines.join(' ').trim();
}

export function readSkillsIndex(skillsDir) {
  if (!skillsDir || !existsSync(skillsDir)) return [];
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && existsSync(join(skillsDir, e.name, 'SKILL.md')))
    .map((e) => ({ name: e.name, description: skillDescription(readFileSync(join(skillsDir, e.name, 'SKILL.md'), 'utf8')) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** Exit code of a trial refused because the uid sandbox cannot be entered. */
export const SANDBOX_EXIT = 3;

const KEY_ENV = { anthropic: 'ANTHROPIC_API_KEY', api: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', openrouter: 'OPENROUTER_API_KEY' };

function readStdin() {
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

async function main(argv, env) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      provider: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
      cwd: { type: 'string' }, 'skills-dir': { type: 'string' }, 'add-dir': { type: 'string', multiple: true },
      'max-turns': { type: 'string' }, 'max-wall-ms': { type: 'string' },
    },
  });
  const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
  if (!values.provider || !values.cwd) {
    process.stderr.write('usage: run.mjs --provider X --model Y --effort Z --cwd DIR --skills-dir DIR [--add-dir DIR]... [prompt-file]\n');
    return 2;
  }
  const task = (positionals[0] ? readFileSync(positionals[0], 'utf8') : readStdin()).trim();
  if (!task) { process.stderr.write('empty prompt\n'); return 2; }

  const provider = values.provider;
  const keyEnv = KEY_ENV[provider];
  if (!keyEnv) { process.stderr.write(`unknown provider "${provider}"\n`); return 2; }

  // A config that cannot load must not silently weaken a container to 'basic': the mode default is
  // derived from the env alone in that case.
  let config = {};
  try { config = (await import('../../lib/config.mjs')).getConfig(); } catch {
    try { config = { evaluation: { sandbox: (await import('../../lib/config.mjs')).defaultSandboxMode(env) } }; } catch { /* run on defaults */ }
  }
  // Once, here, before any model call: with the program on this Mac selected, nothing may reach an API.
  const runner = resolveRunner('agent', config);
  if (runner.kind === 'blocked') { process.stderr.write(`${BLOCKED_MESSAGES[runner.reason]}\n`); return 1; }

  const cwd = resolve(values.cwd);
  const addDirs = (values['add-dir'] ?? []).map((d) => resolve(d));
  const skillsDir = values['skills-dir'] ? resolve(values['skills-dir']) : null;

  if (!env[keyEnv]) {
    out({ type: 'system', subtype: 'init', model: values.model ?? null, cwd, tools: [] });
    out({
      type: 'result', subtype: 'error_auth', is_error: true,
      result: `Failed to authenticate: ${keyEnv} is not set (no API key for provider "${provider}").`,
      num_turns: 0, total_cost_usd: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {}, ms_agent: { loopVersion: LOOP_VERSION, provider, model: values.model ?? null, stopReason: 'auth', sandbox: 'basic' },
    });
    return 1;
  }

  const tools = createTools({ worktree: cwd, addDirs, skillsDir, config, parentEnv: env, home: env.HOME });
  // uid mode fails closed: refuse before any model call (and spend) if the uid switch does not work.
  const gate = tools.sandbox.check();
  if (!gate.ok) {
    out({ type: 'system', subtype: 'init', model: values.model ?? null, cwd, tools: [] });
    out({
      type: 'result', subtype: 'error_sandbox', is_error: true, result: gate.error,
      num_turns: 0, total_cost_usd: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {}, ms_agent: { loopVersion: LOOP_VERSION, provider, model: values.model ?? null, stopReason: 'sandbox', sandbox: tools.sandbox.mode },
    });
    return SANDBOX_EXIT;
  }
  // The Write/Edit tools run in this process (server uid, umask 077); in uid mode what they create must
  // stay readable by the agent uid that runs Bash, which shares this process's gid.
  if (tools.sandbox.mode === 'uid') process.umask(0o007);
  const systemExtra = `${repoContextBlock({ cwd, addDirs })}\n\n${skillsIndexBlock(readSkillsIndex(skillsDir))}`;
  const budgets = {};
  if (values['max-turns']) budgets.maxTurns = Number(values['max-turns']);
  if (values['max-wall-ms']) budgets.maxWallMs = Number(values['max-wall-ms']);

  const result = await runLoop({
    task, systemExtra, tools: tools.definitions, provider, model: values.model, effort: values.effort, budgets,
    emit: out, toolExec: (c) => tools.execute(c), config, sandbox: () => tools.sandbox.mode, cwd,
  });
  for (const w of tools.sandbox.warnings) process.stderr.write(`warning: ${w}\n`);
  return result.subtype === 'error_error' && /Failed to authenticate/.test(result.result) ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('bench/agent/run.mjs')) {
  main(process.argv.slice(2), process.env).then((code) => { process.exitCode = code; }, (e) => {
    process.stderr.write(`${e?.stack ?? e}\n`);
    process.exitCode = 2;
  });
}

export { main };
