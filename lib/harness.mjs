/**
 * harness.mjs — the authoring harnesses and what each one can actually be configured with.
 *
 * Two engines can draft a skill, and they do NOT share a vocabulary: a Kiro model id means nothing
 * to `claude --model`, and the reverse. So model and effort are stored PER HARNESS.
 *
 * Model discovery differs too, and that is reported rather than papered over:
 *
 *   kiro-cli     DYNAMIC  `chat --list-models --format json` — a real catalog with credit
 *                         multipliers and context windows. Nineteen models across Claude, GPT,
 *                         DeepSeek, MiniMax, GLM and Qwen families.
 *   claude-code  STATIC   the CLI has NO listing command (checked against 2.1.239). `--model` takes
 *                         an alias or a full id, so the options below are the documented aliases and
 *                         the field stays free-text. Presenting a hardcoded list as if it were
 *                         discovered would be a guess wearing the costume of a fact.
 */

import { spawnSync, execFile } from 'node:child_process';
import { createReadStream, realpathSync, statSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveClaudeBinary } from './claude-code.mjs';
import { resolveKiroBinary } from './kiro-cli.mjs';

/** Claude Code and Kiro share this effort scale. */
const CLI_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Aliases `claude --model` documents. Free-text is still accepted — a full id like
 * `claude-fable-5` works and new aliases appear without this file changing.
 */
const CLAUDE_ALIASES = ['', 'fable', 'opus', 'sonnet', 'haiku'];

/** The Anthropic API has a short, fixed model list, so it is static here rather than fetched. */
export const API_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', group: 'Claude Opus', hint: 'claude-opus-5-5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', group: 'Claude Sonnet', hint: 'claude-sonnet-5-5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', group: 'Claude Haiku', hint: 'claude-haiku-5-5' },
];

export const HARNESSES = {
  api: {
    id: 'api',
    label: 'Anthropic API',
    needsToken: true,
    modelSource: 'static',
    efforts: CLI_EFFORTS,
    help: 'Calls the Anthropic API directly with the key in ANTHROPIC_API_KEY. This is the default for '
      + 'drafting, Auto-fix, chat and summaries. Cost is computed from the rates in the config and '
      + 'logged per call. It cannot read your repos while drafting; pick Claude Code for that. Individual '
      + 'jobs can use a cheaper model through authoring.models in the config.',
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code (local CLI)',
    needsToken: false,
    modelSource: 'dynamic',
    efforts: CLI_EFFORTS,
    help: 'Runs the claude CLI on this machine, the same way the benchmarks do. It needs no token, has no '
      + 'output limit, and reports the real dollar cost of each call.',
  },
  'kiro-cli': {
    id: 'kiro-cli',
    label: 'Kiro (local CLI)',
    needsToken: false,
    modelSource: 'dynamic',
    efforts: CLI_EFFORTS,
    help: 'Runs kiro-cli on this machine. It offers models from several families (Claude, GPT, DeepSeek, '
      + 'MiniMax, GLM, Qwen), so you can evaluate a skill with a different family than the one that wrote'
      + ' it. Kiro bills in credits, so its spend shows in credits with no dollar figure.',
  },
};

export const HARNESS_IDS = Object.keys(HARNESSES);

const MODEL_TTL_MS = 10 * 60 * 1000;
let kiroCache = null;

/** Run a CLI without blocking the hub. Resolves { ok, stdout, stderr, error }. */
function run(binary, args, { timeout = 30_000 } = {}) {
  return new Promise((done) => {
    execFile(binary, args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout = '', stderr = '') => {
      done({ ok: !err, stdout: String(stdout), stderr: String(stderr), error: err ? err.message : null });
    });
  });
}

/** The family a model id belongs to, for grouping a long list in the picker. */
export function modelFamily(id) {
  const s = String(id).toLowerCase();
  if (s === 'auto') return 'Automatic';
  if (s.startsWith('claude')) return 'Claude';
  if (s.startsWith('gpt') || s.startsWith('o')) return 'GPT';
  return 'Other';
}

/**
 * Kiro's live catalog, from `kiro-cli chat --list-models`. Kept for ten minutes (it shells out, and
 * Settings asks on every load); `fresh` re-asks now. A failure returns `{ models: [], error }` so
 * the page stays usable and says why the list is empty.
 */
