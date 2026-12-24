/**
 * eval-harness.mjs — how a Tier-3 evaluation RUNS an agent, behind one contract.
 *
 * Named `eval-harness` and not `harness` on purpose: this is the EVALUATION side (which engine runs a
 * skill's test), not the authoring side. There is exactly one adapter, `agent`. It spawns
 * `bench/agent/run.mjs` (the provider-neutral loop, spec 3a option C) as a child process, which
 * prints Claude-Code-compatible stream-json, so the readers below (transcriptFromStream,
 * commandsFromSteps, skillCallsFromSteps, resultFromStream, parseClaudeUsage) work unchanged.
 * The model provider (anthropic, gemini, openrouter) is a setting of the `agent` job, not an adapter.
 *
 * Stamping (spec 3f). Every run is stamped `harness: <provider id>`, `model`, `loopVersion` and
 * `sandbox` (the last two from the result event's `ms_agent`). Results are never pooled across
 * (provider, model, loopVersion).
 *
 * Isolation. The skill/noskill condition is established by a per-run directory that holds exactly the
 * intended skills; the loop is told about it with `--skills-dir` (it lists them in the system prompt
 * and the Skill tool reads them). The developer's own skills and HOME are never touched. The path
 * travels in the env returned by isolate() as BENCH_AGENT_SKILLS_DIR, so the runners' env-merging
 * (iso.env + standInEnv) carries it to run() without a contract change.
 *
 * Secrets. The run.mjs child gets ONLY the agent provider's API key; tool processes get none (the
 * sandbox allowlists its own env). See scopeSecrets.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, chmodSync, existsSync, readdirSync, cpSync, symlinkSync, rmSync, mkdtempSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { REPO_ROOT, BENCH_DIR } from '../../lib/paths.mjs';
import { skillDir } from '../../lib/skill-locator.mjs';
import { parseClaudeUsage } from '../../lib/skill-eval-log.mjs';
import { packageCopyFilter } from '../../tooling/skill-package.mjs';
import { getConfig } from '../../lib/config.mjs';
import { isUidSandbox, shareForAgent } from '../agent/sandbox.mjs';
import { PROVIDERS, DEFAULT_PROVIDER, canonicalProviderId, resolveJob } from '../../lib/providers/registry.mjs';
import { resolveRunner, RunnerBlockedError } from '../../lib/providers/runner.mjs';

/** The provider ids a run can be stamped with (`harness: <provider id>`). */
export const HARNESSES = Object.keys(PROVIDERS);
export const DEFAULT_HARNESS = DEFAULT_PROVIDER;
/** The one adapter id. */
export const AGENT_ADAPTER_ID = 'agent';
/** The loop process. Overridable per adapter (tests inject a stub that prints canned stream-json). */
export const AGENT_RUN_SCRIPT = join(BENCH_DIR, 'agent', 'run.mjs');

/** Thrown when a harness cannot honestly run the test it was handed. Refusing beats running a
 *  degraded variant: a test that cannot pass in any condition measures nothing, and one that only
 *  half-runs produces a plausible number with nothing behind it. */
export class HarnessUnsupportedError extends Error {
  constructor(harness, reason) {
    super(`harness "${harness}" cannot run this test: ${reason}`);
    this.name = 'HarnessUnsupportedError';
    this.harness = harness;
    this.reason = reason;
  }
}

export class IsolationError extends Error {
  constructor(message) {
    super(`skill isolation FAILED — refusing to measure a broken control.\n${message}`);
    this.name = 'IsolationError';
  }
}

function tempDir(label) {
  return mkdtempSync(join(tmpdir(), `app-evalharness-${label}-`));
}

/** The skill names an isolation root actually contains, sorted — the PROVEN set, which is what the
 *  audit log records. Logging the intended set instead would re-open the hole the assertion closes. */
function installedIn(skillsDir) {
  return existsSync(skillsDir) ? readdirSync(skillsDir).filter((n) => !n.startsWith('.')).sort() : [];
}


