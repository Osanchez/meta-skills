/**
 * author.mjs — the author → gate → feedback → re-author loop, bounded by config.authoring
 * (maxAttempts, maxCallsPerCandidate).
 *
 * There is no separate authoring.enabled flag. Whether authoring runs is decided by one thing: the
 * `author` job's schedule on the Schedules tab. A second global switch behind that only created a
 * state where the schedule was enabled and the job silently skipped every time.
 */

import { join } from 'node:path';
import { extractMessageContent } from './llm-response.mjs';
import { PROVIDERS, describeRunner } from './providers/registry.mjs';
import { chatForJob, resolveRunner } from './providers/runner.mjs';
import { AUTHOR_RESPONSE_SCHEMA } from './schemas/author.mjs';

/**
 * The single-shot chat function for a job: the program on this Mac when that box is checked, else the
 * adapter of the job's API provider. Lazy, so an install using one never loads another's module.
 * `job` defaults to 'author'.
 */
export async function resolveProvider(config, job = 'author') {
  // `authoring.provider` values for the retired CLI harnesses (claude-code, kiro-cli) are ignored:
  // the API side reads only registry providers and models.<job>.
  return chatForJob(job, config ?? {});
}

/** Every provider a config may select (registry ids). */
export const AUTHORING_PROVIDERS = Object.keys(PROVIDERS);
import { buildAuthorMessages, buildReviseMessages, buildBriefMessages, buildRetryMessages, loadCreatingSkillsGuideExcerpt, repoFindingsSection } from './prompt.mjs';
import { runGates as realRunGates } from './gates.mjs';
import { writeStagedSkill, isNewSkill } from './staging.mjs';
import { getCandidate, transition, updateCandidate, renameCandidate } from './candidates.mjs';
import { requirePreAuthorClearance } from './pre-author-gates.mjs';
import { segmentSession } from './motifs.mjs';
import { loadFinalizedSessions } from './cluster.mjs';
import { correctionsInSession, CORRECTION_CLUSTER_PREFIX } from './corrections.mjs';
import { getConfig } from './config.mjs';
import { stagingSkillDir } from './paths.mjs';
import { skillDir, evalDir } from './skill-locator.mjs';
import { readText } from './store.mjs';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { authoringRepoAccess } from './repo-access.mjs';
import { exploreRepos } from './explore.mjs';
import { meetsFreeApprovalBar } from './approval.mjs';
import { matchRejections, rejectionPolicy, rejectionFeedbackSection } from './rejections.mjs';

export class AuthoringDisabledError extends Error {}

function sessionsForCandidate(candidate, allSessions) {
  const ids = new Set(candidate.sourceSessionIds || []);
  return allSessions.filter((s) => ids.has(s.sessionId));
}

/**
 * Pull the JSON object out of a model reply, tolerating the wrappers these models actually emit even
 * with `response_format: json_object` set. Both were observed from anthropic-claude-4-6-sonnet:
 *
 *   ```json\n{...}\n```                a markdown code fence
 *   <think>reasoning...</think>{...}   a visible thinking block, which appears once
 *                                      reasoning_effort is enabled -- and enabling it is exactly
 *                                      what lifts the 2048-token output cap, so this shape is now
 *                                      the NORMAL one rather than an edge case
 *
 * Each made JSON.parse fail on the first character, failing authoring before the content was ever
 * looked at. The final fallback -- slice from the first "{" to the last "}" -- covers any other
 * preamble a model decides to add.
 */
function extractJsonObject(text) {
  if (typeof text !== 'string') return text;
  let out = text.trim();

  // A thinking block, closed or (if the reply was cut short) unclosed.
  out = out.replace(/^<think>[\s\S]*?<\/think>/i, '').trim();
  if (/^<think>/i.test(out)) out = out.replace(/^<think>[\s\S]*$/i, '').trim();

  const fenced = out.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fenced) out = fenced[1].trim();

  if (out.startsWith('{')) return out;

  const first = out.indexOf('{');
  const last = out.lastIndexOf('}');
  return first !== -1 && last > first ? out.slice(first, last + 1) : out;
}

/**
 * Escape raw control characters that sit INSIDE JSON string literals. Models writing a skill file
 * into a JSON string mostly emit `\n`, but not always: a real auto-fix reply carried 43 literal
 * newlines inside its strings (most in the test file), and JSON.parse refuses every one. A literal
 * newline inside a string can only mean a newline, so escaping it is a repair, not a guess. Outside
 * strings, whitespace is left alone.
 */
