import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { authorCandidate, parseAuthorResponse } from '../lib/author.mjs';
import { buildAuthorMessages } from '../lib/prompt.mjs';
import { createCandidate, getCandidate } from '../lib/candidates.mjs';

/** A cleared pre-author gate result. Authoring refuses to make the paid model call without one —
 *  see lib/pre-author-gates.mjs — so every fixture that expects to reach the model carries it. */
const CLEARED = { pass: true, blocking: [], warnings: [], checks: [], support: 3, daySupport: 2 };
import { candidatePath, stagingSkillDir, SKILLS_DIR } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

/** Authoring no longer touches git at all — branch creation moved behind approval. Kept as an
 *  accepted-and-ignored option so existing callers passing it do not break. */
const noopPush = async (id, { candidate }) => candidate;

function testConfig(overrides = {}) {
  return {
    authoring: { enabled: true, maxAttempts: 3, maxCallsPerCandidate: 6, ...overrides },
  };
}

function fakeChatResponse(content) {
  return { choices: [{ message: { content } }], usage: { total_tokens: 10 } };
}

function goodFiles(skillName) {
  return [{
    path: 'SKILL.md',
    content: `---
name: ${skillName}
description: |
  A thorough description well past one hundred characters so the length check clears easily.
  Use when the user asks for X. Triggers on Y. Do NOT use for Z — hand off to that skill.
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    category: engineering
    tags:
      - engineering
      - testing
    lastReviewed: "2026-08-18"
---
## Procedure
1. Do it.
## Constraints
- NEVER skip it.
## Output
Returns a summary.
`,
  }];
}

function cleanup(candidate) {
  rmSync(candidatePath(candidate.id), { force: true });
  rmSync(stagingSkillDir(candidate.id, candidate.skillName), { recursive: true, force: true });
}


test('authorCandidate: a first-try passing draft reaches awaiting_review in one attempt', async (t) => {
  const skillName = `ms-test-firsttry-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => cleanup(candidate));

  let calls = 0;
  const chatCompletion = async () => { calls += 1; return fakeChatResponse(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' })); };
  const runGates = async () => ({ overallPass: true, structureScore: 92, passingScore: 85, rows: [] });

  const result = await authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates, pushCandidateBranch: noopPush, sessions: [] });
  assert.equal(result.status, 'awaiting_review');
  assert.equal(result.attempts, 1);
  assert.equal(calls, 1);
});

test('authorCandidate: a failing draft retries with feedback, then passes on attempt 2', async (t) => {
  const skillName = `ms-test-retry-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => cleanup(candidate));

  const seenMessageCounts = [];
  const chatCompletion = async ({ messages }) => {
    seenMessageCounts.push(messages.length);
    return fakeChatResponse(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' }));
  };
  let gateCalls = 0;
  const runGates = async () => {
    gateCalls += 1;
    return gateCalls === 1
      ? { overallPass: false, structureScore: 60, passingScore: 85, rows: [{ id: 'structure.trigger.negative', label: 'x', pass: false }] }
      : { overallPass: true, structureScore: 90, passingScore: 85, rows: [] };
  };

  const result = await authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates, pushCandidateBranch: noopPush, sessions: [] });
  assert.equal(result.status, 'awaiting_review');
  assert.equal(result.attempts, 2);
  assert.equal(gateCalls, 2);
  assert.ok(seenMessageCounts[1] > seenMessageCounts[0], 'the second call must carry the retry feedback (more messages)');
});