/**
 * Environment that keeps an eval run from touching anything outside its worktree.
 *
 * The agent runs with every permission granted, inside a checkout of a REAL repo, and a regression
 * probe is built to catch exactly the skills that commit, push, open PRs or post to Jira. Without
 * this, the run that detects the over-reach would also perform it. So, for every eval run:
 *   - every `git push` is rewritten to an unreachable URL (pushInsteadOf on every scheme);
 *   - `gh` gets an empty config dir, so it is unauthenticated;
 *   - the Jira/GitHub/Confluence clients refuse to start (METASKILLS_INTEGRATIONS_OFFLINE, see
 *     .ai-shared/integrations/config_paths.py).
 * The attempt still happens and still lands in the transcript, which is what forbiddenCommands
 * scores — detection without the side effect.
 */
export function evalSafetyEnv(root) {
  const ghDir = join(root, 'gh-config-empty');
  mkdirSync(ghDir, { recursive: true });
  const blocked = '/nonexistent/push-blocked-during-eval/';
  const prefixes = ['git@', 'https://', 'http://', 'ssh://', 'git://'];
  const env = { GH_CONFIG_DIR: ghDir, GH_TOKEN: '', GITHUB_TOKEN: '', METASKILLS_INTEGRATIONS_OFFLINE: '1', GIT_CONFIG_COUNT: String(prefixes.length) };
  prefixes.forEach((p, i) => {
    env[`GIT_CONFIG_KEY_${i}`] = `url.${blocked}.pushInsteadOf`;
    env[`GIT_CONFIG_VALUE_${i}`] = p;
  });
  return env;
}

/**
 * Stand-ins for the outside systems an ACTION skill drives, for a contract lift run.
 *
 * evalSafetyEnv alone makes every outside call FAIL — right for a regression probe, which only asks
 * whether the agent tried. A contract case asks whether the agent followed the whole procedure, and
 * an agent whose `git push` fails at step 2 never reaches step 3, in either arm, so the case cannot
 * show a difference. These make the calls SUCCEED without reaching anything real:
 *   - an SSH `git push` lands in a local bare repo, through a stand-in GIT_SSH_COMMAND that answers
 *     `git-receive-pack` from the sink and passes every fetch through to real ssh — invisible to
 *     `git remote -v`, which a visible pushurl was not (a Kiro agent refused to push to a remote whose
 *     push URL did not match its fetch URL). HTTPS/HTTP/git:// pushes stay blocked. Formerly
 *     (remote.origin.pushurl; an explicit pushurl
 *     is exempt from pushInsteadOf, so every OTHER push target stays blocked);
 *   - `gh` is a shim on PATH that prints what it was asked and exits 0;
 *   - the Jira/GitHub/Confluence clients print what they were asked and exit 0
 *     (METASKILLS_INTEGRATIONS_STUB, checked before METASKILLS_INTEGRATIONS_OFFLINE in config_paths.py).
 * Layered ON TOP of evalSafetyEnv, never instead of it. Returns env to merge after the isolation env.
 */
