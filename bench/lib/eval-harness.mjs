/**
 * eval-harness.mjs — which agent CLI actually RUNS a Tier-3 evaluation, behind one contract.
 *
 * Named `eval-harness` and not `harness` on purpose. `.ai-shared/metaskills/lib/harness.mjs` is the
 * AUTHORING side (which engine drafts a skill; its settings live under `config.authoring.byHarness`).
 * This is the EVALUATION side (which engine runs a skill's test). The two were conflated in prose —
 * `config.mjs` and `kiro-cli.mjs` both claimed picking the kiro-cli AUTHORING provider was "the way
 * to evaluate a skill with a family other than the one that authored it", which was never true: the
 * evaluator was the literal string 'claude' with no way to change it. Keeping the names apart is
 * what stops that claim being made again.
 *
 * Why it matters: the project's own rule is "evaluate with a different model family than authored —
 * scoring a skill with the family that wrote it measures agreement, not usefulness."
 *
 *
 * ─── Isolation is the hard part, and it differs per harness ───────────────────────────────────
 *
 * The skill/noskill condition must be established so that the agent PROVABLY sees the intended skill
 * set. Each harness reaches skills by a different route, so each needs its own mechanism:
 *
 *   claude-code  Autoloads `<CLAUDE_CONFIG_DIR>/skills` (default `~/.claude/skills`).
 *                CLAUDE_CONFIG_DIR is honoured and relocates skills — measured, calibrated
 *                known-good vs known-bad: unset -> 48 skills visible; pointed at a directory holding
 *                one skill -> 13 (that skill + 12 built-ins). So isolation is a per-run config dir
 *                and NEVER touches the developer's own `~/.claude/skills`.
 *
 *   kiro-cli     Has NO skills runtime (see scripts/ai/generate-skills.mjs) — `.kiro/skills` is an
 *                inert parity copy. It learns a skill exists from the `<available_skills>` block in
 *                `.kiro/steering/*.md` (auto-loaded from cwd, measured) and fetches it with
 *                `npx openskills read`. openskills resolves PROJECT-first (`<cwd>/.claude/skills`)
 *                then FALLS BACK to global `~/.claude/skills` — and an empty project directory does
 *                NOT suppress that fallback (measured). So the noskill arm needs the fallback gone,
 *                and openskills reads no env var at all (it hardcodes `homedir()`), leaving HOME as
 *                the only lever. Hence a per-run HOME with `.kiro` (auth/MCP), `.npm` (npx cache —
 *                without it npx re-downloads and the run times out) and `.local` symlinked in.
 *
 * The two are therefore NOT the same experiment: Claude decides from an autoloaded description,
 * Kiro decides from a context block plus an explicit fetch. Results are recorded with the harness
 * that produced them and must never be pooled or diffed across harnesses — see readCondition.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync, realpathSync, readdirSync, cpSync, copyFileSync, symlinkSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { REPO_ROOT } from '../../lib/paths.mjs';
import { parseCredits, stripAnsi, resolveKiroBinary } from '../../lib/kiro-cli.mjs';
import { parseClaudeUsage } from '../../lib/skill-eval-log.mjs';
import { kiroResultsToPayloads, parentSessionUuid } from '../../lib/kiro/adapter.mjs';
import { packageCopyFilter } from '../../tooling/skill-package.mjs';
import { renderSkillsBlock } from '../../tooling/skills-block.mjs';
import { skillDescription } from '../../lib/library-eval.mjs';

export const HARNESSES = ['claude-code', 'kiro-cli'];
export const DEFAULT_HARNESS = 'claude-code';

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

const SKILLS_SRC = join(REPO_ROOT, '.ai-shared', 'skills');

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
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
const OPENSKILLS_READ_RE = /openskills\s+read\s+([a-z0-9][a-z0-9-]*)/gi;

/** Skills a run LOADED: a Skill tool call, `openskills read <name>`, or a read of a SKILL.md. */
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
    for (const re of [SKILL_MD_RE, OPENSKILLS_READ_RE]) {
      for (const m of String(text ?? '').matchAll(re)) {
        const failed = out_ != null && (/No such file or directory|does not exist|not found/i.test(out_) && !/^---\s*$|^name:/m.test(out_));
        if (!failed) out.add(m[1]);
      }
    }
  }
  return [...out].sort();
}

