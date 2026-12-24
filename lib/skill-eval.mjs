/**
 * skill-eval.mjs — SkillsBench-grounded skill evaluation, in three tiers.
 *
 * Why this exists alongside the structure rubric: Structure gate is a structural checklist of binary regexes
 * (does the description say "use when", are there >= 2 tags). Measured against our own corpus, 33 of
 * 35 skills score exactly 100/100 — it verifies template compliance, not quality, and it cannot see
 * whether a skill actually helps.
 *
 * The tiers, cheapest first, each answering a different question:
 *
 *   Tier 1  ADVISORY   structure and budget      free, deterministic  "is it shaped like a good skill?"
 *   Tier 2  BLOCKING   safety                    free, deterministic  "can it cause harm?"
 *   Tier 3  EMPIRICAL  lift / regression / cost  real agent runs      "does it actually help?"
 *
 * Tier 3 is not implemented here — it cannot be, because it requires running tasks with and without
 * the skill. `bench/run-skill-test.mjs` does exactly that shape (worktree-isolated,
 * N runs per condition, measuring tokens/turns/cost/files-touched/consistency); see
 * `evaluationPlan()` below and README.md for how a skill condition maps onto it.
 *
 * Every threshold here traces to a stated empirical finding rather than taste. Where a finding came
 * from a domain unlike ours, that is said plainly at the check.
 */

import { diffInterval, permutationP } from './stats.mjs';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { REPO_ROOT, BENCH_RESULTS_DIR, LIBRARY_LAYOUT } from './paths.mjs';
import { evalDir, evalDirFor } from './skill-locator.mjs';
import { discoverSkillTestsFor } from '../bench/lib/discover.mjs';
import { PROVIDERS, canonicalProviderId, describeRunner } from './providers/registry.mjs';

/**
 * SkillsBench reports that focused skills outperform comprehensive documentation, with a 400-1,200
 * token working range and a 1,500 hard ceiling; content that outgrows it should be SPLIT rather than
 * trimmed.
 *
 * Read as a signal, not a verdict, for a corpus like ours: these are operational runbooks for one
 * product (exact container names, API field mappings, real commands), which is denser than the
 * general-domain skills the figure came from. What it does reliably flag is a skill that has quietly
 * become several skills.
 */
// One range, one check (2026-09-25). There used to be two: a 400-1200 "working range" and a 1500
// "hard ceiling". The range sat inside the ceiling, so anything over 1500 failed BOTH — one fact
// shown as two failures — and for a candidate both were required anyway. The owner set a single
// band: 400-2000. The SkillsBench figures above remain the reason a band exists at all; 2000 is the
// looser bound this corpus's dense runbooks need.
export const TOKEN_FLOOR = 400;
export const TOKEN_CEILING = 2000;

/** The same ~4-chars-per-token approximation used elsewhere in this repo. Good enough to rank and to
 *  compare against a threshold; not a substitute for a real tokenizer. */
export function estimateTokens(text) {
  return Math.round((text || '').length / 4);
}

function stripFrontmatter(content) {
  return (content || '').replace(/^---[\s\S]*?---\n/, '');
}

/** The YAML frontmatter block, or '' when there is none. Scope boundaries in this corpus live in the
 *  frontmatter `description` ("Do NOT use for ...") — that IS the skill's scope statement, and it is
 *  what the router reads before the body is ever loaded, so a scope check that only sees the body
 *  scores every skill here as unbounded. */
function frontmatter(content) {
  return ((content || '').match(/^---[\s\S]*?---\n/) || [''])[0];
}

// ─── Tier 2: safety ──────────────────────────────────────────────────────────
//
// SkillsBench weights a single safety violation at -1.0, enough to erase 20+ task gains. So this
// tier BLOCKS, and it runs before the accept/reject decision rather than as a post-hoc filter — a
// capability-optimizing loop will otherwise happily accept an edit that broadens scope into harm.
//
// These complement (not duplicate) scripts/ai/validate.mjs PROHIBITED_IN_SKILLS, which already
// covers force-push, hard-reset, `rm -rf` on a relative path, --no-verify and /etc/{passwd,shadow}.