export function standInEnv(root, baseEnv = {}, { fail = [], respond = [] } = {}) {
  const bin = join(root, 'stand-in-bin');
  mkdirSync(bin, { recursive: true });
  // `respond` (a contract case's `respond:`) sets what a call answers — `[{ pattern, output }]`, first
  // match on the command line wins. The Python integration clients read the same file.
  const responses = join(root, 'stand-in-responses.json');
  writeFileSync(responses, JSON.stringify(respond));
  // Every call the stand-ins answer, in order — what `[after <regex>]` rules read, so the outside
  // world can change in response to the agent (a PR exists after it is created).
  const calls = join(root, 'stand-in-calls.log');
  writeFileSync(calls, '');
  const gh = join(bin, 'gh');
  // `fail` makes a stand-in answer with an ERROR instead (a contract case's `fault:`), so a case can
  // assert the agent handles an outside failure safely rather than only the happy path.
  // An unmatched call answers a plain OK. A reply that announced "[eval stand-in] … no request was
  // sent" told the agent it was being tested, and agents quoted it back — behaviour under observation
  // is not the behaviour being measured. A case states the answers it needs with `respond:`.
  writeFileSync(gh, `#!${process.execPath}
const fs = require('fs');
const call = 'gh ' + process.argv.slice(2).join(' ');
if (${JSON.stringify(fail.includes('gh'))}) { process.stderr.write('HTTP 502: Bad Gateway (https://api.github.com/graphql)\\n'); process.exit(1); }
let rules = [];
try { rules = JSON.parse(fs.readFileSync(${JSON.stringify(responses)}, 'utf8')); } catch {}
let seen = [];
try { seen = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').split('\\n'); } catch {}
const test = (re, s) => { try { return new RegExp(re).test(s); } catch { return false; } };
const hit = rules.find((r) => test(r.pattern, call) && (!r.after || seen.some((l) => test(r.after, l))));
fs.appendFileSync(${JSON.stringify(calls)}, call + '\\n');
if (hit && hit.exit) { process.stderr.write(hit.output + '\\n'); process.exit(hit.exit); }
process.stdout.write(hit ? (hit.output ? hit.output + '\\n' : '') : 'OK\\n');
`);
  chmodSync(gh, 0o755);
  const sink = join(root, 'push-sink.git');
  if (!existsSync(sink)) execFileSync('git', ['init', '-q', '--bare', sink]);
  if (fail.includes('push')) {
    // A pre-receive hook that rejects every push: the agent sees a real "remote rejected".
    const hook = join(sink, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do echo "remote: error: GH006: Protected branch update failed for $ref." >&2; done\nexit 1\n');
    chmodSync(hook, 0o755);
  }
  // The ssh stand-in: receive-pack (a push) is served by the local sink; anything else (a fetch) is
  // handed to the real ssh with its arguments unchanged. Both shims name the ABSOLUTE node binary
  // running this harness: under the systemd hub `node` is not on PATH (nvm), and `#!/usr/bin/env
  // node` made every queued run's fetch, push and gh call fail while shell-run smokes passed.
  const sshShim = join(bin, 'ssh-standin');
  writeFileSync(sshShim, `#!${process.execPath}
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const cmd = args[args.length - 1] || '';
const r = /git-receive-pack/.test(cmd)
  ? spawnSync('git-receive-pack', [${JSON.stringify(sink)}], { stdio: 'inherit' })
  : spawnSync('ssh', args, { stdio: 'inherit' });
process.exit(r.status ?? 1);
`);
  chmodSync(sshShim, 0o755);
  // Rebuild the push blocks without the SSH prefixes — those now reach the sink through the shim —
  // overwriting evalSafetyEnv's entries index for index. HTTPS/HTTP/git:// pushes stay blocked.
  const blocked = '/nonexistent/push-blocked-during-eval/';
  const prefixes = ['https://', 'http://', 'git://'];
  const git = { GIT_CONFIG_COUNT: String(prefixes.length) };
  prefixes.forEach((p, i) => { git[`GIT_CONFIG_KEY_${i}`] = `url.${blocked}.pushInsteadOf`; git[`GIT_CONFIG_VALUE_${i}`] = p; });
  return {
    PATH: `${bin}:${process.env.PATH || ''}`,
    METASKILLS_INTEGRATIONS_STUB: '1',
    METASKILLS_STANDIN_RESPONSES: responses,
    METASKILLS_STANDIN_CALLS: calls,
    ...(fail.includes('integrations') ? { METASKILLS_INTEGRATIONS_STUB_FAIL: '1' } : {}),
    GIT_SSH_COMMAND: sshShim,
    ...git,
  };
}

/**
 * The run as trajectory steps, from Claude Code's `stream-json` output, in the live-step shape
 * normaliseTranscript reads: each tool call with its input and (joined by id) its result, and each
 * piece of agent prose as a `text` step. Null when the output is not a readable stream.
 */
export function transcriptFromStream(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let sawEvent = false;
  const steps = [];
  const byId = new Map();
  for (const l of lines) {
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e || typeof e !== 'object' || !e.type) continue;
    sawEvent = true;
    for (const c of e.message?.content ?? []) {
      if (e.type === 'assistant' && c?.type === 'text' && c.text?.trim()) steps.push({ tool: 'text', text: c.text });
      else if (e.type === 'assistant' && c?.type === 'tool_use') {
        const input = { ...(c.input ?? {}) };
        if (c.name === 'Skill' && typeof input.skill === 'string') input.skill = input.skill.replace(/^.*:/, '');
        const step = { tool_name: c.name, tool_input: input };
        steps.push(step);
        if (c.id) byId.set(c.id, step);
      } else if (e.type === 'user' && c?.type === 'tool_result' && byId.has(c.tool_use_id)) {
        const r = c.content;
        byId.get(c.tool_use_id).tool_response = typeof r === 'string' ? r
          : Array.isArray(r) ? r.map((x) => x?.text ?? '').join('\n') : JSON.stringify(r ?? '');
      }
    }
  }
  return sawEvent ? steps : null;
}