test('authorCandidate: exhausting maxAttempts with a persistently failing gate lands on failed', async (t) => {
  const skillName = `ms-test-exhausted-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => cleanup(candidate));

  const chatCompletion = async () => fakeChatResponse(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' }));
  const runGates = async () => ({ overallPass: false, structureScore: 40, passingScore: 85, rows: [{ id: 'x', label: 'x', pass: false }] });

  const result = await authorCandidate(candidate.id, { config: testConfig({ maxAttempts: 2 }), chatCompletion, runGates, pushCandidateBranch: noopPush, sessions: [] });
  assert.equal(result.status, 'failed');
  assert.equal(result.attempts, 2);
  assert.equal(getCandidate(candidate.id).status, 'failed');
});

test('authorCandidate on a heal cluster reads the LIVE skill before revising', async (t) => {
  const skillName = 'write-skill-contract'; // a real, existing shipped skill — read-only reference
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'heal' });
  t.after(() => cleanup(candidate));
  assert.equal(candidate.kind, 'bug_fixed');

  let capturedMessages = null;
  const chatCompletion = async ({ messages }) => { capturedMessages = messages; return fakeChatResponse(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' })); };
  const runGates = async () => ({ overallPass: true, structureScore: 90, passingScore: 85, rows: [] });

  await authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates, pushCandidateBranch: noopPush, sessions: [] });
  assert.match(capturedMessages[1].content, /Write a skill's eval-contract/, 'the live skill content must be in the prompt');
});

test('parseAuthorResponse rejects malformed JSON and a missing files array', () => {
  assert.throws(() => parseAuthorResponse('not json'));
  assert.throws(() => parseAuthorResponse(JSON.stringify({ rationale: 'x' })));
  assert.throws(() => parseAuthorResponse(JSON.stringify({ files: [] })));
});

test('parseAuthorResponse tolerates a markdown code fence around the JSON', () => {
  // Observed from anthropic-claude-4-6-sonnet even WITH response_format: json_object — the reply
  // began "```json\n{" and JSON.parse rejected it before the content was ever examined.
  const payload = { files: [{ path: 'SKILL.md', content: 'body' }], rationale: 'r' };
  const fenced = '```json\n' + JSON.stringify(payload) + '\n```';
  const bare = '```\n' + JSON.stringify(payload) + '\n```';

  assert.deepEqual(parseAuthorResponse(fenced).files, payload.files);
  assert.deepEqual(parseAuthorResponse(bare).files, payload.files);
  assert.deepEqual(parseAuthorResponse(JSON.stringify(payload)).files, payload.files, 'unfenced still works');
});

test('a failing model call marks the candidate failed instead of leaving it stuck in authoring', async (t) => {
  // Regression: an egress block (or any throw) escaped with the candidate still `authoring`, so it
  // sat in that state forever with no recorded reason.
  const skillName = `stuck-probe-${randomHex(4)}`;
  const candidate = createCandidate({
    skillName, clusterId: `c-${randomHex(4)}`, clusterKind: 'authoring', sourceSessionIds: [], sourceDocs: [], preAuthor: CLEARED,
  });
  t.after(() => {
    rmSync(candidatePath(candidate.id), { force: true });
    rmSync(stagingSkillDir(candidate.id, skillName), { recursive: true, force: true });
  });

  const chatCompletion = async () => { throw new Error('egress blocked: entropy-near-keyword:1'); };
  await assert.rejects(
    () => authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates: async () => ({}), sessions: [] }),
    /egress blocked/,
  );

  const after = getCandidate(candidate.id);
  assert.equal(after.status, 'failed', 'not left in "authoring"');
  assert.match(after.failureReason, /egress blocked/, 'and the reason is recorded');
});

test('a truncated response fails with the real cause, not a JSON parse error', async (t) => {
  const skillName = `trunc-probe-${randomHex(4)}`;
  const candidate = createCandidate({
    skillName, clusterId: `c-${randomHex(4)}`, clusterKind: 'authoring', sourceSessionIds: [], sourceDocs: [], preAuthor: CLEARED,
  });
  t.after(() => {
    rmSync(candidatePath(candidate.id), { force: true });
    rmSync(stagingSkillDir(candidate.id, skillName), { recursive: true, force: true });
  });

  // A response cut off mid-JSON: exactly what the 2048-token cap produces.
  const chatCompletion = async () => ({
    choices: [{ finish_reason: 'length', message: { content: '```json\n{"files":[{"path":"SKI' } }],
    usage: { completion_tokens: 2048 },
  });

  await assert.rejects(
    () => authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates: async () => ({}), sessions: [] }),
    (err) => /truncated/.test(err.message) && /2048/.test(err.message) && !/not valid JSON/.test(err.message),
    'the error must name truncation and the cap, not blame the JSON',
  );
  assert.equal(getCandidate(candidate.id).status, 'failed');
});