/**
 * A Kiro session transcript (`~/.kiro/sessions/cli/<uuid>.jsonl`) as trajectory steps: tool calls
 * with their results (mapped to Claude tool names by the capture importer's own mapping, so the two
 * cannot drift) and the agent's prose as `text` steps, in transcript order.
 */
export function kiroStepsFromJsonl(jsonlText) {
  const steps = [];
  for (const line of String(jsonlText || '').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.kind === 'AssistantMessage') {
      for (const c of e.data?.content ?? []) if (c?.kind === 'text' && typeof c.data === 'string' && c.data.trim()) steps.push({ tool: 'text', text: c.data });
    } else if (e?.kind === 'ToolResults') {
      for (const p of kiroResultsToPayloads(e, '')) steps.push({ tool_name: p.tool_name, tool_input: p.tool_input, tool_response: p.tool_response });
    }
  }
  return steps;
}

const kiroSessionFiles = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.jsonl')) : []);
const realOrSelf = (p) => { try { return realpathSync(p); } catch { return p; } };

/**
 * The trajectory of ONE kiro-cli run: the sessions that appeared in `sessionsDir` during it whose
 * recorded cwd is the run's worktree. A session of the developer's own running at the same time has
 * a different cwd and is left out. A subagent session (its sidecar names a parent) is appended after
 * the main one — its steps happened inside the parent's launch, which is as close as a flat list gets.
 * Null when no session can be found: UNMEASURED, never "ran nothing".
 */
/**
 * Where kiro-cli keeps its data store (login, and the conversation record of a headless run).
 * XDG first, then the Linux and macOS defaults, under the HOME the run used.
 */
export function kiroDataDb(home = homedir(), env = process.env) {
  const dirs = [env.XDG_DATA_HOME && join(env.XDG_DATA_HOME, 'kiro-cli'),
    join(home, '.local', 'share', 'kiro-cli'), join(home, 'Library', 'Application Support', 'kiro-cli')].filter(Boolean);
  for (const d of dirs) if (existsSync(join(d, 'data.sqlite3'))) return join(d, 'data.sqlite3');
  return null;
}

/** Kiro v2 tool call -> the Claude-shaped step the trajectory scorer reads. One fs_read operation
 *  is one Read, so a SKILL.md read is seen whichever operation it is. */
function kiroV2Steps(tu, result) {
  const a = tu?.args ?? {};
  const name = tu?.name;
  const resp = result == null ? undefined : result;
  switch (name) {
    case 'execute_bash': return [{ tool_name: 'Bash', tool_input: { command: a.command }, tool_response: resp }];
    case 'fs_read': return (a.operations ?? [{}]).map((op) => ({ tool_name: 'Read', tool_input: { file_path: op.path }, tool_response: resp }));
    case 'fs_write': return [{ tool_name: a.command === 'create' ? 'Write' : 'Edit', tool_input: { file_path: a.path }, tool_response: resp }];
    case 'grep': return [{ tool_name: 'Grep', tool_input: { pattern: a.pattern, path: a.path }, tool_response: resp }];
    case 'glob': return [{ tool_name: 'Glob', tool_input: { pattern: a.pattern, path: a.path }, tool_response: resp }];
    case 'use_subagent': return [{ tool_name: 'Task', tool_input: { task: JSON.stringify(a) }, tool_response: resp }];
    case 'web_fetch': return [{ tool_name: 'WebFetch', tool_input: a, tool_response: resp }];
    case 'web_search': return [{ tool_name: 'WebSearch', tool_input: a, tool_response: resp }];
    default: {
      // An MCP tool keeps Claude's naming when Kiro records its server (`@server/tool`).
      const orig = String(tu?.orig_name ?? name ?? '');
      const m = orig.match(/^@?([^/]+)\/(.+)$/);
      return [{ tool_name: m ? `mcp__${m[1]}__${m[2]}` : (name ?? 'unknown'), tool_input: a, tool_response: resp }];
    }
  }
}

function kiroV2ResultText(r) {
  return (r?.content ?? []).map((c) => (typeof c?.Text === 'string' ? c.Text : c?.Json != null ? JSON.stringify(c.Json) : '')).join('\n');
}