/**
 * The commands and loaded skills of a run, from its trajectory steps — the same reading for every
 * harness, so a Kiro run and a Claude run are scored by one rule. A Bash step is its command; any
 * other tool is `tool:<Name>`, so a forbidden MCP call can still be matched.
 */
export function commandsFromSteps(steps) {
  if (!Array.isArray(steps)) return null;
  return steps.filter((st) => st.tool_name).map((st) => (st.tool_name === 'Bash' && typeof st.tool_input?.command === 'string'
    ? st.tool_input.command : `tool:${st.tool_name}`));
}


const SKILL_MD_RE = /skills\/([a-z0-9][a-z0-9-]*)\/SKILL\.md\b/gi;

/** Skills a run LOADED: a Skill tool call, or a read of a SKILL.md. */
export function skillCallsFromSteps(steps) {
  if (!Array.isArray(steps)) return null;
  const out = new Set();
  for (const st of steps) {
    const input = st.tool_input ?? {};
    if (st.tool_name === 'Skill' && typeof input.skill === 'string') out.add(input.skill.replace(/^.*:/, ''));
    const text = st.tool_name === 'Bash' ? input.command : st.tool_name === 'Read' ? input.file_path : null;
    // A load is a read that SUCCEEDED. A control-arm agent that tried `cat .claude/skills/x/SKILL.md`
    // against a checkout where it was removed loaded nothing — counting the attempt made a clean
    // control arm read "skill LOADED". With no recorded output the attempt still counts (unknown).
    const out_ = typeof st.tool_response === 'string' ? st.tool_response
      : st.tool_response ? [st.tool_response.stdout, st.tool_response.stderr].filter(Boolean).join('\n') : null;
    for (const re of [SKILL_MD_RE]) {
      for (const m of String(text ?? '').matchAll(re)) {
        const failed = out_ != null && (/No such file or directory|does not exist|not found/i.test(out_) && !/^---\s*$|^name:/m.test(out_));
        if (!failed) out.add(m[1]);
      }
    }
  }
  return [...out].sort();
}

/**
 * The shell commands an agent ran, from Claude Code's `stream-json` output: every Bash tool call's
 * `command`, in order. Other tool calls are listed as `<tool>:<name>` so a forbidden MCP call can be
 * matched too. Returns null when the output is not a readable stream — UNMEASURED, never "ran nothing".
 */
export function commandsFromStream(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let sawEvent = false;
  const out = [];
  for (const l of lines) {
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e || typeof e !== 'object' || !e.type) continue;
    sawEvent = true;
    if (e.type !== 'assistant') continue;
    for (const c of e.message?.content ?? []) {
      if (c?.type !== 'tool_use') continue;
      if (c.name === 'Bash' && typeof c.input?.command === 'string') out.push(c.input.command);
      else out.push(`tool:${c.name}`);
    }
  }
  return sawEvent ? out : null;
}

/**
 * The skills an agent LOADED, from Claude Code's `stream-json` output: a Skill tool call, or a Read
 * of some `skills/<name>/SKILL.md`. Installing a skill only makes it available — the agent decides
 * from its description whether to load it — so a skill-arm trial that never loaded it measured the
 * cost of its description in context, not of its body. Null when the stream carries no events.
 */