test('parseAuthorResponse extracts JSON from a <think> block, the shape reasoning_effort produces', () => {
  // Enabling reasoning_effort is what lifts the gateway's 2048-token output cap on Anthropic models,
  // and it makes them prepend a visible thinking block. So this is the NORMAL reply shape now, not
  // an edge case: '<think>The user wants me to return only JSON.</think>{"files":[...]}'.
  const payload = { files: [{ path: 'SKILL.md', content: 'body' }], rationale: 'r' };
  const json = JSON.stringify(payload);

  for (const [label, text] of [
    ['think + json', `<think>The user wants JSON.</think>${json}`],
    ['think + newline + json', `<think>reasoning\nmore reasoning</think>\n${json}`],
    ['think + fenced json', `<think>r</think>\n\`\`\`json\n${json}\n\`\`\``],
    ['prose preamble', `Here is the result:\n${json}`],
    ['unchanged plain json', json],
  ]) {
    assert.deepEqual(parseAuthorResponse(text).files, payload.files, label);
  }
});

test('authoring creates NO git branch — nothing reaches git before a human approves', async (t) => {
  // The flaw this closes: authorCandidate used to commit the draft to a branch on EVERY attempt and
  // push it to origin whenever GH_TOKEN was set — before review. The approval gate governed only
  // whether a skill went live in the library, so unreviewed machine-named branches reached the
  // shared remote, and rejected drafts left branches behind.
  const { execFileSync } = await import('node:child_process');
  const { REPO_ROOT } = await import('../lib/paths.mjs');
  const branches = () => execFileSync('git', ['branch', '--list', 'feature/*'],
    { cwd: REPO_ROOT, encoding: 'utf8' }).trim();

  const before = branches();
  const skillName = `ms-nobranch-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => cleanup(candidate));

  const result = await authorCandidate(candidate.id, {
    config: testConfig(),
    chatCompletion: async () => fakeChatResponse(JSON.stringify({ kind: 'new', rationale: 'r', files: goodFiles(skillName) })),
    runGates: async () => ({ overallPass: true, structureScore: 100, rows: [] }),
    sessions: [],
  });

  assert.equal(result.status, 'awaiting_review', 'the draft is staged and awaiting a human');
  assert.equal(branches(), before, 'and NO branch was created');
  // The draft still exists — it lives in staging, which is the source of truth, not a branch.
  assert.ok(getCandidate(candidate.id));
});

/**
 * The gap this closes, found by authoring a real skill.
 *
 * The system prompt has always said "you MUST ship at least one test — this is a blocking gate, not
 * a nicety". It was not one: `runGates` marks Tests gate advisory unless the caller passes
 * `requireTests`, and `authorCandidate` did not. The first real authored draft reached
 * `awaiting_review` carrying `testsGate: FAIL — no parseable test found` inside an `overallPass: true`,
 * because the model had written prose headings where the parser needs `<!-- INPUT:START -->`
 * markers — which the prompt never showed it. A gate the prompt claims and the code does not
 * enforce is worse than no gate: it makes an unmeasurable draft look measured.
 */
test('authoring asks for Tests gate to be BLOCKING, so a draft with no parseable test cannot pass', async (t) => {
  const skillName = `gatet-probe-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => {
    rmSync(candidatePath(candidate.id), { force: true });
    rmSync(stagingSkillDir(candidate.id, skillName), { recursive: true, force: true });
  });

  const chatCompletion = async () => ({ choices: [{ message: { content: JSON.stringify({ files: [{ path: 'SKILL.md', content: 'draft' }] }) } }] });
  const seen = [];
  const runGates = async (dir, name, opts) => {
    seen.push(opts);
    return { overallPass: true, rows: [] };
  };
  await authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates, sessions: [] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].requireTests, true,
    'without this Tests gate is advisory and a testless draft reaches the review queue');
});