export async function kiroModels({ binary, fresh = false, now = Date.now() } = {}) {
  if (kiroCache && !fresh && now - kiroCache.at < MODEL_TTL_MS) return kiroCache;
  const r = await run(binary ?? resolveKiroBinary(), ['chat', '--list-models', '--format', 'json']);
  try {
    if (!r.ok) throw new Error(r.error || 'kiro-cli failed');
    const parsed = JSON.parse(r.stdout);
    kiroCache = {
      at: now,
      models: (parsed.models || []).map((m) => ({
        id: m.model_id,
        label: m.model_name,
        group: modelFamily(m.model_id),
        description: m.description ?? null,
        // Kiro prices in credits with no published $/credit rate, so the multiplier is the only
        // relative cost signal available. Surfaced as-is; it is not a dollar figure.
        rateMultiplier: m.rate_multiplier ?? null,
        contextWindow: m.context_window_tokens ?? null,
      })),
      defaultModel: parsed.default_model ?? null,
      error: null,
    };
  } catch (err) {
    kiroCache = { at: now, models: [], defaultModel: null, error: err.message };
  }
  return kiroCache;
}

const CLAUDE_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
// The whole dash-separated id; claudeModelsFromIds decides which shapes are real models.
const CLAUDE_ID_RE = /claude-(?:fable|opus|sonnet|haiku)(?:-\d+)+/g;