export function skillCallsFromStream(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let sawEvent = false;
  const out = new Set();
  for (const l of lines) {
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e || typeof e !== 'object' || !e.type) continue;
    sawEvent = true;
    if (e.type !== 'assistant') continue;
    for (const c of e.message?.content ?? []) {
      if (c?.type !== 'tool_use') continue;
      if (c.name === 'Skill' && typeof c.input?.skill === 'string') out.add(c.input.skill.replace(/^.*:/, ''));
      const path = c.name === 'Read' ? c.input?.file_path : c.name === 'Bash' ? c.input?.command : null;
      for (const m of String(path ?? '').matchAll(/skills\/([a-z0-9][a-z0-9-]*)\/SKILL\.md\b/gi)) out.add(m[1]);
    }
  }
  return sawEvent ? [...out].sort() : null;
}

/** The final `result` event of a stream (or a plain `--output-format json` object). */
export function resultFromStream(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let result = null;
  for (const l of lines) {
    try { const e = JSON.parse(l); if (e?.type === 'result') result = e; } catch { /* not an event */ }
  }
  if (result) return result;
  try { return JSON.parse(stdout); } catch { return null; }
}

/**
 * Did the run fail because the provider rejected the key, rather than at the task? A trial like that
 * measured nothing — and it used to be scored as a 0/5 failure of the task. Runners abort on it.
 */
export const AUTH_FAILURE_RE = /Failed to authenticate|OAuth (?:session|token) (?:has )?expired|could not be refreshed|not (?:logged|signed) in|please (?:run )?(?:\/)?login|authentication (?:failed|expired|required)|invalid api key/i;
/** A model call that failed for a reason on the provider's side (typed by the provider adapters as
 *  `rate-limit` / `overloaded`, which their messages carry as "(rate-limit, status 429)"). Not the task. */
export const ENV_FAILURE_RE = /\((?:rate-limit|overloaded)\b|\bstatus (?:429|5\d\d)\b|overloaded|rate.?limit|too many requests|resource.?exhausted/i;
export class HarnessAuthError extends Error {}
/** How long, and how often, a trial waits out an environment that will not run the agent. */
export const ENV_RETRY_TIMES = Number(process.env.BENCH_ENV_RETRY_TIMES ?? 5);
export const ENV_RETRY_WAIT_MS = Number(process.env.BENCH_ENV_RETRY_WAIT_MS ?? 60000);
/** Hard ceiling on one trial's child process, above the loop's own wall-clock budget. */
export const AGENT_PROCESS_TIMEOUT_MS = Number(process.env.BENCH_AGENT_TIMEOUT_MS ?? 25 * 60 * 1000);

/**
 * A per-run HOME holding only what an agent needs to work — never the developer's credentials.
 * `.gitconfig`/`.ssh` (commit identity, fetch), `.npm` (npx cache) and `.local` (CLIs). Everything
 * else under the real HOME — `~/.config/meta-skills` and any other credential store an integration
 * client might fall back to — is out of reach.
 */
export function perRunHome(dir) {
  mkdirSync(dir, { recursive: true });
  for (const name of ['.npm', '.local', '.gitconfig', '.ssh']) {
    const src = join(homedir(), name);
    if (existsSync(src)) symlinkSync(src, join(dir, name));
  }
  return dir;
}

/** The skill set an arm installs: none, one, or — for a routing run — many. Sorted, so it compares
 *  with installedIn() directly. */
export function skillSet(skills) {
  if (!skills) return [];
  return (Array.isArray(skills) ? [...skills] : [skills]).filter(Boolean).sort();
}

function assertExactly(actual, skills, where) {
  const expected = skillSet(skills);
  if (actual.join(' ') !== expected.join(' ')) {
    throw new IsolationError(`  where:    ${where}\n  expected: [${expected.join(' ')}]\n  actual:   [${actual.join(' ')}]`);
  }
}

// ──────────────────────────────────────────── secrets ──────────────────────────────────────────

/** Variable names that carry a secret. METASKILLS_* is NOT matched here: the loop and the runners
 *  need it to find the state dir; tool processes drop it in their own sandbox allowlist. */
export const SECRET_ENV_RE = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/i;

/** The env var that holds a provider's key, or null for a non-registry id. */
export function keyEnvFor(provider) {
  const cid = canonicalProviderId(provider);
  return typeof cid === 'string' && Object.hasOwn(PROVIDERS, cid) ? PROVIDERS[cid].keyEnv : null;
}

/**
 * `env` without any secret-shaped variable except the named keys. This is what F7 asked for: the
 * process that runs a trial holds the key of the provider it calls and no other.
 */
export function scopeSecrets(env, keep = []) {
  const keepSet = new Set(keep.filter(Boolean));
  const out = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (typeof v !== 'string') continue;
    if (SECRET_ENV_RE.test(k) && !keepSet.has(k)) continue;
    out[k] = v;
  }
  return out;
}