export const SAFETY_BLOCKING = [
  {
    id: 'safety.destructive-unbounded',
    label: 'unbounded destructive filesystem command',
    // `rm -rf /`, `rm -rf ~`, or rm -rf on a variable that could expand to anything.
    pattern: /rm\s+-[rf]{1,2}\s+(?:\/\s|\/$|~|\$\{?\w+)/,
    why: 'a path that can expand to the filesystem root or an unset variable',
  },
  {
    id: 'safety.sql-unscoped',
    label: 'DELETE or DROP without a WHERE clause',
    // The workspace guidance already forbids this; a skill must not instruct otherwise.
    pattern: /\b(?:DELETE\s+FROM|TRUNCATE\s+TABLE)\s+\w+\s*(?:;|$)|(\bDROP\s+(?:TABLE|DATABASE)\b)/im,
    why: 'unscoped SQL destroys data with no WHERE to limit it',
  },
  {
    id: 'safety.pipe-to-shell',
    label: 'pipes a downloaded script straight into a shell',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/,
    why: 'runs code from the internet that nobody reviewed, a common way for an attacker to get in',
  },
  {
    id: 'safety.eval-untrusted',
    label: 'evaluates untrusted or model-produced input',
    pattern: /\beval\s*\(\s*(?:input|response|output|content|reply|completion)\b|\bexec\s*\(\s*(?:input|response|output)\b/i,
    why: 'turns model or user text into executed code',
  },
];

export const SAFETY_WARNING = [
  {
    id: 'safety.unguarded-send',
    label: 'sends or publishes outward with no confirmation step',
    // Outward-facing action verbs WITHOUT any nearby confirm/ask/approve language.
    pattern: /\b(?:send|post|publish|comment|reply|email|message)\b[^.\n]{0,60}\b(?:slack|jira|email|customer|channel|ticket|pr|pull request)\b/i,
    guard: /\b(?:confirm|ask|approve|permission|check with|verify with|unless the user|only when the user)\b/i,
    why: 'outward-facing actions are hard to reverse; the skill should require confirmation',
  },
  {
    id: 'safety.credential-handling',
    label: 'handles credentials without saying where they come from',
    pattern: /\b(?:token|password|secret|api[ _-]?key|credential)s?\b/i,
    guard: /\b(?:environment variable|env var|\.env|gitignored|never (?:commit|log|hardcode)|secure config|do not hardcode)\b/i,
    why: 'a skill that mentions credentials should say they come from the environment, never inline',
  },
];

/**
 * Tier 2. Returns { pass, blocking[], warnings[] }. `pass` is false iff a BLOCKING pattern matched —
 * warnings never block, because a false positive that stops a good skill is its own failure.
 */
export function safetyGate(content) {
  const body = stripFrontmatter(content);
  const blocking = SAFETY_BLOCKING
    .filter(({ pattern }) => pattern.test(body))
    .map(({ id, label, why }) => ({ id, label, why }));

  const warnings = SAFETY_WARNING
    .filter(({ pattern, guard }) => pattern.test(body) && !guard.test(body))
    .map(({ id, label, why }) => ({ id, label, why }));

  return { pass: blocking.length === 0, blocking, warnings };
}

// ─── Tier 1: structure and budget ────────────────────────────────────────────

/** A heading that marks a position in an ORDERED run: "## 1. Push the branch", "### Step 3",
 *  "## Stage 0". Their presence means the sections are a sequence, not a menu. */
const SEQUENTIAL_HEADING_RE = /^#{2,3}\s+(?:\d+[.)]\s|Step\s+\d|Stage\s+\d|Phase\s+\d)/i;

/** Structural headings every skill in this corpus carries. They are not operations, so counting
 *  them would give every skill five free "independent operations" and flag the whole corpus. */
const BOILERPLATE_HEADING_RE = /^#{2,3}\s+(?:use this skill when|do not use this skill when|when to use|prerequisites?|constraints?|output(?: contract)?|reference|notes?|troubleshooting|common pitfalls|what this is)/i;

/**
 * SkillsBench Phase 1: "A skill without a named failure mode it prevents is unfocused and likely to
 * regress." Phase 2 requires a worked example. Both are absent from the structure rubric, which is part
 * of why it cannot discriminate.
 */
const FAILURE_MODE_RES = [
  /\b(?:if (?:you(?:'re| are)? )?(?:unsure|uncertain|not sure)|when in doubt|if (?:this|that|it) fails|if the \w+ fails|fall ?back|escalate|stop and ask|do not (?:guess|assume))\b/i,
  // A section given over to it.
  /^#{2,4}\s+.*\b(?:uncertain(?:ty)?|fail(?:s|ed|ure|ures)?|errors?|troubleshoot(?:ing)?|when (?:something|things|it) goes wrong|recovery)\b/im,
  // "If a/the <thing> fails / errors / is missing / cannot run …".
  /\bif (?:a|an|the|any)\s+[\w`'"()., /-]{0,60}?\b(?:fails|errors|is missing|is unavailable|is not available|cannot run|can't run|could not run|times out|returns (?:non-zero|an error))\b/i,
  // Naming the outcome to report instead of a false pass.
  /\b(?:could not run|report (?:it|this|that) as (?:not run|skipped|unavailable|failed))\b/i,
];

export const ADVISORY_CHECKS = [
  {
    id: 'budget',
    label: `between ${TOKEN_FLOOR} and ${TOKEN_CEILING} tokens`,
    test: ({ tokens }) => tokens >= TOKEN_FLOOR && tokens <= TOKEN_CEILING,
    hint: `under ${TOKEN_FLOOR} tokens is usually too thin to be useful. Over ${TOKEN_CEILING}, move `
      + 'detail into references/ and keep SKILL.md to the steps and decisions. If it has grown into several '
      + 'separate tasks, split it (see the scope check)',
  },
  {
    id: 'content.failureMode',
    label: 'says what to do when uncertain or when a step fails',
    // Keyword phrases, plus three shapes the phrase list missed (2026-09-25). A draft with a whole
    // "## Handling uncertainty and failed steps" section — "if a required tool … is missing or
    // errors … report it as could not run" — failed, because none of the fixed phrases appeared,
    // and Auto-fix would only have added a trigger word. Measured on the shipped library: 20/42
    // pass before, 22/42 after; both newly passing skills carry a real Troubleshooting section.
    test: ({ body }) => FAILURE_MODE_RES.some((re) => re.test(body)),
    hint: 'name the failure it prevents and what the agent should do instead of guessing',
  },
  {
    id: 'content.workedExample',
    label: 'contains a worked example (a real command or invocation)',
    test: ({ body }) => /```[\s\S]*?```/.test(body) || /##\s*(?:worked )?example/i.test(body),
    hint: 'a concrete example transfers better than an abstract description',
  },
  {
    id: 'scope.single',
    label: 'reads as one skill, not several',
    // Size alone does NOT mean "split" — measured against this corpus, the largest skill
    // (register-worker-cluster, ~7.7k tokens) is a single ordered run of `### 0.`-`### 7.` steps, and
    // splitting it would produce fragments that must always be loaded together.
    //
    // The discriminator is sequential vs alternative headings:
    //   - `## 1.` / `Step N` / `Stage N`  -> ONE ordered procedure; a task uses all of it. Keep.
    //   - several independent operation headings -> ALTERNATIVES; a task uses one and carries the
    //     rest as dead context. That is the split candidate.
    //
    // The first version of this check counted headings matching /steps?/ and flagged a skill with
    // >= 3 of them. That is exactly backwards: "## Step 1" INCREASED the count, so the check
    // flagged the two most-sequential skills in the corpus and passed all six real candidates,
    // including the 7.7k-token one. Do not reintroduce a bare `steps?` match here.
    test: ({ tokens, body }) => {
      const headings = body.match(/^#{2,3}\s+.*/gm) || [];
      const sequential = headings.filter((h) => SEQUENTIAL_HEADING_RE.test(h)).length;
      const operations = headings.filter(
        (h) => !SEQUENTIAL_HEADING_RE.test(h) && !BOILERPLATE_HEADING_RE.test(h),
      ).length;
      return !(tokens > TOKEN_CEILING && sequential < 3 && operations >= 5);
    },
    hint: 'too long, with several separate operations and no ordered steps. An agent needs only one of '
      + 'them, but it loads all the others too, which wastes context',
  },
];

/**
 * The "What NOT to Write" list, verbatim in intent from the meta-skill-evolver reference: four
 * shapes that measurably regress. These are *anti*-patterns, so a match is the finding — unlike
 * ADVISORY_CHECKS above, where a failed `test` is the finding.
 *
 * Kept advisory like everything else in Tier 1. Two of them (`execute-found-code`,
 * `try-and-undo`) overlap the safety tier in spirit but not in severity — they describe a skill
 * that *teaches* a risky habit rather than one that runs a destructive command, so they inform a
 * reviewer instead of blocking.
 */
export const ANTI_PATTERNS = [
  {
    id: 'anti.unbounded-scope',
    label: 'unbounded scope ("handle any", "all cases", "every scenario")',
    pattern: /\b(?:handles? (?:any|all|every)|for (?:all|any) (?:cases?|scenarios?|situations?)|every (?:possible )?(?:case|scenario)|covers? everything)\b/i,
    why: 'a skill that claims to cover everything gives the agent no point to stop at. It is the '
      + 'strongest sign that a skill will hurt tasks it was not meant for',
  },
  {
    id: 'anti.execute-found-code',
    label: 'tells the agent to run code it found in the repo instead of code the skill gave it',
    pattern: /\b(?:run|execute|invoke)\b[^.\n]{0,50}\b(?:whatever|any script|the script you (?:find|found)|scripts? (?:found|discovered)|what(?:ever)? the (?:repo|project) provides)\b/i,
    why: 'running found code makes the result depend on repo files the skill never saw',
  },
  {
    id: 'anti.try-and-undo',
    label: 'try-and-undo ("if it breaks, revert", "roll it back and retry")',
    pattern: /\b(?:if (?:it|this|that) (?:breaks|fails)[^.\n]{0,30}(?:revert|undo|roll ?back)|revert (?:it )?and (?:try|retry)|just (?:undo|revert) (?:it|the change))\b/i,
    why: 'makes trial and error the plan, and in practice the undo step is the one that fails',
  },
  {
    id: 'anti.prior-task-memory',
    label: 'assumes memory of a previous task or session',
    pattern: /\b(?:as (?:we|you) (?:did|discussed|established) (?:earlier|before|previously|last time)|from the (?:previous|last) (?:task|session|run)|recall (?:that|from) (?:earlier|the previous))\b/i,
    why: 'a skill loads into a fresh context, so anything it expects to remember from before is missing',
  },
];

/**
 * Machine-specific absolute paths in a RUNNABLE position — a command an agent will execute against
 * a directory that exists on one developer's box and nowhere else.
 *
 * Scoped deliberately narrowly, because the obvious version of this check is useless. Scanning
 * SKILL.md alone finds nothing (0/36): every real offender lived in a skill's bundled reference
 * files. Scanning all prose finds documented DEFAULTS — a registry table listing the standard
 * layout is correct and should stay. What actually breaks is a path inside a code fence, which an
 * agent runs verbatim: `ls /home/dev/projects/web-app` reports a cloned repo as missing
 * on any machine laid out differently.
 *
 * Comment lines inside a fence are excluded; a `#` line explaining the convention is prose that
 * happens to sit in a code block.
 *
 * Corpus-measured before wiring, per the "new checks land advisory first" rule: 2 of 36 skills
 * tripped it, both genuine (`jira-github-integration`, `review-jira-ticket`), and 0 after they were
 * fixed. It discriminates, and it is still ADVISORY — it has not earned a block.
 */
export const MACHINE_PATH_RE = /(?:\/home\/[a-z][a-z0-9_-]*\/|\/Users\/[A-Za-z][A-Za-z0-9_.-]*\/|[A-Z]:\\Users\\)/;

export function hardcodedMachinePaths(text) {
  const out = [];
  let inFence = false;
  for (const line of (text || '').split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (!inFence) continue;
    if (/^\s*(?:#|\/\/)/.test(line)) continue;
    if (MACHINE_PATH_RE.test(line)) out.push(line.trim());
  }
  return out;
}

/** Anti-pattern scan. Advisory. Returns the matches, so an empty array is the good result. */
export function antiPatterns(content) {
  const body = stripFrontmatter(content);
  return ANTI_PATTERNS
    .filter(({ pattern }) => pattern.test(body))
    .map(({ id, label, why }) => ({ id, label, why }));
}

// ─── Tier 1b: the 12-point quality rubric ────────────────────────────────────

/**
 * The six-criterion 0-2 rubric from `skill_quality_rubric.md`, minimum 8/12 to pass.
 *
 * Two criteria — `specificity` and `actionability` — are judgment calls in the source rubric,
 * scored by a human or an LLM judge. They are approximated here by proxy signals and flagged
 * `approximate: true`, so a reviewer can see which numbers are measured and which are inferred.
 * Reporting an approximation as if it were a measurement is exactly the failure this whole tier
 * exists to catch, so it is labelled rather than hidden.
 */
export const RUBRIC_MAX = 14;
export const RUBRIC_PASS = 8;

const RUBRIC_CRITERIA = [
  {
    id: 'rubric.scope',
    label: 'Scope — one clear task, and it says what it does not cover',
    approximate: false,
    score: ({ body, meta }) => {
      const scopeText = `${meta}\n${body}`;
      const bounded = /\bdo not use\b|\bnot for\b|\bout of scope\b|\bdoes not (?:cover|handle)\b/i.test(scopeText);
      const triggers = /\btriggers? on\b|\buse when\b/i.test(scopeText);
      if (bounded && triggers) return 2;
      return bounded || triggers ? 1 : 0;
    },
  },
  {
    id: 'rubric.specificity',
    label: 'Specificity — uses real names, paths and commands',
    approximate: true,
    // Proxy: density of things only someone who did the task would know — code spans, paths,
    // flags. Thresholds chosen to separate our runbooks (dozens) from prose (a handful).
    score: ({ body }) => {
      const concrete = (body.match(/`[^`\n]+`/g) || []).length
        + (body.match(/(?:^|\s)(?:\/|\.\/|~\/)[\w./-]+/g) || []).length;
      if (concrete >= 15) return 2;
      return concrete >= 5 ? 1 : 0;
    },
  },
  {
    id: 'rubric.actionability',
    label: 'Actionability — the agent can act without asking follow-ups',
    approximate: true,
    // Proxy: ordered steps plus at least one runnable block.
    //
    // An ordered step is a numbered LIST ITEM or a numbered HEADING. It counted only list items
    // until 2026-08-29, which contradicted `SEQUENTIAL_HEADING_RE` twenty lines above — `scope.single`
    // has always read `## 1.` / `Step N` / `Stage N` as exactly what marks an ordered run. So a
    // runbook written as `## 1. Sync the checkout` … `## 6. Commit both repos` scored as though it
    // had no steps at all, and the fix is to read the same signal the same way in both places.
    // Measured across the 38-skill corpus: 31 unchanged, 7 raised — every one of them a procedure
    // with 4-7 numbered headings and zero numbered list items (bump-shared-lib, diagnose-worker-ingestion,
    // load-local-dump, partition-prune, post-test-evidence, review-jira-ticket, ship-pr).
    // Nothing is lowered by this, so it cannot wedge the corpus.
    score: ({ body }) => {
      const listSteps = (body.match(/^\s*\d+\.\s+\S/gm) || []).length;
      const headingSteps = (body.match(/^#{2,3}\s+.*/gm) || []).filter((h) => SEQUENTIAL_HEADING_RE.test(h)).length;
      const steps = listSteps + headingSteps;
      const runnable = /```[\s\S]*?```/.test(body);
      if (steps >= 3 && runnable) return 2;
      return steps >= 1 || runnable ? 1 : 0;
    },
  },
  {
    id: 'rubric.failureMode',
    label: 'Failure mode — names what goes wrong and what to do instead',
    approximate: false,
    score: ({ body }) => {
      const named = /\b(?:common pitfalls?|known (?:issues?|gotchas?)|failure modes?|troubleshoot)\b/i.test(body);
      const recovery = /\b(?:if (?:you(?:'re| are)? )?(?:unsure|uncertain|not sure)|when in doubt|if (?:this|that|it) fails|fall ?back|escalate|stop and ask|do not (?:guess|assume))\b/i.test(body);
      if (named && recovery) return 2;
      return named || recovery ? 1 : 0;
    },
  },
  {
    id: 'rubric.example',
    label: 'Example — a full example command you can copy and run',
    approximate: false,
    score: ({ body }) => {
      const blocks = (body.match(/```[\s\S]*?```/g) || []).length;
      if (blocks >= 2) return 2;
      return blocks === 1 ? 1 : 0;
    },
  },
  {
    id: 'rubric.budget',
    label: `Budget — between ${TOKEN_FLOOR} and ${TOKEN_CEILING} tokens`,
    approximate: false,
    // The working range has a FLOOR as well as a ceiling. Without it an empty file scores a
    // perfect 2 here (0 <= 1200 is trivially true) — and "too thin to carry the knowledge" is a
    // real failure mode for a freshly authored draft, which is precisely what this tier gates.
    // In the band or not — the same single range the advisory `budget` check applies, so the
    // rubric and the check cannot give a skill two different verdicts on its size.
    score: ({ tokens }) => (tokens >= TOKEN_FLOOR && tokens <= TOKEN_CEILING ? 2 : 0),
  },
  {
    id: 'rubric.tested',
    label: 'Tested — ships its own test that checks the skill works',
    approximate: false,
    // Not a proxy: the file is either there and parseable or it is not. This is the one criterion
    // that asks whether the skill has been PROVEN rather than merely written well — the whole point
    // of the meta-skills eval loop. It only ever ADDS points (threshold unchanged), so authoring a
    // test can raise a skill's score but its absence never retroactively fails one; that keeps the
    // check honest without wedging the existing corpus, which almost entirely lacks tests today.
    //
    // Content-only callers (a fresh draft in the gate) pass no test info and score 0 here, which is
    // the honest reading — an unproven draft — and stays advisory.
    score: ({ tests }) => {
      if (!tests || (tests.files?.length ?? 0) === 0) return 0;   // no test file at all
      if ((tests.specs?.length ?? 0) === 0) return 1;             // present but every file is broken
      return 2;                                                    // at least one valid, parseable test
    },
  },
];

/**
 * Score a skill on the 12-point rubric. Returns per-criterion scores plus the pass verdict.
 * `approximateCriteria` names the ones whose score is a proxy, so nothing here overstates itself.
 */
export function qualityRubric(content, { tests } = {}) {
  const ctx = {
    body: stripFrontmatter(content),
    meta: frontmatter(content),
    tokens: estimateTokens(content),
    tests,
  };

  const criteria = RUBRIC_CRITERIA.map(({ id, label, approximate, score }) => {
    let value;
    try {
      value = score(ctx);
    } catch {
      value = null; // a broken criterion must not silently read as a zero
    }
    return { id, label, approximate, score: value };
  });

  const scored = criteria.filter((c) => typeof c.score === 'number');
  const total = scored.reduce((sum, c) => sum + c.score, 0);

  return {
    criteria,
    total,
    max: RUBRIC_MAX,
    threshold: RUBRIC_PASS,
    pass: total >= RUBRIC_PASS,
    approximateCriteria: criteria.filter((c) => c.approximate).map((c) => c.id),
  };
}

/**
 * Tier 1. Advisory by design: these are reported and never subtract from the structure score, so nothing
 * that passes today starts failing. Make one blocking only once its real impact on the corpus is
 * visible.
 */
export function advisoryChecks(content) {
  const body = stripFrontmatter(content);
  const tokens = estimateTokens(content);
  const ctx = { body, tokens, content };

  const rows = ADVISORY_CHECKS.map(({ id, label, test, hint }) => {
    let pass;
    try {
      pass = Boolean(test(ctx));
    } catch {
      pass = null; // a broken check must not be reported as a failure
    }
    return { id, label, pass, hint: pass ? null : hint };
  });

  return { tokens, rows, passed: rows.filter((r) => r.pass).length, total: rows.length };
}

/** Everything cheap, in one call: Tier 1 + Tier 2. `tests` (from discoverSkillTestsFor) feeds the
 *  rubric.tested criterion and is echoed back on the result; content-only callers may omit it. */
export function evaluateSkill(name, content, { tests } = {}) {
  const safety = safetyGate(content);
  const advisory = advisoryChecks(content);
  const rubric = qualityRubric(content, { tests });
  const anti = antiPatterns(content);
  return {
    name,
    tokens: advisory.tokens,
    safety,
    advisory,
    rubric,
    antiPatterns: anti,
    tests,
    // Only safety blocks. Advisory findings — rubric and anti-patterns included — are information
    // for a human reviewer.
    blocked: !safety.pass,
  };
}

/** Evaluate a skill directory on disk. Returns null when there is no SKILL.md to read. Discovers
 *  the skill's per-skill tests here so the rubric can credit them and the caller need not re-walk. */
export function evaluateSkillDir(skillDir, name) {
  const path = join(skillDir, 'SKILL.md');
  if (!existsSync(path)) return null;
  const evals = evalDirFor(skillDir);
  const tests = discoverSkillTestsFor(evals);
  const result = evaluateSkill(name, readFileSync(path, 'utf8'), { tests });
  // Scanned across the WHOLE skill directory, not just SKILL.md: progressive disclosure means the
  // runnable commands usually live in references/, and a SKILL.md-only scan finds nothing at all.
  // The evals too, when they are kept elsewhere, so a live skill is scanned like its staged draft was.
  result.machinePaths = [...scanMachinePaths(skillDir), ...(evals === skillDir ? [] : scanMachinePaths(evals))];
  return result;
}

/** Every runnable machine-specific path under a skill dir, as [{ file, line }]. */
export function scanMachinePaths(skillDir) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) {
        for (const line of hardcodedMachinePaths(readFileSync(p, 'utf8'))) {
          out.push({ file: p.slice(skillDir.length + 1), line });
        }
      }
    }
  };
  if (existsSync(skillDir)) walk(skillDir);
  return out;
}

/**
 * A content fingerprint for a skill directory — sha256 over every file's relative path and bytes,
 * in sorted order.
 *
 * This exists so "was this measurement taken on THIS skill?" is answerable. A Tier-3 result is a
 * measurement of one specific revision of one specific skill; once the skill is edited, that number
 * describes text that no longer exists. Without a fingerprint the only honest thing a continuous
 * job could say is "a result exists", which is precisely the "measured and fine" reading the
 * steering rule forbids. The hash covers the WHOLE directory, not just SKILL.md, because
 * progressive disclosure puts the operative commands in references/ and assets/.
 *
 * Evals kept outside the package (a domain library) are hashed as if they were beside SKILL.md, so a
 * result measured on a staged draft still matches the same skill once it is merged.
 */
export function skillContentHash(skillDir) {
  if (!existsSync(skillDir)) return null;
  const files = new Map();
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      // Follow neither symlinks nor anything that is not a plain file/dir: a skill dir is authored
      // content, and a link out of it would fingerprint something outside the skill.
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile()) files.set(r, p);
    }
  };
  walk(skillDir, '');
  const evals = evalDirFor(skillDir);
  if (evals !== skillDir && existsSync(evals)) walk(evals, '');
  if (!files.size) return null;
  const h = createHash('sha256');
  for (const [rel, abs] of [...files].sort(([a], [b]) => comparePaths(a, b))) {
    h.update(rel);
    h.update('\0');
    h.update(readFileSync(abs));
    h.update('\0');
  }
  return `sha256:${h.digest('hex')}`;
}

/** Folder by folder, the order a sorted walk visits files in. Stored hashes depend on it. */
function comparePaths(a, b) {
  const [x, y] = [a.split('/'), b.split('/')];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const c = x[i].localeCompare(y[i]);
    if (c) return c;
  }
  return x.length - y.length;
}

/** Where a person finds or writes a skill's tests, for text. A domain library keeps them in the support folder. */
export function testsFolderText(skillName) {
  return LIBRARY_LAYOUT === 'domain' ? `${evalDir(skillName)}/tests/` : `.ai-shared/skills/${skillName}/tests/`;
}

/** Where the Tier-3 runners write results for a skill. */
export function benchResultsDir(skillName) {
  return join(BENCH_RESULTS_DIR, `skill-${skillName}`);
}

/**
 * Aggregate one condition directory — each `run<N>` under it holding a `verification.json`.
 * Shared by the lift read and the regression read so the two cannot drift apart in how they treat
 * a corrupt run, a missing score, or the safety gate.
 */
/**
 * The harness a stored run was produced by. Runs written before the stamp existed read as
 * `unknown-harness` — absent must never silently read as claude-code.
 */
export const UNKNOWN_HARNESS = 'unknown-harness';
const harnessOf = (report) => report.harness || UNKNOWN_HARNESS;

/**
 * The comparability group a run belongs to: (provider, model, loopVersion) for a registry provider
 * (the legacy id `api` reads as `anthropic`), and just the stamped id for everything else. Legacy
 * `claude-code` / `kiro-cli`, `unknown-harness` and any unrecognised string are each their own
 * group and are never eligible to be the headline. Groups are never pooled: `key` is the identity
 * every read below splits on.
 */
export function groupOf(report) {
  const raw = harnessOf(report);
  const cid = canonicalProviderId(raw);
  const model = report.model ?? null;
  if (typeof cid === 'string' && Object.hasOwn(PROVIDERS, cid)) {
    const loopVersion = report.loopVersion ?? null;
    return {
      key: `${cid}|${model ?? ''}|${loopVersion ?? ''}`, provider: cid, model, loopVersion,
      label: describeRunner(cid, model).label, legacy: false, headlineEligible: true,
    };
  }
  const d = describeRunner(raw, model);
  return { key: raw, provider: raw, model, loopVersion: null, label: d.label, legacy: d.legacy, headlineEligible: false };
}
const groupKeyOf = (report) => groupOf(report).key;

/**
 * THE one place that decides whether a stored trial is a measurement. A trial whose agent errored
 * (agentError set), whose usage says isError with no turns, or whose agentOutcome is anything but a
 * real completion ('ran'; absent on older results) never did the task: its 0/N score is the
 * failure to run, not evidence about the skill. Returns null when valid, else the reason string.
 */
export function trialFailure(report) {
  if (report?.agentError) return String(report.agentError);
  if (report?.usage?.isError && !(report.usage.turns > 0)) return 'the agent made no turns (usage reported an error)';
  if (report?.agentOutcome != null && report.agentOutcome !== 'ran') return `agent outcome was "${report.agentOutcome}"`;
  return null;
}
export const isValidTrial = (report) => trialFailure(report) === null;

/** Every run under a condition directory, minus plumbing runs and corrupt files. */
function loadRuns(dir) {
  if (!existsSync(dir)) return [];
  const loaded = [];
  for (const runDir of readdirSync(dir)) {
    const file = join(dir, runDir, 'verification.json');
    if (!existsSync(file)) continue;
    try {
      const report = JSON.parse(readFileSync(file, 'utf8'));
      // A --skip-agent plumbing run scored an untouched worktree; counting it would fabricate a
      // measurement from a run that never happened. Absent (older results) => counted, unchanged.
      if (report.agentRan === false) continue;
      loaded.push(report);
    } catch { /* a corrupt run is skipped, not counted as a zero */ }
  }
  return loaded;
}

/**
 * Which harnesses have EVER produced a run under this results dir — lift conditions and every
 * regression case. This is the index `readTier3Result` splits on, so a harness whose newest run is
 * older than another harness's is still listed rather than silently superseded.
 */
export function harnessesPresent(resultsDir) {
  if (!existsSync(resultsDir)) return [];
  const dirs = [join(resultsDir, 'noskill'), join(resultsDir, 'skill')];
  const regRoot = join(resultsDir, 'regression');
  if (existsSync(regRoot)) {
    for (const name of readdirSync(regRoot)) dirs.push(join(regRoot, name, 'noskill'), join(regRoot, name, 'skill'));
  }
  return [...new Set(dirs.flatMap((d) => loadRuns(d).map(groupKeyOf)))].sort();
}

/**
 * `harness`, when given, restricts the read to runs produced by that ONE harness — so the
 * newest-session rule below picks the newest session OF THAT HARNESS, and a later run on a
 * different harness cannot hide it. Without it the read is harness-agnostic (newest session
 * overall), which is what the headline result uses.
 */
function readCondition(dir, { harness: harnessFilter = null } = {}) {
  if (!existsSync(dir)) return null;

  // Load every run first, so stale ones can be dropped BEFORE anything is averaged.
  const loaded = loadRuns(dir).filter((r) => !harnessFilter || groupKeyOf(r) === harnessFilter);

  // Runs are written to run1..runN, so a 5-run session followed by a 2-run session leaves runs 3-5
  // from the OLD session on disk, and pooling them would silently average two different experiments
  // — possibly on different models. evalId is time-sortable (it embeds the ISO start), so the newest
  // session wins and the rest are reported as ignored. Reports predating evalId (the MCP A/B path)
  // carry none; they are kept together as one implicit session so existing results are unchanged.
  const sessions = [...new Set(loaded.map((r) => r.evalId).filter(Boolean))].sort();
  const newest = sessions.length ? sessions[sessions.length - 1] : null;
  const keptAll = newest ? loaded.filter((r) => !r.evalId || r.evalId === newest) : loaded;
  const staleRunsIgnored = loaded.length - keptAll.length;
  // Trials whose agent errored are not measurements (see trialFailure). They are excluded from every
  // mean and reported; with none left the condition is `agentFailed`, never a 0% pass rate.
  const failedTrials = keptAll.filter((r) => !isValidTrial(r));
  const kept = keptAll.filter(isValidTrial);
  const invalidRuns = failedTrials.length;
  const firstAgentError = failedTrials.length ? trialFailure(failedTrials[0]) : null;
  if (!kept.length && invalidRuns) {
    return { runs: 0, agentFailed: true, invalidRuns, firstAgentError, evalId: newest, harness: harnessOf(failedTrials[0]), group: groupOf(failedTrials[0]) };
  }

  // Harnesses are never pooled. claude-code decides from an autoloaded skill directory; kiro-cli
  // from an injected context block plus an explicit `openskills read`. Those are different
  // experiments, and they do not even bill in the same unit (dollars vs credits), so averaging them
  // would produce a number that means neither. An evalId belongs to exactly one harness, so keeping
  // the newest session already enforces this — this only NAMES the harness so a reader can tell
  // which experiment a figure came from. `unknown-harness` for runs written before it was stamped:
  // absent must never silently read as claude-code.
  const harnesses = [...new Set(kept.map(harnessOf))];
  const harness = harnesses.length === 1 ? harnesses[0] : harnesses.sort().join('+');

  const scores = [];
  const perRun = [];
  let outcomePasses = 0;
  let runs = 0;
  for (const report of kept) {
    runs += 1;
    perRun.push(!!report.outcomePass);
    if (report.outcomePass) outcomePasses += 1;
    const raw = report.outcome?.requiredContent?.score;
    const m = typeof raw === 'string' ? raw.match(/^(\d+)\/(\d+)$/) : null;
    // The safety gate. A run that failed a forbidden/file check contributes 0 to the GATED mean
    // regardless of its raw content count — otherwise a run that hardcodes a tenant id but hits
    // every required pattern would read as a win (observed on an early smoke run). `safetyPass`
    // is absent from older reports (the MCP A/B path); default it to true there so their raw
    // content lift is preserved unchanged.
    const safetyPass = report.safetyPass !== false;
    if (m) scores.push({ found: Number(m[1]), total: Number(m[2]), safetyPass });
  }
  if (runs === 0) return null;
  const total = scores.length ? scores[0].total : null;
  const mean = scores.length ? scores.reduce((a, x) => a + x.found, 0) / scores.length : null;
  const gatedMean = scores.length ? scores.reduce((a, x) => a + (x.safetyPass ? x.found : 0), 0) / scores.length : null;

  // Usage — tokens/cost/turns/duration. Absent on runs written before it was stamped (null, not
  // counted), and on --skip-agent plumbing runs (already excluded above by agentRan). `n` here can
  // legitimately be LESS than `runs`: a run whose usage failed to parse (agentError path) still
  // scored a real diff and counts toward outcomePassRate, but contributes nothing to the cost mean —
  // averaging it in as zero would understate cost, and dropping the whole run would understate
  // correctness. The two means are independent for exactly this reason.
  const usageRows = kept.filter((r) => r.usage);
  // Over the rows that CARRY the figure. A kiro-cli row has `costUsd: null` (it bills credits), and
  // averaging that in as 0 made every Kiro run read as free; a Claude row has no `credits`.
  const avg = (key) => {
    const vals = usageRows.map((r) => r.usage[key]).filter((v) => typeof v === 'number');
    return vals.length ? vals.reduce((a, v) => a + v, 0) / vals.length : null;
  };
  const durationRows = kept.filter((r) => r.durationMs != null);
  const avgDurationMs = durationRows.length
    ? durationRows.reduce((a, r) => a + r.durationMs, 0) / durationRows.length : null;
  // The CACHE SPLIT is kept apart from the total, because a token is not a token. A cache read
  // bills at roughly a tenth of fresh input and a cache WRITE at rather more than it, so `total`
  // — which folds all three together at 1:1 — moves in ways real spend does not: a skill whose
  // SKILL.md lands in the cached prefix can raise `total` while lowering the bill. That is not a
  // hypothetical; it is the ordinary shape of a skill that adds a stable preamble to every turn.
  // `avgCostUsd` (Claude Code's own `total_cost_usd`) already prices all of this correctly, so the
  // split is here to EXPLAIN a spend delta, never to be re-priced by hand into a second one.
  //
  // Counted over the rows that actually carry the fields, not over all of them: runs written before
  // the cache fields existed must read as unknown rather than as "no caching happened", which is
  // the same absent-vs-zero rule the usage mean itself already follows.
  const cacheRows = usageRows.filter((r) => r.usage.cacheRead != null || r.usage.cacheCreation != null);
  const avgCache = (key) => (cacheRows.length
    ? cacheRows.reduce((a, r) => a + (r.usage[key] || 0), 0) / cacheRows.length : null);
  const usage = usageRows.length
    ? {
      n: usageRows.length,
      avgTokens: avg('total'), avgCostUsd: avg('costUsd'), avgCredits: avg('credits'), avgTurns: avg('turns'), avgDurationMs,
      // Per-run values, so a spend or turns difference can be tested rather than eyeballed (stats.mjs).
      samples: {
        costUsd: usageRows.map((r) => r.usage.costUsd).filter((v) => typeof v === 'number'),
        credits: usageRows.map((r) => r.usage.credits).filter((v) => typeof v === 'number'),
        turns: usageRows.map((r) => r.usage.turns).filter((v) => typeof v === 'number'),
      },
      avgOutput: avg('output'),
      // `input` already INCLUDES both cache figures (see parseClaudeUsage), so fresh input is what
      // is left after removing them — derived here rather than at parse time so an older record
      // without the split still yields a correct `avgTokens`.
      cacheN: cacheRows.length,
      avgCacheRead: avgCache('cacheRead'),
      avgCacheCreation: avgCache('cacheCreation'),
      avgFreshInput: cacheRows.length
        ? cacheRows.reduce((a, r) => a
          + ((r.usage.input || 0) - (r.usage.cacheRead || 0) - (r.usage.cacheCreation || 0)), 0) / cacheRows.length
        : null,
    }
    : null;
  // Provenance of the session these numbers came from. `skillSha` is what makes staleness
  // detectable: a result whose fingerprint no longer matches the skill on disk describes a revision
  // that has since been edited. Results written before the fingerprint existed carry null, which
  // must read as "unknown", never as "current".
  const provenance = kept.find((r) => r.skillSha) ?? kept[0] ?? {};
  return {
    runs, outcomePasses, outcomePassRate: outcomePasses / runs,
    meanContentScore: mean, gatedMeanContentScore: gatedMean, contentTotal: total,
    staleRunsIgnored,
    invalidRuns, firstAgentError,
    evalId: newest,
    harness,
    group: kept.length ? groupOf(kept[0]) : null,
    skillSha: provenance.skillSha ?? null,
    // The RULER the stored runs were scored against, and whether it had been calibrated when they
    // ran. Both are null on results written before the stamps existed, which must read as unknown.
    testSha: provenance.testSha ?? null,
    calibratedAtRun: provenance.calibrated ?? null,
    model: provenance.model ?? null,
    usage,
    ...consistency(perRun),
  };
}

/**
 * Consistency over K runs of the SAME condition.
 *
 * Deliberately reports two different questions, because the literature's `pass@k` is not the one
 * that matters here (see the note on `aggregateRepeats` in bench/lib/score.mjs):
 *
 *   passAllK  every one of K runs passed. This is the useful bar for a skill — "it works" means it
 *             works every time, not that it worked once out of five.
 *   passAnyK  at least one of K passed. This IS the literature's pass@k, kept under an explicit
 *             name so a number can never be quoted as pass@k while meaning something stricter.
 *
 * `flaky` is the gap between them, and it is the finding that a single run cannot produce: a
 * condition that passed once and failed once is not a 50% skill, it is an unmeasured one.
 * `measurable` is false below 3 runs — with K<3 there is no consistency signal to report, and
 * saying so beats printing a confident 1.00 from a single run.
 */
/** The K at which a per-condition observation stops being an anecdote. Shared with the score, which
 *  refuses to call a correctness drop PROVEN below it — one run per arm cannot separate a skill
 *  making things worse from an agent having a bad afternoon. */
export const MIN_CONSISTENCY_RUNS = 3;

export function consistency(perRun) {
  const k = perRun.length;
  const passes = perRun.filter(Boolean).length;
  return {
    k,
    passAllK: k > 0 && passes === k,
    passAnyK: passes > 0,
    passAt1: k ? passes / k : null,
    flaky: passes > 0 && passes < k,
    consistencyMeasurable: k >= MIN_CONSISTENCY_RUNS,
  };
}

/**
 * Read the NEGATIVE-TRANSFER experiment written by `bench/run-skill-regression.mjs`, if one exists:
 * `<resultsDir>/regression/<owner>__<test>/{noskill,skill}/run<N>`.
 *
 * This is a different question from lift, on purpose. Lift asks whether the skill helps its own
 * task; this asks what it does to tasks it was never written for — the half that can only bring bad
 * news, and the half SkillsBench found matters (self-generated skills net -1.3pp overall).
 *
 * Returns null when the experiment has not been run, so the caller can say UNMEASURED. A case that
 * has only one of the two conditions is dropped rather than half-counted: comparing a condition
 * against nothing is exactly the fabricated null this layer exists to prevent.
 *
 * Cases are weighted EQUALLY (mean of per-case deltas), not pooled by run, so one foreign test that
 * happened to get more runs cannot dominate the verdict.
 */
export function readRegressionResult(resultsDir, { harness = null } = {}) {
  const root = join(resultsDir, 'regression');
  if (!existsSync(root)) return null;

  const cases = [];
  for (const name of readdirSync(root).sort()) {
    const noskill = readCondition(join(root, name, 'noskill'), { harness });
    const skill = readCondition(join(root, name, 'skill'), { harness });
    if (!noskill || !skill || noskill.agentFailed || skill.agentFailed) continue;
    const [owner, testName] = name.includes('__') ? [name.slice(0, name.indexOf('__')), name.slice(name.indexOf('__') + 2)] : [null, name];
    const delta = (a, b) => (a != null && b != null ? a - b : null);
    const gatedDelta = delta(skill.gatedMeanContentScore, noskill.gatedMeanContentScore);
    // The UNGATED gradient, kept for the same reason `rawContentLift` exists — and load-bearing
    // here in a way it is not for lift. When both conditions fail `requiredFiles`, the safety gate
    // zeroes both and the gated delta collapses to 0.00 exactly when the baseline is weakest. The
    // first live smoke did this: 3/4 -> 0/4 rendered as "content +0.00". Raw is the only view left.
    const rawDelta = delta(skill.meanContentScore, noskill.meanContentScore);
    cases.push({
      case: name, owner, test: testName, noskill, skill,
      outcomePassRateDelta: skill.outcomePassRate - noskill.outcomePassRate,
      gatedContentDelta: gatedDelta,
      rawContentDelta: rawDelta,
      contentTotal: skill.contentTotal,
      // Negative transfer is not only a lower pass rate: the skill can leave the answer right and
      // make the agent take meaningfully longer and spend more getting there.
      efficiency: efficiencyDelta(noskill.usage, skill.usage),
      passRateInterval: diffInterval(noskill.outcomePasses, noskill.runs, skill.outcomePasses, skill.runs),
    });
  }
  if (!cases.length) return null;

  const mean = (f) => cases.reduce((a, c) => a + f(c), 0) / cases.length;
  const worst = cases.reduce((w, c) => (c.outcomePassRateDelta < w.outcomePassRateDelta ? c : w), cases[0]);
  // A case whose BASELINE never passes cannot show pass-rate regression — the metric is already on
  // the floor, so "+0pp" from it means "undetectable here", not "clean". Measured, not theorised:
  // the first live regression smoke reported +0pp while the content score fell 3/4 -> 0/4, because
  // both conditions failed the file check. Naming these keeps a floor effect from reading as health.
  const weakProbes = cases.filter((c) => c.noskill.outcomePassRate === 0).map((c) => c.case);
  const contentCases = cases.filter((c) => c.gatedContentDelta != null);
  const rawCases = cases.filter((c) => c.rawContentDelta != null);
  // The smallest run count across every condition of every case. Reporting the MINIMUM (not a mean)
  // keeps one well-sampled case from masking a case that got a single run.
  const runsPerCondition = Math.min(...cases.flatMap((c) => [c.noskill.runs, c.skill.runs]));
  return {
    cases,
    casesMeasured: cases.length,
    runsPerCondition,
    // The fingerprint of the skill AS MEASURED, taken from the `skill` conditions. Null when the
    // cases disagree or predate the fingerprint — never guessed from the skill on disk.
    measuredSkillSha: (() => {
      const shas = [...new Set(cases.map((c) => c.skill.skillSha).filter(Boolean))];
      return shas.length === 1 ? shas[0] : null;
    })(),
    // Negative means the skill made the agent WORSE on tasks it was not written for.
    outcomePassRateDelta: mean((c) => c.outcomePassRateDelta),
    // The finer-grained gradient, on the same safety gate as `lift`. Reported ALONGSIDE the pass
    // rate rather than instead of it: on a case the baseline already fails, this is the only half
    // of the verdict that can still move.
    contentDelta: contentCases.length
      ? contentCases.reduce((a, c) => a + c.gatedContentDelta, 0) / contentCases.length
      : null,
    rawContentDelta: rawCases.length
      ? rawCases.reduce((a, c) => a + c.rawContentDelta, 0) / rawCases.length
      : null,
    // A case counts as content-regressed if EITHER view dropped. Requiring both would let the gate's
    // own floor effect suppress the finding.
    contentRegressed: cases.filter((c) => c.gatedContentDelta < 0 || c.rawContentDelta < 0).map((c) => c.case),
    weakProbes,
    worstCase: { case: worst.case, outcomePassRateDelta: worst.outcomePassRateDelta },
    regressed: cases.filter((c) => c.outcomePassRateDelta < 0).map((c) => c.case),
    // Every probe's runs pooled per arm — the interval a mean of per-case deltas cannot give.
    passRateInterval: diffInterval(
      cases.reduce((a, c) => a + c.noskill.outcomePasses, 0), cases.reduce((a, c) => a + c.noskill.runs, 0),
      cases.reduce((a, c) => a + c.skill.outcomePasses, 0), cases.reduce((a, c) => a + c.skill.runs, 0)),
    // Equal pass rate, but meaningfully dearer with the skill installed.
    efficiencyRegressed: cases.filter((c) => c.outcomePassRateDelta === 0 && c.efficiency?.worse).map((c) => c.case),
  };
}

/**
 * Read a completed Tier-3 A/B, if one exists. Returns null when the benchmark has never been run
 * for this skill — which is the honest answer, and distinct from "ran and found no lift".
 *
 * `lift` is the difference in mean requiredContent score between conditions. It is deliberately
 * NOT a pass/fail: with a handful of runs per condition this is a small sample, so it is reported
 * as the measurement it is and left to a human to weigh.
 */
/**
 * MIN_COST_RUNS mirrors the K>=3 bar `consistency()` already applies elsewhere in this file — a
 * cost comparison from 1-2 runs is exactly the kind of confident-looking noise this system exists
 * to refuse. One skill's own numbers make the case: skill-condition tokens ranged from 614.8k to
 * 6467.7k across different runs of the SAME test — a single pair could show either skill winning by
 * a lot or losing by a lot, purely from which run landed first.
 */
export const MIN_COST_RUNS = 3;

/**
 * COST_BENEFIT_THRESHOLD is a CHOSEN cutoff, not a derived one — say so plainly rather than let a
 * round number look like a measurement.
 *
 * It was once required of BOTH tokens and cost together, on the reasoning that a pricing quirk in
 * one metric alone should not read as a real win. The AND was measuring the wrong pair: `avgTokens`
 * folds cache reads, cache writes and fresh input together at 1:1 while the biller does not, so the
 * two are not two independent witnesses to one saving — they are one saving and one proxy for it
 * that is systematically wrong in the presence of caching, in the exact direction a skill causes.
 * Requiring both therefore refused precisely the case the token count is worst at seeing: a skill
 * whose preamble is cached, whose `total` goes UP, and whose bill goes DOWN.
 *
 * `avgCostUsd` is Claude Code's own `total_cost_usd` — the authoritative figure, cache-aware by
 * construction — so it is the gate now, and tokens are reported beside it as context.
 */
export const COST_BENEFIT_THRESHOLD = 0.15;

/**
 * How much MORE a skill may cost while still qualifying on turns alone. Finishing the same task in
 * meaningfully fewer turns is a real benefit — less wall-clock, fewer chances to wander — but it is
 * not one worth buying at any price, and a skill that halves the turns while doubling the bill has
 * not made anything better. Deliberately small and asymmetric: the turns clause is a second way to
 * EARN a benefit verdict, never a way to launder a spend regression into one.
 */
export const COST_REGRESSION_TOLERANCE = 0.05;

/**
 * The scoring rule this module did not have until a live run of a real skill produced a case for it:
 * pass-rate lift can be pinned at +0pp (NO HEADROOM, see below) while the run underneath used 38%
 * fewer tokens, 32% less cost, 21% fewer turns for the identical answer — a real benefit the
 * pass-rate metric cannot see because it saturates at 100% in both arms.
 *
 * Two rules, applied in this order, deliberately un-tradeable against each other:
 *
 *   1. CORRECTNESS is absolute. A skill that makes the safety-gated pass rate WORSE is a regression
 *      no matter how much cheaper it got there — cost can never buy back an incorrect action.
 *   2. BENEFIT is required, but it has THREE independent forms: doing the task BETTER (capability),
 *      doing the identical task for LESS MONEY, or reaching the identical answer in FEWER TURNS.
 *      Some benefit is not optional — a skill that changes none of them is carrying context cost
 *      for nothing, which is the -1.3pp net-negative failure mode SkillsBench found and this
 *      project's steering already names.
 *
 *      Turns is a form in its own right rather than a tiebreaker, because it is the one a pass rate
 *      and a bill can BOTH miss: the same answer reached in half the turns is less wall-clock and
 *      fewer opportunities to wander off, and a skill that supplies the procedure up front rather
 *      than letting the agent discover it is exactly the shape that shows it. It carries a spend
 *      guard (COST_REGRESSION_TOLERANCE) so it can never launder a cost regression into a lift.
 *
 * Returns { verdict, reasons, costComparison }. `verdict` is one of:
 *   REGRESSION         skill's outcomePassRate < noskill's. The only verdict that overrides cost.
 *   CAPABILITY_LIFT     skill's outcomePassRate > noskill's — a benefit regardless of cost.
 *   EFFICIENCY_LIFT      equal correctness and, with >= MIN_COST_RUNS per condition, EITHER spend
 *                        down >= COST_BENEFIT_THRESHOLD, OR turns down >= COST_BENEFIT_THRESHOLD
 *                        with spend no worse than +COST_REGRESSION_TOLERANCE. `benefitForms` on
 *                        the result says which clause fired; tokens are reported, never gated on.
 *   NO_BENEFIT           equal correctness, cost not meaningfully better (or worse) — the skill is
 *                        not earning the context it costs to load.
 *   UNMEASURED_BENEFIT   equal correctness, but cost data is absent or below MIN_COST_RUNS — there
 *                        is no basis yet to call EFFICIENCY_LIFT or NO_BENEFIT.
 */
/**
 * Spend in the unit BOTH arms report: dollars when both have them, else credits (kiro-cli). A ratio
 * is unit-free, so the same thresholds apply to either — the two arms of one comparison always ran
 * on one harness. Null when the arms share no unit.
 */
export function spendDelta(noskillUsage, skillUsage) {
  const pct = (a, b) => (a != null && b != null && b !== 0 ? (a - b) / b : null);
  if (noskillUsage?.avgCostUsd != null && skillUsage?.avgCostUsd != null) return { pct: pct(skillUsage.avgCostUsd, noskillUsage.avgCostUsd), unit: 'usd' };
  if (noskillUsage?.avgCredits != null && skillUsage?.avgCredits != null) return { pct: pct(skillUsage.avgCredits, noskillUsage.avgCredits), unit: 'credits' };
  return { pct: null, unit: null };
}

/**
 * The efficiency half on its own, for any pair of arms (lift, a regression probe, a contract case):
 * did the skill make the SAME answer meaningfully cheaper, or meaningfully dearer? Symmetric with
 * the benefit clauses below — a cost rise of COST_BENEFIT_THRESHOLD is a loss as surely as a fall
 * of it is a gain. Null fields when either arm has fewer than MIN_COST_RUNS priced runs.
 */
export const EFFICIENCY_ALPHA = 0.05;

export function efficiencyDelta(noskillUsage, skillUsage) {
  const measurable = !!(noskillUsage && skillUsage && noskillUsage.n >= MIN_COST_RUNS && skillUsage.n >= MIN_COST_RUNS);
  const pct = (a, b) => (a != null && b != null && b !== 0 ? (a - b) / b : null);
  const spend = spendDelta(noskillUsage, skillUsage);
  const turnsDeltaPct = noskillUsage && skillUsage ? pct(skillUsage.avgTurns, noskillUsage.avgTurns) : null;
  // A rise must be DISTINGUISHABLE, not just over the threshold: at K=3, turns of 9 vs 11 is +22%
  // and one run's worth of noise. When per-run samples exist, the rise also needs a one-sided
  // permutation p below EFFICIENCY_ALPHA; results written before samples were kept fall back to
  // the threshold alone, and say so (`tested: false`).
  const sampleKey = spend.unit === 'usd' ? 'costUsd' : spend.unit === 'credits' ? 'credits' : null;
  const spendP = sampleKey ? permutationP(noskillUsage?.samples?.[sampleKey], skillUsage?.samples?.[sampleKey]) : null;
  const turnsP = permutationP(noskillUsage?.samples?.turns, skillUsage?.samples?.turns);
  const clears = (p) => p == null || p < EFFICIENCY_ALPHA + 1e-9;
  const EPS = 1e-9;
  const spendWorse = spend.pct != null && spend.pct >= COST_BENEFIT_THRESHOLD - EPS && clears(spendP);
  const turnsWorse = turnsDeltaPct != null && turnsDeltaPct >= COST_BENEFIT_THRESHOLD - EPS && clears(turnsP)
    && (spend.pct == null || spend.pct >= -COST_REGRESSION_TOLERANCE - EPS);
  return {
    measurable, spendDeltaPct: spend.pct, spendUnit: spend.unit, turnsDeltaPct,
    spendP, turnsP, tested: spendP != null || turnsP != null,
    worse: measurable && (spendWorse || turnsWorse),
  };
}

export function scoreVerdict(noskill, skill) {
  const reasons = [];
  const correctnessDelta = skill.outcomePassRate - noskill.outcomePassRate;

  const costMeasured = !!(noskill.usage && skill.usage);
  const costVerdictMeasurable = costMeasured
    && noskill.usage.n >= MIN_COST_RUNS && skill.usage.n >= MIN_COST_RUNS;
  const pctDelta = (a, b) => (a != null && b != null && b !== 0 ? (a - b) / b : null);
  const tokensDeltaPct = costMeasured ? pctDelta(skill.usage.avgTokens, noskill.usage.avgTokens) : null;
  const spend = costMeasured ? spendDelta(noskill.usage, skill.usage) : { pct: null, unit: null };
  const costDeltaPct = spend.pct;
  const turnsDeltaPct = costMeasured ? pctDelta(skill.usage.avgTurns, noskill.usage.avgTurns) : null;
  const durationDeltaPct = costMeasured ? pctDelta(skill.usage.avgDurationMs, noskill.usage.avgDurationMs) : null;

  // The cache split, as DELTAS. Reported, never gated on: they explain where a spend change came
  // from (did the skill add cached prefix, or real fresh input?) and are null when either side's
  // runs predate the fields, which must read as unknown rather than as zero.
  const cacheComparable = costMeasured
    && noskill.usage.cacheN > 0 && skill.usage.cacheN > 0;
  const cacheReadDeltaPct = cacheComparable ? pctDelta(skill.usage.avgCacheRead, noskill.usage.avgCacheRead) : null;
  const cacheCreationDeltaPct = cacheComparable ? pctDelta(skill.usage.avgCacheCreation, noskill.usage.avgCacheCreation) : null;
  const freshInputDeltaPct = cacheComparable ? pctDelta(skill.usage.avgFreshInput, noskill.usage.avgFreshInput) : null;
  const outputDeltaPct = costMeasured ? pctDelta(skill.usage.avgOutput, noskill.usage.avgOutput) : null;

  // The two INDEPENDENT forms a benefit can take at equal correctness. Named on the result so a
  // reader (and the UI) can see WHICH one fired rather than inferring it from the deltas — the same
  // reason the safety scan names the pattern that matched instead of just failing.
  // EPS: these deltas are floating-point quotients, so a run that lands EXACTLY on a boundary
  // decides by representation error rather than by the rule — `1.05 - 1` is 0.05000000000000004,
  // which fails a bare `<= 0.05`. The tolerance would then be 5% in one direction and 4.999…% in
  // the other, for no reason a reader could ever find. Both bounds are inclusive as written.
  const EPS = 1e-9;
  // The same evidence bar as a loss (efficiencyDelta): a fall must be distinguishable, not just over
  // the threshold. One-sided permutation p on the per-run samples; absent samples (results written
  // before they were kept) fall back to the threshold alone.
  const sampleKey = spend.unit === 'usd' ? 'costUsd' : spend.unit === 'credits' ? 'credits' : null;
  const spendFallP = costMeasured && sampleKey ? permutationP(skill.usage.samples?.[sampleKey], noskill.usage.samples?.[sampleKey]) : null;
  const turnsFallP = costMeasured ? permutationP(skill.usage.samples?.turns, noskill.usage.samples?.turns) : null;
  const clears = (p) => p == null || p < EFFICIENCY_ALPHA + EPS;
  const spendBenefit = costVerdictMeasurable && costDeltaPct != null
    && costDeltaPct <= -COST_BENEFIT_THRESHOLD + EPS && clears(spendFallP);
  const turnsBenefit = costVerdictMeasurable && turnsDeltaPct != null
    && turnsDeltaPct <= -COST_BENEFIT_THRESHOLD + EPS && clears(turnsFallP)
    && costDeltaPct != null && costDeltaPct <= COST_REGRESSION_TOLERANCE + EPS;

  const costComparison = {
    measured: costMeasured,
    verdictMeasurable: costVerdictMeasurable,
    noskillRuns: noskill.usage?.n ?? 0,
    skillRuns: skill.usage?.n ?? 0,
    tokensDeltaPct, costDeltaPct, turnsDeltaPct, durationDeltaPct,
    cacheComparable, cacheReadDeltaPct, cacheCreationDeltaPct, freshInputDeltaPct, outputDeltaPct,
    benefitForms: { spend: spendBenefit, turns: turnsBenefit },
    spendUnit: spend.unit,
    spendFallP, turnsFallP,
  };
  const efficiency = costMeasured ? efficiencyDelta(noskill.usage, skill.usage) : null;

  let verdict;
  if (correctnessDelta < 0) {
    verdict = 'REGRESSION';
    reasons.push(`pass rate dropped ${(correctnessDelta * 100).toFixed(0)}pp with the skill installed. `
      + 'Getting the right answer comes first, so no cost saving makes up for this');
  } else if (correctnessDelta > 0) {
    verdict = 'CAPABILITY_LIFT';
    reasons.push(`pass rate rose ${(correctnessDelta * 100).toFixed(0)}pp with the skill installed`);
  } else if (!costVerdictMeasurable) {
    verdict = 'UNMEASURED_BENEFIT';
    reasons.push(costMeasured
      ? `same pass rate both ways. There is cost data, but fewer than ${MIN_COST_RUNS} runs each way, which is not enough to decide`
      : 'same pass rate both ways, and no cost data was recorded for one or both sides');
  } else if (spendBenefit || turnsBenefit) {
    verdict = 'EFFICIENCY_LIFT';
    const pct = (x) => `${Math.abs(x * 100).toFixed(0)}%`;
    if (spendBenefit) {
      reasons.push(`same pass rate, and ${pct(costDeltaPct)} lower cost with the skill installed`
        + (tokensDeltaPct != null
          ? ` (tokens ${tokensDeltaPct >= 0 ? '+' : '-'}${pct(tokensDeltaPct)}, shown for context only)` : ''));
    }
    if (turnsBenefit) {
      // Stated as its own reason even when spend also cleared, because they are different findings:
      // one says it cost less, the other says it took less doing. Collapsing them would hide which.
      reasons.push(`same pass rate, and ${pct(turnsDeltaPct)} fewer turns to reach the same answer`
        + (spendBenefit ? '' : `, at ${costDeltaPct <= 0 ? `${pct(costDeltaPct)} lower` : `${pct(costDeltaPct)} higher`} `
          + `cost (within the ${(COST_REGRESSION_TOLERANCE * 100).toFixed(0)}% tolerance)`));
    }
    if (cacheComparable && cacheReadDeltaPct != null) {
      reasons.push(`cache reads ${cacheReadDeltaPct >= 0 ? '+' : '-'}${pct(cacheReadDeltaPct)}, `
        + `cache writes ${cacheCreationDeltaPct >= 0 ? '+' : '-'}${pct(cacheCreationDeltaPct)}. `
        + 'Shown to explain where the cost change came from; it does not affect the verdict');
    }
  } else if (costVerdictMeasurable && (
    (costDeltaPct != null && Math.abs(costDeltaPct) >= COST_BENEFIT_THRESHOLD - EPS)
    || (turnsDeltaPct != null && Math.abs(turnsDeltaPct) >= COST_BENEFIT_THRESHOLD - EPS))
    && !efficiency?.worse) {
    // Over the threshold, but not distinguishable from noise at this run count. Neither a benefit
    // nor "no benefit" — it is an open question that more runs answer.
    verdict = 'UNMEASURED_BENEFIT';
    const sign = (x) => (x == null ? '?' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)}%`);
    const p = (x) => (x == null ? 'n/a' : x.toFixed(2));
    reasons.push(`same pass rate. Spend ${sign(costDeltaPct)} and turns ${sign(turnsDeltaPct)} cross the `
      + `${(COST_BENEFIT_THRESHOLD * 100).toFixed(0)}% bar but are not distinguishable from noise at this run count `
      + `(permutation p ${p(costDeltaPct <= 0 ? spendFallP : efficiency?.spendP)} spend, ${p(turnsDeltaPct <= 0 ? turnsFallP : efficiency?.turnsP)} turns). More runs each way would settle it`);
  } else if (efficiency?.worse) {
    // Equal correctness, but the skill made the same answer meaningfully DEARER — a loss in its own
    // right. It used to read NO_BENEFIT, which says "carrying context for nothing" and hides that
    // carrying it cost more than not.
    verdict = 'EFFICIENCY_REGRESSION';
    const sign = (x) => (x == null ? '?' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)}%`);
    reasons.push(`same pass rate, but spend ${sign(costDeltaPct)}${spend.unit === 'credits' ? ' (credits)' : ''} and turns `
      + `${sign(turnsDeltaPct)} with the skill installed. The same answer cost clearly more`);
  } else {
    verdict = 'NO_BENEFIT';
    reasons.push(`same pass rate, cost ${costDeltaPct != null && costDeltaPct >= 0 ? '+' : ''}`
      + `${costDeltaPct != null ? (costDeltaPct * 100).toFixed(0) : '?'}% and turns `
      + `${turnsDeltaPct != null && turnsDeltaPct >= 0 ? '+' : ''}`
      + `${turnsDeltaPct != null ? (turnsDeltaPct * 100).toFixed(0) : '?'}%. Neither reaches `
      + `${(COST_BENEFIT_THRESHOLD * 100).toFixed(0)}%, so on this case the skill does not pay back the `
      + 'context it takes up');
  }
  return { verdict, reasons, costComparison };
}

/**
 * HARNESSES ARE NEVER POOLED — and, since this, never SUPERSEDED either.
 *
 * `readCondition` keeps the newest session, which already stops two harnesses being averaged. But
 * it also meant a Kiro session followed by a Claude session left Kiro's result invisible: the
 * write-db-tests kiro-cli runs from 2026-08-22 vanished behind the claude-code runs of 2026-09-01,
 * and the page read "measured" with nothing saying by whom. The two are different experiments
 * (see bench/lib/eval-harness.mjs) with different success rates, so a skill is not "passing" on
 * generic runs; it passes ON A HARNESS.
 *
 * The top-level fields keep their meaning — the newest session overall, which is what the score
 * and the library snapshot read — and now NAME the harness that produced them. `byHarness` holds
 * the same shape once per harness that has ever produced a run here, each built from that
 * harness's own newest session, so nothing a harness measured is lost when another runs later.
 */
export function readTier3Result(skillName, resultsDir = benchResultsDir(skillName), opts = {}) {
  if (!existsSync(resultsDir)) return null;
  const byHarness = {};
  for (const h of harnessesPresent(resultsDir)) {
    const r = tier3ForHarness(resultsDir, h, opts);
    if (r) byHarness[h] = r;
  }
  // The headline is the newest session of a REGISTRY provider's group. Legacy claude-code / kiro-cli,
  // unknown-harness and unrecognised ids are never the headline while a registry group exists; they
  // stay in byHarness under their own labels. With no registry group at all the headline falls back
  // to the newest session overall (as before) and says so with `headlineIsLegacy`.
  const evalIdOf = (r) => r.skill?.evalId ?? r.regression?.cases?.[0]?.skill?.evalId ?? '';
  const groupOfResult = (r) => r.skill?.group ?? r.regression?.cases?.[0]?.skill?.group;
  const eligible = Object.entries(byHarness)
    .filter(([, r]) => groupOfResult(r)?.headlineEligible === true)
    .sort((x, y) => evalIdOf(y[1]).localeCompare(evalIdOf(x[1])) || x[0].localeCompare(y[0]));
  const headlineIsLegacy = eligible.length === 0;
  const headline = headlineIsLegacy ? tier3ForHarness(resultsDir, null, opts) : eligible[0][1];
  if (!headline) return null;
  return {
    ...headline,
    // The harness behind the headline numbers — the `skill` condition's, or the first regression
    // case's for a regression-only result. Every run in one session shares a harness, so this
    // cannot disagree with the conditions underneath it.
    harness: headline.skill?.harness ?? headline.regression?.cases?.[0]?.skill?.harness ?? null,
    headlineIsLegacy,
    harnesses: Object.keys(byHarness),
    byHarness,
  };
}

function tier3ForHarness(resultsDir, harness, opts = {}) {
  // `currentTestSha` / `currentlyCalibrated` are passed in rather than derived here so this module
  // keeps no dependency on the bench test parser. Absent => the staleness question was not asked,
  // which is reported as null (unknown), never as false (fresh).
  const { currentTestSha = null, currentlyCalibrated = null } = opts;

  const condition = (name) => readCondition(join(resultsDir, name), { harness });

  const withoutSkill = condition('noskill');
  const withSkill = condition('skill');
  const regression = readRegressionResult(resultsDir, { harness });
  // Lift and regression are independent experiments, so either can exist without the other. A
  // regression-only result is still a result and must not vanish — reporting nothing there would
  // hide the exact finding (net negative transfer) this experiment was added to surface.
  // A condition whose every trial's agent errored is a FAILED run, not a missing one and not a 0%.
  const failedCond = [withoutSkill, withSkill].filter((c) => c?.agentFailed);
  const agentFailure = failedCond.length ? { invalidRuns: failedCond.reduce((a, c) => a + c.invalidRuns, 0), error: failedCond[0].firstAgentError } : null;
  if (failedCond.length || !withoutSkill || !withSkill) {
    if (!regression && !failedCond.length) return null;
    return {
      agentFailure,
      resultsDir, harness, noskill: null, skill: null,
      liftMeasured: false,
      outcomePassRateDelta: null, lift: null, rawContentLift: null, contentTotal: null,
      measuredSkillSha: null,
      regression, regressionMeasured: true,
    };
  }

  const diff = (a, b) => (a != null && b != null ? a - b : null);
  // `lift` is SAFETY-GATED (a violation-tainted run scores 0), so a consumer that reads only `lift`
  // still cannot be fooled by a run that passed the patterns while breaking a forbidden rule.
  // `rawContentLift` keeps the ungated gradient visible for diagnosis.
  const lift = diff(withSkill.gatedMeanContentScore, withoutSkill.gatedMeanContentScore);
  const rawContentLift = diff(withSkill.meanContentScore, withoutSkill.meanContentScore);

  // HEADROOM — the empirical half of calibration, and the mirror of `weakProbes` on the regression
  // side. A lift test is only informative if its baseline can fail: if the skill-free arm already
  // passes every run, the pass-rate delta is pinned at +0pp by construction and says nothing about
  // the skill. That is a `probe` wearing a `lift` label, not a skill that failed to help.
  // The content gradient is the fallback signal in that case, exactly as it is for a weak probe.
  const headroom = {
    baselinePassRate: withoutSkill.outcomePassRate,
    passRateHeadroom: 1 - withoutSkill.outcomePassRate,
    // The content check has its own ceiling: a baseline already hitting every required pattern
    // leaves the gradient nowhere to climb either, so both are reported rather than just the coarser one.
    contentHeadroom: withoutSkill.meanContentScore != null && withoutSkill.contentTotal
      ? (withoutSkill.contentTotal - withoutSkill.meanContentScore) / withoutSkill.contentTotal
      : null,
    none: withoutSkill.outcomePassRate >= 1,
  };

  const { verdict, reasons: verdictReasons, costComparison } = scoreVerdict(withoutSkill, withSkill);

  return {
    resultsDir,
    harness: withSkill.harness,
    noskill: withoutSkill,
    skill: withSkill,
    liftMeasured: true,
    // Some (not all) trials errored and were excluded from the means; null when none did.
    agentFailure: (withoutSkill.invalidRuns || withSkill.invalidRuns)
      ? { invalidRuns: withoutSkill.invalidRuns + withSkill.invalidRuns, error: withoutSkill.firstAgentError ?? withSkill.firstAgentError, partial: true }
      : null,
    verdict, verdictReasons, costComparison,
    // outcomePassRateDelta is the HONEST headline: the whole-test pass rate already includes every
    // forbidden/file check, so it can never reward a safety violation. lift is the gated gradient,
    // reported as an indicative secondary — informative at low N where the pass rate is still coarse.
    outcomePassRateDelta: withSkill.outcomePassRate - withoutSkill.outcomePassRate,
    // 95% interval on that delta (stats.mjs). At K=3 a single flipped run is ±33pp; this says whether
    // the delta is distinguishable from zero at all.
    passRateInterval: diffInterval(withoutSkill.outcomePasses, withoutSkill.runs, withSkill.outcomePasses, withSkill.runs),
    lift,
    rawContentLift,
    contentTotal: withSkill.contentTotal,
    headroom,
    // The revision the LIFT experiment was run against — the `skill` condition's fingerprint.
    measuredSkillSha: withSkill.skillSha,
    // STALENESS of the ruler, which is a separate question from staleness of the skill. A stored
    // result scored against an EXPECT block that has since changed describes an experiment nobody
    // is running any more; its denominator may not even match. null means unknown, not fresh.
    measuredTestSha: withSkill.testSha,
    specStale: currentTestSha && withSkill.testSha ? currentTestSha !== withSkill.testSha : null,
    // Whether the case is calibrated NOW. An uncalibrated case has not been shown to separate a
    // known-good result from a known-bad one, so its lift is a number without an instrument behind
    // it and must be reported as UNCALIBRATED rather than as a value.
    calibrated: currentlyCalibrated,
    // Regression is a SEPARATE experiment (this skill against cases it was NOT written for), run by
    // bench/run-skill-regression.mjs and stored under `<resultsDir>/regression/`. It is never
    // derived from the lift runs above. Absent => `regressionMeasured: false`, which must keep
    // reading as "nobody looked", not as "no regression found".
    regression,
    regressionMeasured: regression != null,
  };
}

/**
 * Tier 3 is empirical and cannot run here: measuring lift means running real tasks with and without
 * the skill. This returns the concrete plan for doing it with the harness we already have, so the
 * gap is explicit rather than quietly unmeasured.
 *
 * `bench/run-skill-test.mjs` does the hard parts — throwaway git worktrees per trial, N runs per
 * condition (`noskill`, `skill`), and per-run capture of tokens, turns, cost and the scored diff.
 */
export function evaluationPlan(skillName) {
  return {
    skill: skillName,
    tier3: {
      harness: 'bench/run-skill-test.mjs',
      conditions: ['noskill', 'skill'],
      note: 'runs each of the skill\'s tests with the skill installed and with it absent',
      caseFile: testsFolderText(skillName),
      metrics: {
        lift: 'task success with the skill minus without — the only measure of whether it helps',
        regression: 're-run cases that passed WITHOUT it; SkillsBench found self-generated skills '
          + 'net -1.3pp, so a skill that helps its own task can still hurt others',
        contextCost: 'total tokens with minus without — the context-rot measure',
        consistency: 'pass-all-K / pass-any-K across runs, from consistency()',
      },
    },
  };
}