/**
 * A Kiro v2 conversation record (data store table `conversations_v2`) as trajectory steps plus its
 * usage. This is where a HEADLESS `kiro-cli chat --no-interactive` run is recorded — not the
 * `~/.kiro/sessions/cli` files, which only the interactive UI writes (measured: a live smoke run
 * left no session file and one conversation row keyed by its working directory).
 */
export function kiroConversationSteps(conv) {
  const history = conv?.history ?? [];
  const results = new Map();
  for (const h of history) for (const r of h?.user?.content?.ToolUseResults?.tool_use_results ?? []) results.set(r.tool_use_id, kiroV2ResultText(r));
  const steps = [];
  let turns = 0;
  for (const h of history) {
    const a = h?.assistant ?? {};
    const msg = a.ToolUse ?? a.Response ?? null;
    if (!msg) continue;
    turns += 1;
    if (typeof msg.content === 'string' && msg.content.trim()) steps.push({ tool: 'text', text: msg.content });
    for (const tu of a.ToolUse?.tool_uses ?? []) steps.push(...kiroV2Steps(tu, results.get(tu.id)));
  }
  let credits = 0;
  let metered = false;
  for (const u of conv?.user_turn_metadata?.usage_info ?? []) if (typeof u?.value === 'number') { credits += u.value; metered = true; }
  return { steps, usage: metered ? { credits: Math.round(credits * 1e4) / 1e4, costUsd: null, spendUnit: 'credits', turns, total: null } : null };
}

/** The conversation rows a run wrote: keyed by its working directory (or a directory under it),
 *  updated since it started. Read-only; null when the store cannot be read. */