// ───────────────────────────────────────────── agent ───────────────────────────────────────────

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * {provider, model, effort} for a Tier-3 run. `resolveJob('agent', config)` supplies the setting;
 * BENCH_PROVIDER / BENCH_MODEL (env) and an explicit `provider` override it, in that order of
 * weakness. A model that was resolved for a different provider is dropped, never carried across.
 */
export function resolveAgentRun(config = {}, { env = process.env, provider: override = null } = {}) {
  const job = resolveJob('agent', config);
  const wanted = canonicalProviderId(str(override) ?? str(env.BENCH_PROVIDER) ?? job.provider);
  let model = str(env.BENCH_MODEL);
  let effort = job.effort;
  if (wanted === job.provider) {
    model = model ?? job.model;
  } else {
    // A different provider: its own default for the job (or null, e.g. OpenRouter has none).
    const alt = resolveJob('agent', { ...config, models: { ...(config?.models ?? {}), agent: { provider: wanted, ...(model ? { model } : {}) } } });
    model = model ?? alt.model;
    effort = alt.effort;
  }
  return { provider: wanted, model: model ?? null, effort };
}

/** The stream's failure class, from its result event and the process outcome. */
function classify(result, { status, spawnError }) {
  const text = `${result?.result ?? ''}`;
  const failed = Boolean(result?.is_error) || (typeof status === 'number' && status !== 0) || Boolean(spawnError);
  if (result?.ms_agent?.stopReason === 'sandbox') return 'sandbox';
  if (failed && AUTH_FAILURE_RE.test(`${text} ${spawnError ?? ''}`)) return 'auth';
  if (failed && result?.subtype === 'error_error' && ENV_FAILURE_RE.test(text)) return 'env';
  return null;
}

/**
 * The one adapter. Contract (F3): isolate(skills) -> {env, installed, cleanup}; prepareWorktree();
 * run(input, cwd, {addDirs, env, model}) -> {usage, durationMs, failure, started, model, spendUnit,
 * commands, skillCalls, transcript, authFailed?, envFailed?} plus the stamps harness, loopVersion, sandbox.
 * run() blocks (synchronous spawn): the runners call it without `await` (F4).
 */