test('the author prompt carries the machine-read test format, not just an instruction to write one', () => {
  const [, user] = buildAuthorMessages({
    skillName: 'demo-skill',
    cluster: { clusterId: 'c1', occurrences: 2, repoName: 'web-app' },
    sessions: [],
  });
  // The three things a parseable test needs. The first draft authored for real had none of them,
  // and the prompt's own closing line was "follow the format of an existing test if one was shown
  // to you" — none ever was.
  assert.match(user.content, /^name:/m, 'YAML frontmatter, not HTML comments');
  assert.match(user.content, /^## Task$/m);
  assert.match(user.content, /^## Expect$/m);
  // And the fixtures, which are sections of the SAME file. A prompt describing either retired
  // layout produces a draft whose fixtures nothing reads.
  assert.match(user.content, /^## Positive$/m);
  // The negative is OPTIONAL now — the template is positive-only, but the prompt must still name
  // the negative as an option so an author who wants the stronger check knows it exists.
  assert.match(user.content, /Negative/);
  assert.match(user.content, /OPTIONAL/);
  assert.ok(!/fixture-root|INPUT:START|tests\/fixtures\//.test(user.content),
    'no retired format may be taught');
});

const REPO_ACCESS = { available: [{ name: 'web-app', path: '/r/web-app' }], missing: [] };
const exploreCfg = (explore = {}) => testConfig({ explore: { enabled: true, repos: 'all', onFailure: 'blind', ...explore } });
const FINDINGS = '- Config lives in src/config.js. web-app:src/config.js:3';
const okExplore = (calls = []) => async (...args) => {
  calls.push(args);
  return { findings: FINDINGS, status: 'ok', reason: null, stats: { stopReason: 'end', turns: 3, tokens: 100, costUsd: 0.1, model: 'm', sandbox: 'in-process', findingsChars: FINDINGS.length, citationsKept: 1, citationsDropped: 0, transcript: '/t', at: 'now', repos: ['web-app'] } };
};
const skipExplore = (reason = 'no_repos') => async () => ({ findings: null, status: 'skipped', reason, stats: { repos: [], at: 'now' } });
// authoringRepoAccess reads the real Settings repo list; the tests inject the explorer, so only 'supported' matters.
const runAuthor = async (t, { config, exploreRepos, gateFails = 0, candidate: cand = {}, sessions = [] } = {}) => {
  const skillName = `ms-test-explore-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED, ...cand });
  t.after(() => cleanup(candidate));
  const seen = [];
  const chatCompletion = async (req, o) => { seen.push({ messages: req.messages, repoDirs: o.repoDirs }); return fakeChatResponse(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' })); };
  let n = 0;
  const runGates = async () => (n++ < gateFails
    ? { overallPass: false, structureScore: 40, passingScore: 85, rows: [{ id: 'structure.x', label: 'x', pass: false }] }
    : { overallPass: true, structureScore: 92, passingScore: 85, rows: [] });
  const out = await authorCandidate(candidate.id, { config, chatCompletion, runGates, pushCandidateBranch: noopPush, sessions, exploreRepos });
  return { out, seen, id: candidate.id };
};

test('authorCandidate: exploration disabled records a skip, calls no explorer, and passes repoDirs []', async (t) => {
  let called = 0;
  const { seen, id } = await runAuthor(t, { config: testConfig(), exploreRepos: async () => { called++; } });
  assert.equal(called, 0);
  assert.deepEqual(seen[0].repoDirs, []);
  const rec = getCandidate(id).repoAccess;
  assert.equal(rec.supported, false);
  assert.equal(rec.exploration.status, 'skipped');
  assert.equal(rec.exploration.reason, 'disabled');
  assert.equal(rec.exploration.repoContext, false);
});

test('authorCandidate: verified findings reach the first message and every retry; the record and candidate keep them', async (t) => {
  // authoringRepoAccess lists the machine's repos; the injected explorer decides what happens next.
  const calls = [];
  const { seen, id } = await runAuthor(t, { config: exploreCfg(), exploreRepos: okExplore(calls), gateFails: 1 });
  assert.equal(calls.length, 1, 'explored once, not per attempt');
  assert.equal(seen.length, 2, 'one retry');
  for (const s of seen) {
    const all = s.messages.map((m) => m.content).join('\n');
    assert.match(all, /<repo_findings>\n- Config lives in src\/config\.js\. web-app:src\/config\.js:3\n<\/repo_findings>/);
    assert.match(all, /What the source repositories show/);
    assert.deepEqual(s.repoDirs, []);
  }
  const c = getCandidate(id);
  assert.equal(c.repoFindings.text, FINDINGS);
  assert.deepEqual(c.repoFindings.repos, ['web-app']);
  const ex = c.repoAccess.exploration;
  assert.equal(ex.status, 'ok');
  assert.equal(ex.repoContext, true);
  assert.equal(ex.turns, 3);
  assert.equal(ex.costUsd, 0.1);
  assert.equal(ex.transcript, '/t');
  assert.deepEqual(c.repoAccess.exposed, ['web-app']);
});

test('authorCandidate: a skipped or failed exploration leaves the messages byte-identical to the disabled run', async (t) => {
  const base = await runAuthor(t, { config: testConfig(), exploreRepos: null });
  for (const exploreRepos of [skipExplore('no_repos'), async () => ({ findings: null, status: 'failed', reason: 'no_verified_findings', stats: { at: 'now' } })]) {
    const r = await runAuthor(t, { config: exploreCfg(), exploreRepos });
    // Different skill names per run; compare with the name normalised.
    const norm = (run) => JSON.stringify(run.seen[0].messages).replace(/ms-test-[a-z]+-[0-9a-f]+/g, 'NAME');
    assert.equal(norm(r), norm(base));
    const c = getCandidate(r.id);
    assert.equal(c.repoFindings, undefined);
    assert.equal(c.repoAccess.exploration.repoContext, false);
    assert.equal(c.status, 'awaiting_review');
  }
});

test("authorCandidate: onFailure 'fail' fails the candidate with the reason and makes no drafting call", async (t) => {
  const { out, seen } = await runAuthor(t, { config: exploreCfg({ onFailure: 'fail' }), exploreRepos: skipExplore('spend_headroom') });
  assert.equal(out.status, 'failed');
  assert.match(out.failureReason, /spend_headroom/);
  assert.equal(seen.length, 0);
});

test('authorCandidate: a spend-cap or auth error from the explorer fails the candidate and rethrows', async (t) => {
  const skillName = `ms-test-explore-throw-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => cleanup(candidate));
  await assert.rejects(authorCandidate(candidate.id, {
    config: exploreCfg(), sessions: [], pushCandidateBranch: noopPush, chatCompletion: async () => assert.fail('no draft call'),
    exploreRepos: async () => { throw Object.assign(new Error('no key'), { code: 'auth' }); },
  }), /no key/);
  const c = getCandidate(candidate.id);
  assert.equal(c.status, 'failed');
  assert.match(c.failureReason, /no key/);
});

test('authorCandidate: a brief candidate never explores', async (t) => {
  let called = 0;
  const { id } = await runAuthor(t, {
    config: exploreCfg(), exploreRepos: async () => { called++; },
    candidate: { clusterId: null, clusterKind: 'brief', brief: { purpose: 'do a thing', steps: 'a', constraints: 'b' } },
  });
  assert.equal(called, 0);
  assert.equal(getCandidate(id).repoAccess.exploration.reason, 'brief');
});

// ─── the finish line is the approval bar ─────────────────────────────────────

test('authoring keeps going while an APPROVAL-required advisory check fails, and stops once it passes', async (t) => {
  // Found live: authoring stopped at overallPass, which leaves advisory rows out, so every draft
  // reached review failing checks approval requires (size band, failure-mode line) — fixed by hand.
  const skillName = `ms-test-bar-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => cleanup(candidate));

  const retryPrompts = [];
  const chatCompletion = async ({ messages }) => {
    retryPrompts.push(messages[messages.length - 1].content);
    return fakeChatResponse(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' }));
  };
  let gateCalls = 0;
  const failureMode = { id: 'advisory.content.failureMode', label: 'Advisory — says what to do when uncertain or when a step fails', advisory: true, pass: false,
    hint: 'name the failure it prevents and what the agent should do instead of guessing' };
  const runGates = async () => {
    gateCalls += 1;
    return gateCalls === 1
      ? { overallPass: true, structureScore: 95, passingScore: 85, rows: [failureMode] }
      : { overallPass: true, structureScore: 95, passingScore: 85, rows: [{ ...failureMode, pass: true }] };
  };

  const result = await authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates, sessions: [] });
  assert.equal(result.status, 'awaiting_review');
  assert.equal(result.attempts, 2, 'a draft passing overallPass but failing an approval check is re-authored');
  assert.match(retryPrompts[1], /content\.failureMode/);
  assert.match(retryPrompts[1], /fix:/, 'the retry carries the same remediation Auto-fix sends');
});

test('out of attempts with only advisory gaps left: the draft still goes to review, not to failed', async (t) => {
  const skillName = `ms-test-bar-out-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: CLEARED });
  t.after(() => cleanup(candidate));
  let calls = 0;
  const chatCompletion = async () => { calls += 1; return fakeChatResponse(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' })); };
  const runGates = async () => ({ overallPass: true, structureScore: 95, passingScore: 85,
    rows: [{ id: 'advisory.budget', label: 'Advisory — between 400 and 2000 tokens', advisory: true, pass: false }] });

  const result = await authorCandidate(candidate.id, { config: testConfig({ maxAttempts: 2 }), chatCompletion, runGates, sessions: [] });
  assert.equal(result.status, 'awaiting_review');
  assert.equal(calls, 2, 'bounded by maxAttempts');
});

test('the authoring prompt names the checks approval requires, from the check definitions', async () => {
  const { approvalChecksSection } = await import('../lib/prompt.mjs');
  const { ADVISORY_CHECKS, ANTI_PATTERNS } = await import('../lib/skill-eval.mjs');
  const section = approvalChecksSection();
  for (const c of ADVISORY_CHECKS) assert.ok(section.includes(c.label), `missing: ${c.label}`);
  for (const a of ANTI_PATTERNS) assert.ok(section.includes(a.label), `missing anti-pattern: ${a.label}`);
  const msgs = buildAuthorMessages({ skillName: 's', cluster: { key: 'k', repoName: 'r', occurrences: 3 }, sessions: [], guideExcerpt: '' });
  assert.ok(msgs.map((m) => m.content).join('\n').includes(section));
});

test('a draft of similar work to a rejected one is told the reviewer\'s reason in its prompt', async (t) => {
  const skillName = `ms-test-rejfb-${randomHex(4)}`;
  const priorRejections = { blocking: [], feedback: [{ skillName: 'old-narrow-skill', reasonCode: 'too-narrow', reasonLabel: 'Too narrow — generalize it', note: 'only covered one repo' }] };
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring', preAuthor: { ...CLEARED, priorRejections } });
  t.after(() => cleanup(candidate));
  let prompt = '';
  const chatCompletion = async ({ messages }) => {
    prompt = messages.map((m) => m.content).join('\n');
    return fakeChatResponse(JSON.stringify({ files: goodFiles(skillName), rationale: 'r' }));
  };
  const runGates = async () => ({ overallPass: true, structureScore: 95, passingScore: 85, rows: [] });
  await authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates, sessions: [] });
  assert.match(prompt, /old-narrow-skill/);
  assert.match(prompt, /only covered one repo/);
  assert.match(prompt, /GENERAL procedure/);
});