export function kiroRunConversations(dbPath, cwd, sinceMs) {
  if (!dbPath || !existsSync(dbPath)) return null;
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const want = realOrSelf(cwd);
    const rows = db.prepare('SELECT key, value, created_at FROM conversations_v2 WHERE updated_at >= ? ORDER BY created_at').all(sinceMs);
    return rows.filter((r) => { const k = realOrSelf(String(r.key)); return k === want || k.startsWith(`${want}/`); })
      .map((r) => { try { return JSON.parse(r.value); } catch { return null; } }).filter(Boolean);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

export function kiroRunSessions(sessionsDir, before, cwd) {
  const want = realOrSelf(cwd);
  const found = [];
  for (const name of kiroSessionFiles(sessionsDir)) {
    if (before.has(name)) continue;
    let sidecar = null;
    try { sidecar = readFileSync(join(sessionsDir, name.replace(/\.jsonl$/, '.json')), 'utf8'); } catch { continue; }
    let meta = null;
    try { meta = JSON.parse(sidecar); } catch { continue; }
    const at = realOrSelf(String(meta?.cwd ?? ''));
    if (at !== want && !at.startsWith(`${want}/`)) continue;
    found.push({ name, sidecar, jsonl: readFileSync(join(sessionsDir, name), 'utf8'), child: parentSessionUuid(sidecar) != null, created: String(meta?.created_at ?? '') });
  }
  found.sort((a, b) => (a.child - b.child) || a.created.localeCompare(b.created));
  return found;
}

export function kiroRunTranscript(sessionsDir, before, cwd) {
  const sessions = kiroRunSessions(sessionsDir, before, cwd);
  return sessions.length ? sessions.flatMap((x) => kiroStepsFromJsonl(x.jsonl)) : null;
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

/**
 * Did the run fail because the harness lost its login, rather than at the task? A trial like that
 * measured nothing — and it used to be scored as a 0/5 failure of the task (an expired OAuth token
 * mid-queue turned a whole case's trials into fake failures). Runners abort on it.
 */
export const AUTH_FAILURE_RE = /Failed to authenticate|OAuth (?:session|token) (?:has )?expired|could not be refreshed|not (?:logged|signed) in|please (?:run )?(?:\/)?login|authentication (?:failed|expired|required)|invalid api key/i;
export class HarnessAuthError extends Error {}
/** How long, and how often, a trial waits out an environment that will not start an agent. */
export const ENV_RETRY_TIMES = Number(process.env.BENCH_ENV_RETRY_TIMES ?? 5);
export const ENV_RETRY_WAIT_MS = Number(process.env.BENCH_ENV_RETRY_WAIT_MS ?? 60000);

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
 * A per-run HOME holding only what an agent needs to work — never the developer's credentials.
 * `.gitconfig`/`.ssh` (commit identity, fetch), `.npm` (npx cache), `.local` (CLIs and Kiro's own
 * data store, which holds its login), and on macOS Kiro's data dir. Everything else under the real
 * HOME — `~/.config/meta-skills` and any other credential store an integration client might fall back to —
 * is out of reach. Both harnesses use it: Kiro needs a HOME of its own anyway, and a Claude run
 * that kept the real HOME could reach credentials an OLD copy of a client (checked out by a case on
 * an older branch, which has no offline guard) would find.
 */
export function perRunHome(dir) {
  mkdirSync(dir, { recursive: true });
  for (const name of ['.npm', '.local', '.gitconfig', '.ssh']) {
    const src = join(homedir(), name);
    if (existsSync(src)) symlinkSync(src, join(dir, name));
  }
  const macData = join(homedir(), 'Library', 'Application Support', 'kiro-cli');
  if (existsSync(macData)) {
    mkdirSync(join(dir, 'Library', 'Application Support'), { recursive: true });
    symlinkSync(macData, join(dir, 'Library', 'Application Support', 'kiro-cli'));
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

// ─────────────────────────────────────────── claude-code ───────────────────────────────────────

const claudeCode = {
  id: 'claude-code',
  // structuredUsage: `--output-format json` carries tokens/cost/turns, so spend is exact.
  capabilities: { multiRepo: true, perRunMcp: true, structuredUsage: true, spendUnit: 'usd' },

  resolveBinary() { return process.env.BENCH_CLAUDE_BIN || 'claude'; },

  /**
   * A private CLAUDE_CONFIG_DIR holding exactly the intended skills. Credentials are copied in
   * because the relocation covers them too — a fresh config dir fails with "Not logged in".
   */
  isolate(skillName) {
    const root = tempDir('cc');
    const skillsDir = join(root, 'skills');
    mkdirSync(skillsDir, { recursive: true });
    // The PACKAGE, as installed in real use — never tests/ or eval-contract.md, which hold the grader's
    // answers. A whole-folder copy handed the skill arm its own known-good fixtures and expected commands.
    for (const name of skillSet(skillName)) cpSync(join(SKILLS_SRC, name), join(skillsDir, name), { recursive: true, filter: packageCopyFilter(join(SKILLS_SRC, name)) });

    const creds = join(homedir(), '.claude', '.credentials.json');
    if (existsSync(creds)) copyFileSync(creds, join(root, '.credentials.json'));

    const installed = installedIn(skillsDir);
    assertExactly(installed, skillName, skillsDir);
    const home = perRunHome(join(root, 'home'));
    return {
      env: { CLAUDE_CONFIG_DIR: root, HOME: home, ...evalSafetyEnv(root) },
      installed,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  },

  // Claude autoloads from the config dir, so a worktree needs nothing beyond the skill-free
  // checkout addSkillFreeWorktree already guarantees.
  prepareWorktree() {},

  buildArgs(input, { cfg, addDirs = [], model }) {
    // stream-json (with --verbose, which -p requires for it): one event per line, so the run's
    // TRAJECTORY — every command the agent ran — is recorded, not just its final answer. The last
    // event is the same `result` object `json` produced, so usage parsing is unchanged.
    const args = ['-p', input, '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--mcp-config', cfg,
      '--permission-mode', 'bypassPermissions'];
    if (model) args.push('--model', model);
    for (const d of addDirs) args.push('--add-dir', d);
    return args;
  },

  /**
   * One trial, retried while the ENVIRONMENT is down. Measured on WSL: the `C:` mount that holds
   * Claude Code's managed-policy file returned EIO for a while, and every `claude -p` refused to
   * start until it came back on its own. That is not the task failing and not worth stopping a paid
   * queue over, so an agent that produced no event at all is retried after a pause — up to
   * ENV_RETRY_TIMES — before it is reported as an environment failure that stops the run.
   */
  run(input, cwd, opts = {}) {
    let r = this.runOnce(input, cwd, opts);
    for (let i = 0; i < ENV_RETRY_TIMES && r.envFailed; i++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ENV_RETRY_WAIT_MS);
      r = this.runOnce(input, cwd, opts);
    }
    return r;
  },

  runOnce(input, cwd, { addDirs = [], model, env = {} } = {}) {
    // A FRESH copy of the login before every trial. It was copied once per condition, and over a
    // long queue the access token expired; the copy's refresh token had meanwhile been rotated by
    // the developer's own live session, so it could not refresh. The real file is kept fresh.
    if (env.CLAUDE_CONFIG_DIR) {
      const creds = join(homedir(), '.claude', '.credentials.json');
      if (existsSync(creds)) copyFileSync(creds, join(env.CLAUDE_CONFIG_DIR, '.credentials.json'));
    }
    // Outside the worktree: it is harness plumbing, and inside it a scope check (onlyFiles) flagged
    // it on every run as a file the agent touched.
    const cfgDir = mkdtempSync(join(tmpdir(), 'app-nomcp-'));
    const cfg = join(cfgDir, 'nomcp.json');
    writeFileSync(cfg, '{"mcpServers":{}}');
    const args = this.buildArgs(input, { cfg, addDirs, model });
    const startedAt = Date.now();
    const bin = this.resolveBinary();
    let stdout = '';
    let failure = null;
    let started = true;
    try {
      stdout = sh(bin, args, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
    } catch (e) {
      // A NON-START is a different animal from a run that started and went wrong, and the caller
      // has to be able to tell them apart: a non-start produced no measurement at all, so it must
      // not be logged as a trial that merely cost nothing. `spawnSync claude ENOENT` — the raw
      // message — cost a real run before this: six trials "completed" in 13 seconds, the queue
      // said done, and the only trace was a cryptic string nothing rendered.
      started = e.code !== 'ENOENT';
      failure = e.code === 'ENOENT'
        ? `could not start the agent: "${bin}" was not found on PATH. `
          + `Set BENCH_CLAUDE_BIN to its absolute path (get it with: command -v claude). `
          + `Under systemd this is usually the unit's minimal PATH not covering ~/.local/bin.`
        : e.message;
      stdout = e.stdout || '';
    }
    try { rmSync(cfgDir, { recursive: true, force: true }); } catch { /* best effort */ }
    let usage = null;
    const result = resultFromStream(stdout);
    try { usage = parseClaudeUsage(result); } catch { /* unparseable => unknown, not zero */ }
    const authText = `${result?.result ?? ''} ${failure ?? ''}`;
    if (started && AUTH_FAILURE_RE.test(authText)) {
      return { authFailed: true, usage, durationMs: Date.now() - startedAt, failure: `the harness lost its login: ${authText.trim().slice(0, 200)}`, started, model: model || null, spendUnit: 'usd', commands: null, skillCalls: null, transcript: null };
    }
    // Failed and produced no event at all: the agent never ran (a broken policy-file mount, a CLI
    // crash). Measured nothing — and every later trial would fail the same way — so the runners stop
    // on it rather than log a session of "error" trials that ends "success".
    if (started && failure && commandsFromStream(stdout) === null) {
      return { authFailed: true, envFailed: true, usage, durationMs: Date.now() - startedAt, failure: `the agent did not start a session: ${String(failure).split('\n').slice(1).join(' ').trim().slice(0, 300) || failure.slice(0, 300)}`, started, model: model || null, spendUnit: 'usd', commands: null, skillCalls: null, transcript: null };
    }
    return {
      usage, durationMs: Date.now() - startedAt, failure, started, model: model || null, spendUnit: 'usd',
      commands: started ? commandsFromStream(stdout) : null,
      // From the steps WITH their results, so a failed read is not counted as a load (parity with Kiro).
      skillCalls: started ? skillCallsFromSteps(transcriptFromStream(stdout)) : null,
      transcript: started ? transcriptFromStream(stdout) : null,
    };
  },
};

// ──────────────────────────────────────────── kiro-cli ─────────────────────────────────────────

/**
 * Kiro's usage for one run, from the session sidecars it wrote: credits are the sum of every turn's
 * `metering_usage`, turns the number of model messages. Kiro records token fields but leaves them 0,
 * so tokens are UNKNOWN (null), never zero. Null when no sidecar carries metering.
 */
export function kiroUsageFromSessions(sessions) {
  let credits = 0;
  let metered = false;
  let turns = 0;
  for (const { sidecar, jsonl } of sessions) {
    let meta = null;
    try { meta = JSON.parse(sidecar); } catch { /* no usage from this one */ }
    for (const t of meta?.session_state?.conversation_metadata?.user_turn_metadatas ?? []) {
      for (const m of t?.metering_usage ?? []) if (typeof m?.value === 'number') { credits += m.value; metered = true; }
    }
    for (const line of String(jsonl || '').split('\n')) if (line.includes('"AssistantMessage"')) turns += 1;
  }
  return metered ? { credits: Math.round(credits * 1e4) / 1e4, costUsd: null, spendUnit: 'credits', turns, total: null } : null;
}

/** The steering file that tells Kiro about extra repos — the counterpart of Claude's `--add-dir`,
 *  which lists them as additional working directories in the system context. */
export const KIRO_WORKSPACE_STEERING = join('.kiro', 'steering', 'eval-additional-directories.md');
/** The skill-arm steering file: the `ai:sync` skills block, for the installed skills only. */
export const KIRO_SKILLS_STEERING = join('.kiro', 'steering', 'available-skills.md');

/** Keep harness-written files out of the agent's `git status` (the checkout is a clone, so its own
 *  `.git/info/exclude` is the one git reads). The scorer compares by snapshot either way. */
function hideFromStatus(worktreePath, patterns) {
  const exclude = join(worktreePath, '.git', 'info', 'exclude');
  if (!existsSync(join(worktreePath, '.git'))) return;
  mkdirSync(join(exclude, '..'), { recursive: true });
  const had = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  writeFileSync(exclude, `${had}\n${patterns.join('\n')}\n`);
}
export function kiroWorkspaceSteering(addDirs) {
  return ['# Additional working directories', '',
    'This task spans more than one repository. Besides the current directory, you may read and edit files in:', '',
    ...addDirs.map((d) => `- ${d}`), ''].join('\n');
}

const kiroCli = {
  id: 'kiro-cli',
  // multiRepo:false is load-bearing — kiro-cli has no `--add-dir`, so a multi-repo test would run
  // against repos[0] only. That exact silent degradation already produced a test that could not
  // pass in any condition while crediting content matches from the wrong repo, so it is refused.
  // structuredUsage:false — there is no `--output-format json` for chat; spend is a CREDITS footer
  // scraped from stderr, and credits are not dollars. Never rendered as $0.00.
  // multiRepo: extra repos are listed in a workspace steering file (kiroWorkspaceSteering), the
  // counterpart of Claude's --add-dir. perRunMcp: no MCP servers load (see isolate). Usage comes from
  // the session sidecar: exact credits and turns, tokens unknown.
  capabilities: { multiRepo: true, perRunMcp: true, structuredUsage: true, spendUnit: 'credits' },

  resolveBinary() { return resolveKiroBinary(); },

  /**
   * A per-run HOME, the counterpart of Claude's per-run CLAUDE_CONFIG_DIR. `.npm` (the npx cache) and
   * `.local` (the binaries and Kiro's own data store, which holds the login) are linked through.
   * `.kiro` is NOT: it used to be, and with it came the developer's global MCP servers
   * (`settings/mcp.json` — the context MCP and the browser inspector), global agents and any global
   * skills, while Claude runs under `--strict-mcp-config` with none. Only `settings/cli.json`
   * (preferences) is copied in. Sessions are written under this HOME too, which is where the run's
   * trajectory is read back from, and they stay out of the developer's own session list.
   * No `.claude/skills` either, so openskills' global fallback finds nothing.
   */
  isolate(skillName) {
    const root = tempDir('kiro');
    // The same per-run HOME the Claude arm gets (perRunHome): identity and tools, no credentials.
    perRunHome(root);
    mkdirSync(join(root, '.kiro', 'settings'), { recursive: true });
    mkdirSync(join(root, '.kiro', 'sessions', 'cli'), { recursive: true });
    const cli = join(homedir(), '.kiro', 'settings', 'cli.json');
    if (existsSync(cli)) copyFileSync(cli, join(root, '.kiro', 'settings', 'cli.json'));
    assertExactly(installedIn(join(root, '.claude', 'skills')), null, join(root, '.claude/skills'));
    assertExactly(installedIn(join(root, '.kiro', 'skills')), null, join(root, '.kiro/skills'));
    if (existsSync(join(root, '.kiro', 'settings', 'mcp.json'))) throw new IsolationError(`${root}/.kiro/settings/mcp.json exists — MCP servers would load`);
    return {
      env: { HOME: root, ...evalSafetyEnv(root) },
      installed: skillSet(skillName),
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  },

  /**
   * Per-WORKTREE delivery, the way Kiro loads skills itself: `.kiro/skills/<name>/SKILL.md`, which
   * its default agent discovers and loads on demand (description first, body when needed) — the
   * same model as Claude's native skills. It used to put the skill in `.claude/skills` plus a
   * hand-written `<available_skills>` steering block and make the agent fetch it with
   * `openskills read`, a different delivery from Claude's, so the two harnesses were not measuring
   * the same thing. The repo's own `.kiro/settings/mcp.json` is removed in BOTH arms: Claude ignores
   * project MCP config under `--strict-mcp-config`, and Kiro must not get what Claude does not.
   * The runners snapshot the tree (snapshotTree) AFTER this, so none of it is scored.
   */
  prepareWorktree(worktreePath, skillName) {
    const mcp = join(worktreePath, '.kiro', 'settings', 'mcp.json');
    if (existsSync(mcp)) {
      rmSync(mcp, { force: true });
      // Same reason as the stripped steering files: not an uncommitted change the agent should see.
      try { execFileSync('git', ['update-index', '--skip-worktree', '.kiro/settings/mcp.json'], { cwd: worktreePath, stdio: 'ignore' }); } catch { /* not tracked here */ }
    }
    const kiroSkills = join(worktreePath, '.kiro', 'skills');
    if (!skillSet(skillName).length) {
      assertExactly(installedIn(kiroSkills), null, kiroSkills);
      assertExactly(installedIn(join(worktreePath, '.claude', 'skills')), null, join(worktreePath, '.claude/skills'));
      return;
    }
    // What a real Kiro session in a synced repo gets, limited to the installed skills: the package in
    // `.kiro/skills` (native) and `.claude/skills` (where `openskills read` looks first), and the
    // `ai:sync` steering block — rendered by the same code — that lists them and says to check them
    // before working. Without the block Kiro saw the skill but was never told to use it; Claude gets
    // that instruction from its own system prompt. Hidden from `git status` like every harness file.
    const names = skillSet(skillName);
    const claudeSkills = join(worktreePath, '.claude', 'skills');
    for (const dir of [kiroSkills, claudeSkills]) {
      mkdirSync(dir, { recursive: true });
      for (const name of names) cpSync(join(SKILLS_SRC, name), join(dir, name), { recursive: true, filter: packageCopyFilter(join(SKILLS_SRC, name)) });
      assertExactly(installedIn(dir), skillName, dir);
    }
    const steering = join(worktreePath, KIRO_SKILLS_STEERING);
    mkdirSync(join(steering, '..'), { recursive: true });
    writeFileSync(steering, `${renderSkillsBlock(names.map((name) => ({
      name, description: skillDescription(readFileSync(join(SKILLS_SRC, name, 'SKILL.md'), 'utf8')),
    })))}\n`);
    hideFromStatus(worktreePath, ['/.kiro/skills/', '/.claude/skills/', `/${KIRO_SKILLS_STEERING}`]);
  },

  buildArgs(input, { model, effort } = {}) {
    // `-a` (trust-all-tools) is the counterpart of Claude's bypassPermissions and is REQUIRED here:
    // authoring runs kiro with `--trust-tools=` so it cannot touch the repo, but an evaluation must
    // let the agent write or there is no diff to score.
    // `-w never` is required too — auto-detected wrapping folds long lines and corrupts output.
    const args = ['chat', '--no-interactive', '-a', '-w', 'never'];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    args.push(input);
    return args;
  },

  run(input, cwd, { addDirs = [], model, env = {} } = {}) {
    const args = this.buildArgs(input, { model });
    // Written for the run and removed after it, so it never reaches the scored diff.
    const steering = addDirs.length ? join(cwd, KIRO_WORKSPACE_STEERING) : null;
    if (steering) { mkdirSync(join(steering, '..'), { recursive: true }); writeFileSync(steering, kiroWorkspaceSteering(addDirs)); }
    const startedAt = Date.now();
    // spawnSync, NOT execFileSync: the credits footer is on STDERR, and execFileSync only returns
    // stdout on success — stderr is reachable there only via the error object, so every successful
    // run reported "spend unknown". Observed live before this was fixed.
    const bin = this.resolveBinary();
    // Kiro prints no tool log, but it writes one: the session transcript under HOME. Note which
    // sessions exist BEFORE the run, so the one this run wrote can be told apart afterwards.
    const sessionsDir = join(env.HOME || homedir(), '.kiro', 'sessions', 'cli');
    const before = new Set(kiroSessionFiles(sessionsDir));
    let res;
    try {
      res = spawnSync(bin, args, {
        cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env },
      });
    } finally {
      if (steering) rmSync(steering, { force: true });
    }
    const stdout = res.stdout || '';
    const stderr = res.stderr || '';
    const notFound = res.error?.code === 'ENOENT';
    const started = !notFound;
    const failure = notFound
      ? `could not start the agent: "${bin}" was not found on PATH. Set BENCH_KIRO_BIN to its `
        + `absolute path (get it with: command -v kiro).`
      : res.error ? res.error.message
        : (res.status !== 0 ? `exited with status ${res.status}` : null);
    // Credits ride on stderr; stdout is checked too so a CLI version that moves the footer does not
    // silently turn real spend into "unknown".
    // Where the run was recorded: the data store's conversation row (a headless run), else a
    // session file (the interactive store). Usage from the same record — exact credits and turns —
    // and the stderr footer only when neither carries it.
    if (started && res.status !== 0 && AUTH_FAILURE_RE.test(`${stderr}\n${stripAnsi(stdout)}`.slice(0, 4000))) {
      return { authFailed: true, usage: null, durationMs: Date.now() - startedAt, failure: 'the harness lost its login (kiro-cli)', started, model: model || null, spendUnit: 'credits', commands: null, skillCalls: null, transcript: null };
    }
    const convs = started ? kiroRunConversations(kiroDataDb(env.HOME || homedir(), { ...process.env, ...env }), cwd, startedAt - 1000) : null;
    const fromDb = convs?.length ? convs.map(kiroConversationSteps) : null;
    const sessions = started && !fromDb ? kiroRunSessions(sessionsDir, before, cwd) : [];
    const transcript = fromDb ? fromDb.flatMap((x) => x.steps) : sessions.length ? sessions.flatMap((x) => kiroStepsFromJsonl(x.jsonl)) : null;
    const footer = parseCredits(stderr) ?? parseCredits(stripAnsi(stdout));
    const dbUsage = fromDb?.every((x) => x.usage) ? fromDb.reduce((acc, x) => ({
      ...x.usage, credits: Math.round(((acc?.credits ?? 0) + x.usage.credits) * 1e4) / 1e4, turns: (acc?.turns ?? 0) + x.usage.turns,
    }), null) : null;
    const usage = dbUsage ?? kiroUsageFromSessions(sessions)
      ?? (footer == null ? null : { credits: footer, costUsd: null, spendUnit: 'credits', turns: null, total: null });
    return {
      // `costUsd: null` is deliberate and must stay null. Kiro bills credits, and rendering an
      // unknown dollar cost as 0 would be a false claim of a free measurement.
      usage,
      durationMs: Date.now() - startedAt,
      failure,
      started,
      model: model || null,
      spendUnit: 'credits',
      // Read back from the session transcript Kiro wrote (kiroRunTranscript). When none is found the
      // commands are UNKNOWN — forbiddenCommands reports unmeasured rather than a pass.
      commands: commandsFromSteps(transcript),
      skillCalls: skillCallsFromSteps(transcript),
      transcript,
    };
  },
};

const ADAPTERS = { 'claude-code': claudeCode, 'kiro-cli': kiroCli };

export function getHarness(id = DEFAULT_HARNESS) {
  const adapter = ADAPTERS[id];
  if (!adapter) throw new Error(`unknown harness "${id}" — expected one of: ${HARNESSES.join(', ')}`);
  return adapter;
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