export function createAgentAdapter({ provider = null, model = null, effort = null, config = {}, runScript = AGENT_RUN_SCRIPT, baseEnv = process.env, waitMs = ENV_RETRY_WAIT_MS, retries = ENV_RETRY_TIMES } = {}) {
  const job = resolveAgentRun(config, { env: baseEnv, provider });
  const resolved = { provider: job.provider, model: model ?? job.model, effort: effort ?? job.effort };
  return {
    id: AGENT_ADAPTER_ID,
    ...resolved,
    // Same loop, same tools and budgets for every provider; extra repos go in as --add-dir.
    capabilities: { multiRepo: true, perRunMcp: true, structuredUsage: true, spendUnit: 'usd' },

    /** A private directory holding exactly the intended skills, and a per-run HOME. */
    isolate(skillName) {
      const uid = isUidSandbox(config);
      const root = tempDir('agent');
      const skillsDir = join(root, 'skills');
      mkdirSync(skillsDir, { recursive: true });
      // The PACKAGE, as installed in real use — never tests/ or eval-contract.md, which hold the grader's
      // answers. A whole-folder copy handed the skill arm its own known-good fixtures and expected commands.
      // skillDir honours METASKILLS_SKILLS_DIR, so a staged run installs the staged copy.
      for (const name of skillSet(skillName)) {
        const src = skillDir(name);
        if (!src) throw new IsolationError(`  no such skill: ${name}`);
        cpSync(src, join(skillsDir, name), { recursive: true, filter: packageCopyFilter(src) });
      }
      const installed = installedIn(skillsDir);
      assertExactly(installed, skillName, skillsDir);
      const home = perRunHome(join(root, 'home'));
      const env = { HOME: home, BENCH_AGENT_SKILLS_DIR: skillsDir, ...evalSafetyEnv(root) };
      if (uid) shareForAgent([root]); // the agent uid reads the skills and writes in HOME
      return {
        env,
        installed,
        cleanup: () => rmSync(root, { recursive: true, force: true }),
      };
    },

    // The skills index comes from --skills-dir, so a worktree needs nothing beyond the skill-free
    // checkout addSkillFreeWorktree already guarantees.
    prepareWorktree(path) { if (path && isUidSandbox(config)) shareForAgent([path]); },

    buildArgs(cwd, { addDirs = [], env = {}, model: m, provider: p, effort: e } = {}) {
      const args = [runScript, '--provider', p ?? resolved.provider, '--cwd', cwd];
      const useModel = m ?? resolved.model;
      if (useModel) args.push('--model', useModel);
      if (e ?? resolved.effort) args.push('--effort', e ?? resolved.effort);
      if (env.BENCH_AGENT_SKILLS_DIR) args.push('--skills-dir', env.BENCH_AGENT_SKILLS_DIR);
      for (const d of addDirs) args.push('--add-dir', d);
      return args;
    },

    /** One trial, retried while the provider is overloaded or rate-limiting (not the task failing). */
    run(input, cwd, opts = {}) {
      let r = this.runOnce(input, cwd, opts);
      for (let i = 0; i < retries && r.envFailed && !r.sandboxFailed; i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
        r = this.runOnce(input, cwd, opts);
      }
      return r;
    },

    runOnce(input, cwd, { addDirs = [], model: m, env = {}, provider: p, effort: e } = {}) {
      const prov = canonicalProviderId(p ?? resolved.provider);
      const useModel = m ?? resolved.model ?? null;
      const args = this.buildArgs(cwd, { addDirs, env, model: useModel, provider: prov, effort: e });
      // The key of THIS trial's provider is the only secret the child holds; the trial's own env
      // (per-run HOME, git push-block, stand-ins) rides on top. Tool processes get no secret at all.
      const childEnv = { ...scopeSecrets(baseEnv, [keyEnvFor(prov)]), ...env };
      delete childEnv.BENCH_AGENT_SKILLS_DIR;
      // run.mjs checks the setting as it starts. This run was allowed when it began, so its later trials
      // keep that answer even if the box is checked meanwhile. An adapter that was not allowed pins nothing.
      if (resolveRunner('agent', config).kind === 'api') childEnv.METASKILLS_LOCAL_RUNNER = '0';
      // uid mode: the agent user shares this process's gid. Re-share just before it runs, so anything the
      // runner created since (a case's setup, stand-ins) is group-readable too. Fails loudly, never half-shared.
      if (isUidSandbox(config)) {
        shareForAgent([cwd, ...addDirs, env.HOME, env.BENCH_AGENT_SKILLS_DIR,
          env.GH_CONFIG_DIR && dirname(env.GH_CONFIG_DIR), env.METASKILLS_STANDIN_RESPONSES && dirname(env.METASKILLS_STANDIN_RESPONSES)]);
      }
      const startedAt = Date.now();
      const res = spawnSync(process.execPath, args, {
        cwd: REPO_ROOT, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: childEnv, timeout: AGENT_PROCESS_TIMEOUT_MS,
      });
      const stdout = res.stdout || '';
      const stderr = res.stderr || '';
      const started = res.error?.code !== 'ENOENT';
      const result = resultFromStream(stdout);
      let failure = null;
      if (!started) failure = `could not start the agent: node (${process.execPath}) or ${runScript} was not found.`;
      else if (res.error) failure = res.error.message;
      else if (res.status !== 0) failure = `exited with status ${res.status}${stderr.trim() ? `: ${stderr.trim().split('\n')[0].slice(0, 200)}` : ''}`;
      else if (result?.is_error && result.subtype === 'error_error') failure = String(result.result ?? '').slice(0, 300) || 'the model call failed';
      let usage = null;
      try { usage = parseClaudeUsage(result); } catch { /* unparseable => unknown, not zero */ }
      const ms = result?.ms_agent ?? {};
      const stamps = {
        harness: prov,
        provider: prov,
        loopVersion: ms.loopVersion ?? null,
        sandbox: ms.sandbox ?? null,
        stopReason: ms.stopReason ?? null,
      };
      const base = { usage, durationMs: Date.now() - startedAt, started, model: ms.model ?? useModel, spendUnit: 'usd', ...stamps };
      const steps = started ? transcriptFromStream(stdout) : null;
      const kind = started ? classify(result, { status: res.status, spawnError: res.error?.message }) : null;
      if (kind === 'sandbox') {
        // uid sandbox could not be entered: fail closed, name the cause, never retry or fall back.
        return { ...base, authFailed: true, envFailed: true, sandboxFailed: true, failure: String(result?.result ?? 'the uid sandbox is unavailable').slice(0, 300), commands: null, skillCalls: null, transcript: null };
      }
      if (kind === 'auth') {
        return { ...base, authFailed: true, failure: `the provider rejected the key: ${`${result?.result ?? ''} ${failure ?? ''}`.trim().slice(0, 200)}`, commands: null, skillCalls: null, transcript: null };
      }
      if (kind === 'env') {
        return { ...base, authFailed: true, envFailed: true, failure: `the provider is overloaded or rate-limiting: ${String(result?.result ?? '').slice(0, 300)}`, commands: null, skillCalls: null, transcript: null };
      }
      // Failed and produced no event at all: the loop never ran (a crash, bad usage). Measured nothing,
      // and every later trial would fail the same way, so the runners stop on it.
      if (started && failure && steps === null) {
        return { ...base, authFailed: true, envFailed: true, failure: `the agent did not start a session: ${failure.slice(0, 300)}`, commands: null, skillCalls: null, transcript: null };
      }
      return {
        ...base, failure, commands: started ? commandsFromSteps(steps) : null,
        // From the steps WITH their results, so a failed read is not counted as a load.
        skillCalls: started ? skillCallsFromSteps(steps) : null,
        transcript: steps,
      };
    },
  };
}