// ---- revise modes: extend / consolidate / correction -------------------------------------------

function liveSkill(name, body, contract) {
  const dir = join(SKILLS_DIR, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), body);
  if (contract) writeFileSync(join(dir, 'eval-contract.md'), contract);
  return () => rmSync(dir, { recursive: true, force: true });
}

async function authorWith(candidate, sessions = []) {
  let captured = null;
  const chatCompletion = async ({ messages }) => { captured = messages; return fakeChatResponse(JSON.stringify({ files: goodFiles(candidate.skillName), rationale: 'r' })); };
  let staged = null;
  const runGates = async (dir) => { staged = readdirSync(dir); return { overallPass: true, structureScore: 90, passingScore: 85, rows: [] }; };
  await authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates, pushCandidateBranch: noopPush, sessions });
  return { messages: captured, staged };
}

test('authorCandidate: an extend candidate uses revise mode extend and carries the live eval contract', async (t) => {
  const name = `ms-test-ext-${randomHex(4)}`;
  t.after(liveSkill(name, 'LIVE-EXT-BODY marker', '---\nname: x\n---\nLIVE-CONTRACT'));
  const candidate = createCandidate({ skillName: name, clusterId: 'c-ext', clusterKind: 'extend', preAuthor: CLEARED, reviseTarget: { skill: name, overlap: 0.7 } });
  t.after(() => cleanup(candidate));
  assert.equal(candidate.kind, 'revised');
  const { messages, staged } = await authorWith(candidate);
  assert.match(messages[0].content, /MODE extend/);
  assert.match(messages[1].content, /LIVE-EXT-BODY marker/);
  assert.ok(staged.includes('eval-contract.md'), 'live eval-contract carried into the staged draft');
});