export function escapeControlCharsInStrings(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) { escaped = false; out += ch; continue; }
      if (ch === '\\') { escaped = true; out += ch; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      const code = ch.charCodeAt(0);
      if (code < 0x20) { out += `\\u${code.toString(16).padStart(4, '0')}`; continue; }
      out += ch;
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out;
}

export function parseAuthorResponse(content) {
  let parsed;
  const json = extractJsonObject(content);
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    try {
      parsed = JSON.parse(escapeControlCharsInStrings(json));
    } catch {
      throw new Error(`author response was not valid JSON: ${err.message}`);
    }
  }
  if (!Array.isArray(parsed.files) || parsed.files.length === 0) {
    throw new Error('author response is missing a non-empty files[] array');
  }
  return parsed;
}

/**
 * The PROCEDURE WINDOWS a motif-clustered candidate was distilled from.
 *
 * Re-segmented rather than stored: the boundary rules are code, and a window persisted under one
 * version of them and read under another is a claim about evidence that no longer exists. A motif
 * whose id no longer resolves is dropped, and the prompt falls back to whole sessions — which is
 * worse, but honest, and preferable to feeding the model a window that was cut by rules that have
 * since changed.
 */
function motifsForCandidate(candidate, sessions) {
  if (!candidate.motifIds?.length) return null;
  const wanted = new Set(candidate.motifIds);
  const out = [];
  for (const s of sessions) {
    for (const m of segmentSession(s).motifs) if (wanted.has(m.motifId)) out.push(m);
  }
  return out.length ? out : null;
}

/**
 * A heal draft revises SKILL.md; the revise prompt shows only that file. Without this the staged
 * package would lose the live skill's eval-contract.md and tests/, and the contract and tests gates would refuse
 * every revision for evals it was never asked to rewrite. Carried forward only where the draft did
 * not supply its own, so a revision that DOES update its contract is kept as written.
 */
export function withLiveEvals(files, skillName) {
  const liveDir = evalDir(skillName);
  const have = new Set(files.map((f) => f.path));
  const carried = [];
  const contract = join(liveDir, 'eval-contract.md');
  if (!have.has('eval-contract.md') && existsSync(contract)) carried.push({ path: 'eval-contract.md', content: readText(contract, '') });
  const testsDir = join(liveDir, 'tests');
  if (existsSync(testsDir)) {
    for (const n of readdirSync(testsDir)) {
      const rel = `tests/${n}`;
      if (n.endsWith('.md') && !have.has(rel)) carried.push({ path: rel, content: readText(join(testsDir, n), '') });
    }
  }
  return [...files, ...carried];
}

/**
 * A candidate staged from sessions that all ran in ONE repo gets `repos: [<repo>]` in its
 * eval-contract.md front matter, so a live contract run works in that repo rather than the library.
 * An existing `repos:` line is never touched, and neither is a contract with no front matter, or one
 * whose sessions span several repos (or none known): there is no single repo to name.
 */
export function withContractRepos(files, sessions) {
  const repos = new Set((sessions ?? []).map((s) => s?.repoName).filter((r) => r && r !== 'unknown-repo'));
  if (repos.size !== 1 || (sessions ?? []).some((s) => !s?.repoName || s.repoName === 'unknown-repo')) return files;
  const [repo] = repos;
  return files.map((f) => {
    if (f.path !== 'eval-contract.md' || typeof f.content !== 'string') return f;
    const m = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(f.content);
    if (!m || /^repos\s*:/m.test(m[2])) return f;
    return { ...f, content: `${m[1]}${m[2]}\nrepos: [${repo}]${f.content.slice(m[0].length - m[3].length)}` };
  });
}

/**
 * Earlier rejections of similar work whose reason is meant to steer the next draft ("too narrow",
 * "bad framing", …). A clustered candidate carries them from its pre-author gate run; a brief has
 * no gate run, so it is matched here on its purpose. A heal revises a skill that already exists,
 * so it gets none. Best-effort: a failure to read rejections must not stop authoring.
 */
function rejectionFeedbackFor(candidate) {
  if (candidate.clusterKind === 'heal') return [];
  if (candidate.preAuthor?.priorRejections?.feedback) return candidate.preAuthor.priorRejections.feedback;
  if (!candidate.brief) return [];
  try {
    return matchRejections({ skillName: candidate.skillName, description: candidate.brief.purpose, clusterId: null },
      { policy: rejectionPolicy(getConfig()) }).feedback;
  } catch { return []; }
}