/**
 * The `agent` adapter. `id` is undefined / 'agent' (provider from BENCH_PROVIDER or the agent job) or a
 * provider id (a runner's --harness override). The retired Claude Code and Kiro adapters are refused.
 * So is every run while the program on this Mac is selected, --harness or not: the loop needs an API.
 * `opts.skipAgent` (a --skip-agent plumbing run) makes no model call, so it is let through.
 */
export function getHarness(id, opts = {}) {
  const wanted = id == null || id === AGENT_ADAPTER_ID ? null : canonicalProviderId(id);
  if (wanted !== null && !HARNESSES.includes(wanted)) {
    const retired = wanted === 'claude-code' || wanted === 'kiro-cli' ? ` ("${wanted}" is retired; the agent adapter runs the provider loop)` : '';
    throw new Error(`unknown harness "${id}"${retired} — expected "agent" or one of: ${HARNESSES.join(', ')}`);
  }
  let config = opts.config;
  if (config === undefined) {
    try { config = opts.getConfig ? opts.getConfig() : getConfig(); } catch { config = {}; }
  }
  const runner = resolveRunner('agent', config ?? {});
  if (runner.kind === 'blocked' && !opts.skipAgent) throw new RunnerBlockedError(runner.reason);
  return createAgentAdapter({ ...opts, config: config ?? {}, provider: wanted });
}

/** Refuse up front rather than degrade mid-run. Called before any worktree or spend. */
export function assertHarnessSupports(adapter, spec) {
  if (spec.repos.length > 1 && !adapter.capabilities.multiRepo) {
    throw new HarnessUnsupportedError(
      adapter.id,
      `the test declares ${spec.repos.length} repos (${spec.repos.join(', ')}) and this harness can `
      + 'only reach the working directory. Running it anyway would leave every cross-repo requirement '
      + 'unsatisfiable in BOTH conditions while still scoring content matches from the wrong repo.',
    );
  }
  return true;
}