test('authorCandidate: a consolidate candidate shows every absorbed skill and its contract', async (t) => {
  const target = `ms-test-tgt-${randomHex(4)}`;
  const a = `ms-test-abs-a-${randomHex(4)}`;
  const b = `ms-test-abs-b-${randomHex(4)}`;
  t.after(liveSkill(target, 'TARGET-BODY'));
  t.after(liveSkill(a, 'ABSORBED-A-BODY', 'CONTRACT-A must_mention'));
  t.after(liveSkill(b, 'ABSORBED-B-BODY', 'CONTRACT-B must_mention'));
  const candidate = createCandidate({ skillName: target, clusterId: `consolidate::${target}`, clusterKind: 'consolidate', absorbs: [a, b] });
  t.after(() => cleanup(candidate));
  const { messages } = await authorWith(candidate);
  assert.match(messages[0].content, /MODE consolidate/);
  for (const marker of ['ABSORBED-A-BODY', 'CONTRACT-A', 'ABSORBED-B-BODY', 'CONTRACT-B', 'TARGET-BODY']) assert.match(messages[1].content, new RegExp(marker));
});

test('authorCandidate: a correction:: heal uses mode correction with turn references; a plain heal stays heal', async (t) => {
  const name = `ms-test-cor-${randomHex(4)}`;
  t.after(liveSkill(name, 'COR-LIVE-BODY'));
  const session = {
    sessionId: 'sess-cor', repoName: 'r', finalizedAt: new Date().toISOString(),
    steps: [{ tool: 'Skill', input: { skill: name } }],
    turns: [{ ask: 'do the thing', stepRuns: [[0, 0]] }, { ask: "no, use the staging DB" }],
  };
  const cor = createCandidate({ skillName: name, clusterId: `correction::${name}`, clusterKind: 'heal', sourceSessionIds: ['sess-cor'] });
  t.after(() => cleanup(cor));
  const r1 = await authorWith(cor, [session]);
  assert.match(r1.messages[0].content, /MODE correction/);
  assert.match(r1.messages[1].content, /Correction turn references/);

  const heal = createCandidate({ skillName: name, clusterId: 'heal::x', clusterKind: 'heal' });
  t.after(() => cleanup(heal));
  const r2 = await authorWith(heal);
  assert.match(r2.messages[0].content, /MODE heal/);
});

test('authorCandidate: a consolidate candidate passes clusterKind and absorbs to runGates', async (t) => {
  const target = `ms-test-tgt-${randomHex(4)}`;
  const a = `ms-test-abs-a-${randomHex(4)}`;
  t.after(liveSkill(target, 'TARGET-BODY'));
  t.after(liveSkill(a, 'A-BODY', 'CONTRACT-A'));
  const candidate = createCandidate({ skillName: target, clusterId: `consolidate::${target}`, clusterKind: 'consolidate', absorbs: [a] });
  t.after(() => cleanup(candidate));
  let opts = null;
  const chatCompletion = async () => fakeChatResponse(JSON.stringify({ files: goodFiles(target), rationale: 'r' }));
  const runGates = async (dir, name, o) => { opts = o; return { overallPass: true, structureScore: 90, passingScore: 85, rows: [] }; };
  await authorCandidate(candidate.id, { config: testConfig(), chatCompletion, runGates, pushCandidateBranch: noopPush, sessions: [] });
  assert.equal(opts.clusterKind, 'consolidate');
  assert.deepEqual(opts.absorbs, [a]);
});