function buildInitialMessages(candidate, sessions, findings = null) {
  const messages = buildInitialMessagesBase(candidate, sessions);
  // Rejection feedback first, then the verified repo findings; with neither, the messages are untouched.
  const section = [rejectionFeedbackSection(rejectionFeedbackFor(candidate)), repoFindingsSection(findings)].filter(Boolean).join('\n\n');
  if (!section) return messages;
  const last = messages[messages.length - 1];
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${section}` }];
}

/** Which revise-prompt mode a candidate uses, or null when it is not a revision of a live skill. */
export function reviseModeFor(candidate) {
  if (candidate.brief) return null;
  if (candidate.clusterKind === 'extend') return 'extend';
  if (candidate.clusterKind === 'consolidate') return 'consolidate';
  if (candidate.clusterKind === 'heal') {
    return String(candidate.clusterId || '').startsWith(CORRECTION_CLUSTER_PREFIX) ? 'correction' : 'heal';
  }
  return null;
}

/** Turn references plus the stored (already redacted) turn head, re-read from the session. */
function correctionRefs(candidate, sessions) {
  const out = [];
  for (const s of sessions) {
    let found = [];
    try { found = correctionsInSession(s, getConfig(), { skillNames: [candidate.skillName] }); } catch { found = []; }
    for (const c of found) {
      if (c.skill !== candidate.skillName) continue;
      const said = String(s.turns?.[c.correctionTurn]?.ask || '').slice(0, 200);
      out.push(`session ${s.sessionId}: ${c.skill} fired in turn ${c.fireTurn} (step ${c.fireStep}); the user redirected the agent here, in turn ${c.correctionTurn} (${c.cls}): ${JSON.stringify(said)}`);
    }
  }
  return out;
}

function liveSkillMd(name) {
  const dir = skillDir(name);
  return dir ? readText(join(dir, 'SKILL.md'), '') : '';
}

function consolidationMembers(candidate) {
  return (candidate.absorbs || []).map((skill) => ({
    skill,
    skillContent: liveSkillMd(skill),
    contractContent: readText(join(evalDir(skill), 'eval-contract.md'), ''),
  }));
}

function buildInitialMessagesBase(candidate, sessions) {
  // A brief-authored candidate has no sessions by construction — a person described it rather than
  // it being distilled from work that happened. Checked FIRST so a brief can never fall through to
  // the cluster prompt, which would render an empty "session data" block and invite the model to
  // fill the gap with invented evidence.
  if (candidate.brief) {
    return buildBriefMessages({
      skillName: candidate.skillName, brief: candidate.brief, guideExcerpt: loadCreatingSkillsGuideExcerpt(),
    });
  }
  const mode = reviseModeFor(candidate);
  if (mode) {
    const liveContent = liveSkillMd(candidate.skillName);
    return buildReviseMessages({
      skillName: candidate.skillName, cluster: candidate, sessions, liveSkillContent: liveContent, mode,
      ...(mode === 'correction' ? { corrections: correctionRefs(candidate, sessions) } : {}),
      ...(mode === 'consolidate' ? { members: consolidationMembers(candidate) } : {}),
    });
  }
  return buildAuthorMessages({
    skillName: candidate.skillName,
    namePending: Boolean(candidate.namePending),
    cluster: candidate,
    sessions,
    motifs: motifsForCandidate(candidate, sessions),
    guideExcerpt: loadCreatingSkillsGuideExcerpt(),
  });
}

/**
 * Run the full authoring loop for one candidate. Injectable `opts.chatCompletion`/
 * `opts.runGates`/`opts.sessions` so tests exercise the real control flow without ever calling
 * a model or the real gate runner.
 */
export async function authorCandidate(candidateId, opts = {}) {
  const config = opts.config ?? getConfig();
  let candidate = getCandidate(candidateId);
  if (!candidate) throw new Error(`candidate not found: ${candidateId}`);

  // The PRE-author gates, enforced HERE rather than only where candidates are created.
  //
  // Every other gate in this pipeline runs after the model has written a skill, which means every
  // rejected draft was already paid for. These run on the cluster, before the call, and they are
  // checked at the one choke point every entry path goes through — the scheduler, the Clusters tab,
  // a CLI call — because a gate only one caller honours is a suggestion. Briefs and heal candidates
  // are exempt by category, and the exemption is returned rather than silently applied.
  const clearance = requirePreAuthorClearance(candidate);
  if (clearance.exempt || clearance.overridden) {
    updateCandidate(candidateId, {
      preAuthorClearance: { ...clearance, at: new Date().toISOString() },
    });
  }

  // Provider selection: models.<job>.provider through the registry (default anthropic).
  const chatFn = opts.chatCompletion ?? (await resolveProvider(config, 'author'));
  const gateFn = opts.runGates ?? realRunGates;
  const allSessions = opts.sessions ?? (await loadFinalizedSessions());
  const sessions = sessionsForCandidate(candidate, allSessions);

  // REPO READ ACCESS. Resolve which configured source repos this run can actually read, and record
  // it on the candidate BEFORE the call — so a moved repo (a stated path that no longer exists) is
  // visible on the record rather than discovered as a silent gap in what the model saw. Briefs have
  // no code to check against, so they never get it.
  const repoAccess = candidate.brief ? { enabled: false, supported: false, available: [], missing: [], skipReason: 'brief', reason: 'brief candidate — no cluster code to read against' }
    : authoringRepoAccess(config, { sessions });
  const baseRecord = {
    enabled: repoAccess.enabled,
    supported: repoAccess.supported,
    provider: repoAccess.provider ?? resolveRunner('author', config).provider ?? null,
    exposed: [],
    missing: repoAccess.missing,
    reason: repoAccess.reason ?? null,
    at: new Date().toISOString(),
  };
  updateCandidate(candidateId, { repoAccess: baseRecord });

  // The candidate enters 'authoring' before exploration so a spend-cap or auth error from it lands in
  // the same failed state as one from the drafting call.
  let current = transition(candidateId, 'authoring');

  // EXPLORATION. A read-only agent checks the repos and returns verified, cited findings; they ride in
  // the first message and (through buildRetryMessages) every retry. exploreRepos never throws except for
  // the monthly cap and auth failures, which would fail the drafting call the same way.
  let findings = null;
  let exploration = { status: 'skipped', reason: repoAccess.skipReason ?? 'disabled', repoContext: false, at: new Date().toISOString() };
  if (repoAccess.supported) {
    updateCandidate(candidateId, { repoAccess: { ...baseRecord, exploration: { status: 'running', reason: null, repoContext: false, at: new Date().toISOString() } } });
    let result;
    try {
      result = await (opts.exploreRepos ?? exploreRepos)(candidate, sessions, repoAccess, config, opts.exploreOpts ?? {});
    } catch (err) {
      transition(candidateId, 'failed', { attempts: current.attempts + 1, failureReason: `${err.name || 'Error'}: ${err.message}` });
      throw err;
    }
    findings = result.findings || null;
    const { repos, ...stats } = result.stats ?? {};
    exploration = { status: result.status, reason: result.reason ?? null, ...stats, repoContext: Boolean(findings) };
    if (findings) {
      updateCandidate(candidateId, { repoFindings: { text: findings, repos: repos ?? [], at: new Date().toISOString() } });
      baseRecord.exposed = repos ?? [];
    }
  }
  updateCandidate(candidateId, { repoAccess: { ...baseRecord, exploration } });
  if (!findings && repoAccess.supported && config.authoring?.explore?.onFailure === 'fail') {
    return transition(candidateId, 'failed', {
      failureReason: `repo exploration ${exploration.status}: ${exploration.reason ?? 'unknown'} (authoring.explore.onFailure is "fail")`,
    });
  }

  let messages = buildInitialMessages(candidate, sessions, findings);
  // The drafting call has no tools; passing repos would only raise its request timeout.
  const repoDirs = [];
  const maxAttempts = config.authoring.maxAttempts;
  const maxCalls = config.authoring.maxCallsPerCandidate;
  let lastGateResult = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (current.attempts >= maxCalls) break;

    // Anything thrown here — an egress block, a network failure, an unparseable response — used to
    // escape with the candidate still marked `authoring`, leaving it stuck in that state forever
    // with no recorded reason. Record the failure, then rethrow so the caller still logs it.
    let response;
    let content;
    let parsed;
    try {
      // Every provider accepts the schema.
      const responseFormat = { type: 'json_schema', schema: AUTHOR_RESPONSE_SCHEMA };
      response = await chatFn({ messages, responseFormat }, { config, candidateId, repoDirs, onProgress: opts.onProgress, job: 'author' });
      content = extractMessageContent(response);

      // Truncation's natural symptom is a baffling one: JSON.parse complains about a stray character
      // because the object was cut off mid-write. Name the real cause instead.
      const finishReason = response?.choices?.[0]?.finish_reason;
      if (finishReason === 'length') {
        const used = response?.usage?.completion_tokens;
        const runner = resolveRunner('author', config);
        const local = runner.kind === 'local';
        throw new Error(
          `model output was truncated (finish_reason: length${used ? `, ${used} completion tokens` : ''}) `
          + `using ${local ? describeRunner(runner.provider, runner.model).label : `the ${runner.provider} provider`}. A SKILL.md does not fit in a `
          + (local
            ? 'truncated response. The program sets its own output limit, so pick another model or a lower effort for the author job in Settings.'
            : 'truncated response. The provider stops at authoring.maxTokens (default 32000), so raise '
              + 'that. Otherwise this is unusual — check the prompt size and the model.'),
        );
      }

      parsed = parseAuthorResponse(content);
    } catch (err) {
      transition(candidateId, 'failed', {
        attempts: current.attempts + 1,
        failureReason: `${err.name || 'Error'}: ${err.message}`,
        gateResult: lastGateResult,
      });
      throw err;
    }

    // An unattended candidate is created under a slug of its cluster id. The model names it: the
    // first usable `name` it returns replaces the slug. A rejected name leaves the slug in place,
    // which the schema gate then fails on its naming rule, so the retry prompt says why.
    if (current.namePending && typeof parsed.name === 'string') {
      const r = renameCandidate(candidateId, parsed.name.trim(), { skillExists: (n) => !isNewSkill(n) });
      if (r.renamed) {
        const oldDir = stagingSkillDir(candidateId, candidate.skillName);
        if (existsSync(oldDir)) rmSync(oldDir, { recursive: true, force: true });
        candidate = r.candidate;
        current = r.candidate;
      } else {
        updateCandidate(candidateId, { nameRejected: r.reason });
      }
    }

    const staged = withContractRepos(reviseModeFor(candidate) ? withLiveEvals(parsed.files, candidate.skillName) : parsed.files, sessions);
    writeStagedSkill(candidateId, candidate.skillName, staged);
    const stagedDir = stagingSkillDir(candidateId, candidate.skillName);
    // `requireTests: true` is what makes Tests gate BLOCKING here.
    //
    // The system prompt has always told the model "you MUST ship at least one test — this is a
    // blocking gate, not a nicety", and it was not one: `runGates` marks Tests gate advisory unless the
    // caller asks, and this caller did not. The first real authored skill duly reached
    // `awaiting_review` with `testsGate: FAIL — no parseable test found` sitting inside an
    // `overallPass: true`. A gate the prompt claims exists and the code does not enforce is worse
    // than no gate: it makes the draft look measured.
    //
    // Failing here is not a dead end — the loop feeds gate failures straight back into the retry
    // prompt, and the prompt now carries the exact machine-read test format (see prompt.mjs), so a
    // model that gets it wrong is told precisely what was wrong with it.
    const gateResult = await gateFn(stagedDir, candidate.skillName, {
      candidateId, requireTests: true,
      ...(candidate.clusterKind === 'consolidate' ? { clusterKind: 'consolidate', absorbs: candidate.absorbs || [] } : {}),
    });
    lastGateResult = gateResult;

    current = transition(candidateId, 'gated', {
      attempts: current.attempts + 1,
      gateResult,
      rationale: parsed.rationale,
    });

    // NOTHING is committed or pushed here. Authoring produces a STAGED DRAFT only.
    //
    // This used to call pushCandidateBranch on every attempt, which created a git branch, committed
    // the draft onto it, and — whenever GH_TOKEN was set — pushed it to origin, all BEFORE a human
    // saw the candidate. The approval gate governed only whether a skill went live in the library,
    // so unreviewed machine-named branches could and did reach the shared remote. Branch creation is
    // now part of approving (see the approve route), which is what the design always claimed.
    //
    // What that cost: `git log <branch>` no longer records the failed attempts. The attempt history
    // is still kept — `attempts`, `gateResult` and `failureReason` on the candidate record, plus the
    // per-run log — it just is not a branch, because a branch is a shared artifact and a rejected
    // draft should not leave one behind.

    // The finish line is the APPROVAL bar, not `overallPass`. overallPass leaves the advisory rows
    // out by design, and approval requires them for a candidate — so stopping at overallPass sent
    // every draft to review already failing checks it had never been told about (size band,
    // failure-mode line, …), for the reviewer to Auto-fix by hand.
    if (meetsFreeApprovalBar(gateResult)) {
      return transition(candidateId, 'awaiting_review');
    }

    if (attempt < maxAttempts && current.attempts < maxCalls) {
      messages = buildRetryMessages(messages, content, gateResult);
      current = transition(candidateId, 'authoring');
    }
  }

  // Out of attempts. A draft that clears every BLOCKING gate still goes to review — its remaining
  // advisory gaps are listed there and Auto-fix can take them — rather than being thrown away.
  if (lastGateResult?.overallPass) {
    return transition(candidateId, 'awaiting_review');
  }
  return transition(candidateId, 'failed', {
    failureReason: 'exhausted authoring attempts without a passing gate result',
    gateResult: lastGateResult,
  });
}