/** "claude-opus-5-5" -> "Claude Opus 5.5". */
export function claudeModelLabel(id) {
  const m = String(id).match(/^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/);
  if (!m) return id;
  return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] !== undefined ? `.${m[3]}` : ''}`;
}

/**
 * Turn model ids found in the Claude Code CLI into a picker list: one entry per model version,
 * newest first within each family. Dated snapshot ids and pre-4 models are dropped, and so is a
 * bare `claude-opus-4` when `claude-opus-4-0` names the same model. `counts` is how often each id
 * appears, so a stray string mentioned once is not offered as a model.
 */
export function claudeModelsFromIds(counts) {
  const ids = new Set();
  for (const [id, n] of counts) {
    // major[-minor] only: a minor is one or two digits, and anything with an 8-digit date is a
    // pinned snapshot of a version already listed.
    const m = id.match(/^claude-(fable|opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?$/);
    if (!m || Number(m[2]) < 4 || n < 3) continue;
    ids.add(id);
  }
  for (const id of [...ids]) if (ids.has(`${id}-0`)) ids.delete(id);
  const parse = (id) => { const [, fam, maj, min] = id.match(/^claude-(\w+)-(\d+)(?:-(\d+))?$/); return { fam, maj: Number(maj), min: Number(min ?? 0) }; };
  return [...ids]
    .sort((a, b) => {
      const x = parse(a); const y = parse(b);
      return CLAUDE_FAMILIES.indexOf(x.fam) - CLAUDE_FAMILIES.indexOf(y.fam) || y.maj - x.maj || y.min - x.min;
    })
    .map((id) => ({ id, label: claudeModelLabel(id), group: `Claude ${parse(id).fam[0].toUpperCase()}${parse(id).fam.slice(1)}` }));
}

/** Count every Claude model id in a file, reading it in chunks so a large binary never blocks. */
async function scanModelIds(path) {
  const counts = new Map();
  let carry = '';
  for await (const chunk of createReadStream(path, { encoding: 'latin1', highWaterMark: 4 * 1024 * 1024 })) {
    const text = carry + chunk;
    for (const m of text.matchAll(CLAUDE_ID_RE)) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
    // Keep the tail so an id split across two chunks is still seen (and not counted twice: the
    // regex only re-matches it if it was cut, since a whole id ends before the tail starts).
    carry = text.slice(-48);
  }
  return counts;
}

let claudeCache = null;

/**
 * The Claude models this machine can pick, as full ids rather than aliases (an alias always means
 * "the latest", so it hides which version a run used). Two sources, best first:
 *
 *   api   ANTHROPIC_API_KEY is set: Anthropic's own model list.
 *   cli   otherwise, the model ids the installed Claude Code CLI itself knows. It has no listing
 *         command, but its binary carries the ids it accepts, so this list follows CLI updates.
 *
 * The CLI scan runs once per installed CLI build and is kept on disk in `cacheDir`.
 */
export async function claudeModels({ binary, fresh = false, env = process.env, cacheDir = null, now = Date.now() } = {}) {
  if (claudeCache && !fresh && now - claudeCache.at < MODEL_TTL_MS) return claudeCache;
  if (env.ANTHROPIC_API_KEY) {
    try {
      const res = await fetch('https://api.anthropic.com/v1/models?limit=100', {
        headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const models = (body.data || []).map((m) => ({ id: m.id, label: m.display_name || m.id, group: modelFamily(m.id) === 'Claude' ? `Claude ${String(m.id).split('-')[1] ?? ''}`.replace(/ (\w)/, (x) => x.toUpperCase()) : 'Other' }));
      claudeCache = { at: now, models, source: 'api', error: null };
      return claudeCache;
    } catch (err) {
      // Fall through to the CLI scan; the API failure is reported beside it.
      claudeCache = { at: now, models: [], source: 'api', error: `Anthropic model list: ${err.message}` };
    }
  }
  const apiError = claudeCache?.source === 'api' ? claudeCache.error : null;
  try {
    let bin = binary ?? resolveClaudeBinary();
    if (!bin.includes('/')) {
      const which = await run('which', [bin], { timeout: 5_000 });
      bin = which.stdout.trim() || bin;
    }
    const real = realpathSync(bin);
    const st = statSync(real);
    const key = `${real}:${st.size}:${Math.round(st.mtimeMs)}`;
    const cacheFile = cacheDir ? join(cacheDir, 'claude-models.json') : null;
    let models = null;
    if (cacheFile && existsSync(cacheFile) && !fresh) {
      try { const c = JSON.parse(readFileSync(cacheFile, 'utf8')); if (c.key === key) models = c.models; } catch { /* rescan */ }
    }
    if (!models) {
      models = claudeModelsFromIds(await scanModelIds(real));
      if (cacheFile) { mkdirSync(cacheDir, { recursive: true }); writeFileSync(cacheFile, JSON.stringify({ key, models }) + '\n'); }
    }
    claudeCache = { at: now, models, source: 'cli', error: apiError };
  } catch (err) {
    claudeCache = { at: now, models: [], source: 'cli', error: [apiError, `could not read the Claude Code CLI: ${err.message}`].filter(Boolean).join('; ') };
  }
  return claudeCache;
}

const effortCache = new Map();

/**
 * The effort levels a CLI accepts, read from its own --help ("(low, medium, high, xhigh, max)"),
 * so a new level shows up without a code change. Falls back to the known scale.
 */
export async function cliEfforts(id, { binary, fresh = false } = {}) {
  if (effortCache.has(id) && !fresh) return effortCache.get(id);
  const bin = binary ?? (id === 'claude-code' ? resolveClaudeBinary() : resolveKiroBinary());
  const r = await run(bin, id === 'claude-code' ? ['--help'] : ['chat', '--help'], { timeout: 15_000 });
  const m = r.stdout.replace(/\s+/g, ' ').match(/--effort <[^>]+>[^(]*\((?:e\.g\.\s*)?([a-z, ]+)\)/i);
  const list = m ? m[1].split(',').map((x) => x.trim()).filter((x) => /^[a-z]+$/.test(x)) : [];
  const out = list.length ? list : CLI_EFFORTS;
  effortCache.set(id, out);
  return out;
}

/** Forget every cached model and effort list, so the next read asks the CLIs again. */
export function resetModelCaches() {
  kiroCache = null;
  claudeCache = null;
  effortCache.clear();
}

/** Whether the harness's binary is actually present — a dropdown for an uninstalled CLI is a trap. */
export function harnessAvailable(id) {
  // The API has no binary to look for; whether the key is set is reported by /api/health.
  if (id === 'api') return true;
  try {
    const bin = id === 'claude-code' ? resolveClaudeBinary()
      : id === 'kiro-cli' ? resolveKiroBinary()
        : null;
    if (!bin) return false;
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15_000 });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

/** The per-harness model/effort a config selects, with the ACTIVE harness resolved. */
export function harnessSettings(config, id = config?.authoring?.provider ?? 'api') {
  const per = config?.authoring?.byHarness?.[id] ?? {};
  return { id, model: per.model ?? '', effort: per.effort ?? '' };
}
