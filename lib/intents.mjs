/**
 * intents.mjs — normalize a captured session into TYPED INTENTS and SUBGOALS, so clustering can
 * work on what a session was doing rather than on which commands it typed.
 *
 * Why this exists: the original shape key was `repo :: sorted(distinct tool names)`. Measured on the
 * live corpus, `Bash` appeared in 99% of sessions — so the key carried little more than the repo —
 * while a single extra `Grep` or `TaskStop` call forked a whole new shape, leaving 12 successful
 * sessions in 12 groups of one. Non-discriminative and fragmenting at the same time, which is why
 * nothing ever reached the occurrence threshold.
 *
 * The rule this module enforces: **a command is a tool call, not a skill.** `git status`,
 * `git checkout`, `echo`, `ls` are primitives any competent model already emits. They may appear as
 * incidental steps inside a procedure, but they must never be the unit that gets clustered or
 * promoted — distilling them pollutes the library and steals routing traffic from real skills.
 *
 * So: map steps to intents, collapse the plumbing, segment what survives into subgoals, and throw
 * away anything that reduces to a single fragment. What is left is a reusable multi-step subgraph,
 * which is the only thing worth calling a skill.
 *
 * Everything here is deterministic — no model call. It is the cheap filter that runs BEFORE any
 * distillation, so a model is never asked to find meaning in a sequence of `git status`.
 */

/** The typed vocabulary. Ordered roughly explore → change → prove → deliver. */
export const INTENTS = {
  SEARCH: 'search',            // locate something: grep, find, ls, Grep tool
  READ: 'read',                // inspect a file: cat, head, sed -n, Read tool
  EDIT: 'edit',                // change existing source
  WRITE: 'write',              // create a file
  TEST: 'test',                // run a test suite / linter / typecheck
  BUILD: 'build',              // compile, bundle, build an image
  RUN: 'run',                  // execute in the environment: podman/docker exec, manage.py, a script
  HTTP: 'http',                // hit an API: curl, wget
  DEPLOY: 'deploy',            // bring a service up/down, restart, apply
  VCS_INSPECT: 'vcs_inspect',  // git status/diff/log/branch/show — a state LOOK, never a procedure
  VCS_MUTATE: 'vcs_mutate',    // git commit/checkout/push/stash — an atom, only meaningful in context
  DELIVER: 'deliver',          // gh pr, jira, the act of handing work over
  PKG: 'pkg',                  // dependency install
  AGENT: 'agent',              // Skill / Task / openskills — the agent reaching for help
  PLUMBING: 'plumbing',        // echo, pwd, cd, which, mkdir — pure noise
  OTHER: 'other',
};

/** Intents that describe LOOKING at state rather than changing or proving it. */
const INSPECT_ONLY = new Set([INTENTS.SEARCH, INTENTS.READ, INTENTS.VCS_INSPECT, INTENTS.PLUMBING]);
/** Intents that constitute evidence the work was proven to function. */
const VERIFY_INTENTS = new Set([INTENTS.TEST, INTENTS.BUILD, INTENTS.HTTP, INTENTS.RUN]);
/** Intents that change the repo's source. */
const CHANGE_INTENTS = new Set([INTENTS.EDIT, INTENTS.WRITE]);

export { INSPECT_ONLY, VERIFY_INTENTS, CHANGE_INTENTS };

/**
 * The test/lint runners, as one list shared by `verbIntent` and `isVerificationTarget`.
 *
 * They used to be two lists with two different matching rules — the intent classifier wanted the
 * runner as the command's first word, the sink matched it anywhere — so `npx vitest run x.js` was
 * OTHER to one and a verification to the other. Sharing the list is the same technique the author
 * prompt uses for its test format: the two readers cannot disagree if there is only one source.
 */
export const TEST_RUNNERS = 'pytest|unittest|tox|nose|jest|vitest|mocha|ruff|eslint|flake8|mypy|tsc|golangci-lint|shellcheck';

const PLUMBING = /^(echo|printf|pwd|cd|which|env|date|whoami|sleep|mkdir|touch|chmod|chown|clear|export|true|false|basename|dirname|realpath|source|umask)$/;
const SEARCH = /^(grep|rg|ag|ack|find|ls|tree|locate|fd)$/;
const READ = /^(cat|head|tail|less|more|bat|sed|awk|cut|jq|yq|wc|sort|uniq|column|file|stat|nl|xxd|strings|diff)$/;
const PKG = /^(pip|pip3|poetry|npm install|yarn add|pnpm add|apt|apt-get|brew|go get)$/;

/**
 * A shell command verb (from cluster-evidence.mjs `commandVerbs`) mapped to an intent.
 * Ordered most-specific first: `git commit` must not fall through to a bare `git`.
 */
export function verbIntent(verb) {
  if (!verb) return INTENTS.OTHER;
  const v = verb.toLowerCase();
  const head = v.split(' ')[0];

  if (/^git (status|diff|log|branch|show|blame|remote|describe|ls-files|rev-parse|shortlog|reflog)/.test(v)) return INTENTS.VCS_INSPECT;
  if (/^git (commit|checkout|switch|add|push|pull|merge|rebase|stash|cherry-pick|reset|revert|tag|worktree|clone|init|fetch)/.test(v)) return INTENTS.VCS_MUTATE;
  if (head === 'git') return INTENTS.VCS_INSPECT;

  if (/^gh (pr|issue|release|api)/.test(v) || /jira_tool|github_tool|confluence_tool/.test(v)) return INTENTS.DELIVER;
  if (new RegExp(`^(?:${TEST_RUNNERS})$`).test(head)) return INTENTS.TEST;
  if (/\b(test|selftest|lint|check|calibrate|coverage|typecheck)\b/.test(v) && /^(npm|npx|yarn|pnpm|make|go|cargo|node|bash|sh|python3?)/.test(head)) return INTENTS.TEST;
  if (/^(npm run build|yarn build|make|docker build|podman build|go build|cargo build|tsc -b|vite build)/.test(v)) return INTENTS.BUILD;
  if (/^(docker|podman)(-compose)? (compose |)?(up|down|start|stop|restart)/.test(v) || /^systemctl/.test(v) || /^kubectl (apply|rollout|delete)/.test(v)) return INTENTS.DEPLOY;
  // BEFORE the runner-anywhere rule below, deliberately. `podman exec app-tools pytest` is a
  // TEST by any reading, but typing it that way costs it the `container` entry on the integration
  // surface, which only counts DELIVER/HTTP/RUN — and the container is real evidence about how the
  // work was done. RUN is already a verification intent, so nothing downstream loses the proof.
  if (/^(docker|podman) (exec|run)/.test(v)) return INTENTS.RUN;
  // A runner ANYWHERE in the command, not only as its first word.
  //
  // The rule above it matches `pytest …` and the one above that matches `npm run test`, so between
  // them they missed the most common spelling in this workspace: `npx vitest run src/Foo.spec.js`
  // classified as OTHER — not a verification — because the head is `npx` and the command contains
  // no bare word `test`. The same command reached `verificationSink` regardless, since
  // `isVerificationTarget` has always matched the runner anywhere. Two code paths with different
  // ideas of what counts as proof is how a window ends up with a test runner in its sink and
  // `verified: false` on its envelope, which then reads as `explore` where the work was `verify`.
  // Both now share TEST_RUNNERS, so they cannot drift apart again.
  if (isVerificationTarget(v)) return INTENTS.TEST;
  if (/^(curl|wget|http|httpie)$/.test(head)) return INTENTS.HTTP;
  if (/^(psql|mysql|sqlite3|redis-cli|mongo)$/.test(head)) return INTENTS.RUN;
  if (PKG.test(v) || PKG.test(head)) return INTENTS.PKG;
  if (/openskills/.test(v)) return INTENTS.AGENT;

  if (PLUMBING.test(head)) return INTENTS.PLUMBING;
  if (SEARCH.test(head)) return INTENTS.SEARCH;
  if (READ.test(head)) return INTENTS.READ;
  if (/^(python3?(\.\d+)?|node|go|bash|sh|ruby|perl|java)$/.test(head)) return INTENTS.RUN;
  return INTENTS.OTHER;
}

/**
 * How much a compound command's intents outrank each other.
 *
 * `git stash -q --include-untracked && node --test scheduler.test.mjs` typed as `vcs_mutate`,
 * because the old rule was "the first verb that is not inspect-only wins" and `git stash` came
 * first. That is a test run with a stash in front of it: the verification vanished from the sink,
 * the subgoal read `deliver`, and the window's boundary fired on a handoff that never happened.
 *
 * Handing over ranks above proving, proving ranks above doing, and the git ATOMS
 * (`stash`, `add`, `checkout`) rank below everything — they are setup, and they are the verbs most
 * likely to be typed first. Inspect-only is last, unchanged.
 */
const INTENT_RANK = {
  [INTENTS.DELIVER]: 0,
  [INTENTS.TEST]: 1,
  [INTENTS.BUILD]: 1,
  [INTENTS.DEPLOY]: 2,
  [INTENTS.RUN]: 2,
  [INTENTS.HTTP]: 2,
  [INTENTS.EDIT]: 2,
  [INTENTS.WRITE]: 2,
  [INTENTS.PKG]: 3,
  [INTENTS.AGENT]: 3,
  [INTENTS.OTHER]: 4,
  [INTENTS.VCS_MUTATE]: 5,
  [INTENTS.SEARCH]: 6,
  [INTENTS.READ]: 6,
  [INTENTS.VCS_INSPECT]: 6,
  [INTENTS.PLUMBING]: 7,
};

/** git verbs that actually HAND WORK OVER, as opposed to the atoms that set up for it. Carried
 *  separately so a `pytest && git commit` still ends a procedure window even though the step now
 *  types as a test run. */
const HANDOFF_VCS = /^git (commit|push|merge|tag|cherry-pick|revert)/;

/** A single captured step reduced to an intent, or null when it carries none. */
export function stepIntent(step, { commandVerbs }) {
  const tool = step?.tool_name;
  if (!tool) return null;
  if (tool === 'Read' || tool === 'NotebookRead') return { intent: INTENTS.READ, target: step.tool_input?.file_path || null };
  if (tool === 'Grep' || tool === 'Glob') return { intent: INTENTS.SEARCH, target: step.tool_input?.path || null };
  if (tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') return { intent: INTENTS.EDIT, target: step.tool_input?.file_path || null };
  if (tool === 'Write') return { intent: INTENTS.WRITE, target: step.tool_input?.file_path || null };
  if (tool === 'Skill' || tool === 'Task' || tool === 'Agent') return { intent: INTENTS.AGENT, target: step.tool_input?.skill || null };
  if (tool.startsWith('mcp__')) return { intent: INTENTS.OTHER, target: tool };
  if (tool !== 'Bash') return { intent: INTENTS.OTHER, target: tool };

  // One Bash call is often several commands. Its intent is the most SIGNIFICANT one it ran —
  // `grep x && pytest tests/` is a test run that happened to grep first, not a search.
  const verbs = commandVerbs(step.tool_input?.command);
  if (!verbs.length) return null;
  const ranked = verbs.map((v) => ({ verb: v, intent: verbIntent(v) }));
  // Stable sort by rank: ties keep the order they were typed in, so `pytest && npm run build` is
  // still the pytest run it reads as.
  const best = ranked.map((r, i) => ({ ...r, i }))
    .sort((a, b) => (INTENT_RANK[a.intent] ?? 4) - (INTENT_RANK[b.intent] ?? 4) || a.i - b.i)[0];
  // Every runner in the command, not just the winning verb. One `&&` chain can prove something AND
  // hand it over, and the sink must not depend on which of the two happened to rank higher.
  const verifyTargets = ranked
    .filter((r) => r.intent === INTENTS.TEST || r.intent === INTENTS.BUILD || isVerificationTarget(r.verb))
    .map((r) => r.verb);
  return {
    intent: best.intent,
    target: best.verb,
    errored: hasError(step),
    verifyTargets,
    handoff: ranked.some((r) => HANDOFF_VCS.test(r.verb.toLowerCase())),
  };
}

/**
 * Does this command target actually PROVE something, whatever intent it was typed as?
 *
 * `podman exec app-tools pytest tests/` types as RUN, not TEST — correctly, because reaching
 * into a container IS an integration surface and the profile reads that. But `verifications` only
 * collected TEST and BUILD runs, so a containerised pytest contributed no verification sink at all.
 * That matters here more than almost anywhere: this repo's own rules say the way to run pytest is
 * `podman exec app-tools pytest`, so every real web-app session was losing the facet that
 * carries the most weight in clustering — and losing it silently, since the session still read
 * `verified: true`.
 *
 * Kept as a separate predicate rather than by retyping the intent, so the container stays on the
 * integration surface AND the runner reaches the sink. One command can be both.
 */
export function isVerificationTarget(target) {
  const v = String(target || '').toLowerCase();
  if (!v) return false;
  // A package QUERY is not a verification. `pip show ruff` reached the sink because the scan looks
  // for a runner anywhere in the command and `ruff` is one — but showing a package's metadata
  // proves nothing. Same for a container build TAG: `podman build mock-server:local` put an
  // image name in the sink, where it is a parameter rather than a runner.
  if (/^(?:pip3?|npm|yarn|pnpm|poetry)\s+(?:show|list|info|view|ls|why)\b/.test(v)) return false;
  if (/^(?:docker|podman)\s+build\b/.test(v)) return false;
  return new RegExp(`(^|\\s)(?:${TEST_RUNNERS}|go test|cargo test|manage\\.py test)(\\s|$)`).test(v)
    || /\b(npm|npx|yarn|pnpm|make)\s+(run\s+)?[\w:-]*(test|selftest|lint|check|coverage|typecheck|build)\b/.test(v);
}

function hasError(step) {
  const r = step?.tool_response;
  if (!r) return false;
  if (typeof r.stderr === 'string' && r.stderr.trim()) return true;
  return r.exit_code != null && r.exit_code !== 0;
}

/**
 * Collapse a step sequence into the compressed intent run-list clustering actually sees.
 *
 * Three reductions, each one of the brief's drop rules:
 *  - plumbing is removed outright (`echo`, `pwd`, `mkdir` describe nothing);
 *  - a run of the same intent becomes ONE entry carrying its length, so a session that grepped
 *    forty times and one that grepped twice are the same shape;
 *  - repeated identical targets inside a run are counted as redundancy rather than progress.
 *
 * The `count` is kept rather than discarded because it is the cost signal — a 40-long read run is a
 * session that could not find its way, which is evidence about a MISSING skill even though it is
 * not itself a procedure.
 */
export function collapseIntents(steps, { commandVerbs }) {
  const typed = [];
  (steps || []).forEach((step, index) => {
    const t = stepIntent(step, { commandVerbs });
    if (!t || t.intent === INTENTS.PLUMBING) return;
    // The step's ORIGINAL index and timestamp ride along. Collapsing threw both away, which made
    // intra-session segmentation impossible to build on top: you cannot cut a session at "the
    // twenty-minute gap" or "the start of a new user turn" from a sequence that has forgotten when
    // anything happened. Carried, never interpreted here — motifs.mjs owns the boundary rules.
    typed.push({ ...t, index, ts: step?.ts || null });
  });
  const runs = [];
  for (const t of typed) {
    const last = runs[runs.length - 1];
    if (last && last.intent === t.intent) {
      last.count += 1;
      last.endIndex = t.index;
      if (t.ts) last.endTs = t.ts;
      if (t.target) last.targets.add(t.target);
      for (const v of t.verifyTargets || []) last.verifyTargets.add(v);
      if (t.handoff) last.handoffs += 1;
      if (t.errored) last.errors += 1;
      continue;
    }
    runs.push({
      intent: t.intent,
      count: 1,
      targets: new Set(t.target ? [t.target] : []),
      // Runners found ANYWHERE in the run's commands, and whether any of them handed work over.
      // Both are kept beside the winning intent rather than folded into it: a run can prove and
      // deliver at once, and collapsing that to one label is what lost the sink in the first place.
      verifyTargets: new Set(t.verifyTargets || []),
      handoffs: t.handoff ? 1 : 0,
      errors: t.errored ? 1 : 0,
      startIndex: t.index,
      endIndex: t.index,
      startTs: t.ts,
      endTs: t.ts,
    });
  }
  return runs.map((r) => ({ ...r, targets: [...r.targets], verifyTargets: [...r.verifyTargets] }));
}

/**
 * Segment the collapsed runs into SUBGOALS — the unit the brief says to cluster on.
 *
 * The boundaries are the classic shape of real work: you look for the thing, you change it, you
 * prove the change, you hand it over. A session that never leaves `explore` is research; one that
 * goes explore → patch → verify → deliver is a procedure, and the ORDER is the part a skill
 * encodes. `diagnose` is called out separately because "it broke, I looked, I fixed it, I re-ran"
 * is the single most valuable pattern to capture and the one a command-level view cannot see.
 */
export const SUBGOALS = {
  EXPLORE: 'explore', REPRODUCE: 'reproduce', PATCH: 'patch', VERIFY: 'verify',
  DIAGNOSE: 'diagnose', DELIVER: 'deliver', SETUP: 'setup',
};

export function segmentSubgoals(runs) {
  const out = [];
  let patched = false;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    let subgoal;
    if (CHANGE_INTENTS.has(r.intent)) { subgoal = SUBGOALS.PATCH; patched = true; }
    else if (r.intent === INTENTS.DELIVER || r.intent === INTENTS.VCS_MUTATE) subgoal = SUBGOALS.DELIVER;
    else if (r.intent === INTENTS.PKG || r.intent === INTENTS.DEPLOY || r.intent === INTENTS.BUILD) subgoal = SUBGOALS.SETUP;
    else if (VERIFY_INTENTS.has(r.intent)) subgoal = patched ? SUBGOALS.VERIFY : SUBGOALS.REPRODUCE;
    else subgoal = SUBGOALS.EXPLORE;

    // An exploration run that FOLLOWS an errored verify is not exploring — it is diagnosing. This is
    // the error → diagnosis → fix → re-verify shape, and it only exists at this level of the trace.
    const prev = runs[i - 1];
    if (subgoal === SUBGOALS.EXPLORE && prev && prev.errors > 0 && VERIFY_INTENTS.has(prev.intent)) {
      subgoal = SUBGOALS.DIAGNOSE;
    }
    const last = out[out.length - 1];
    if (last && last.subgoal === subgoal) { last.runs.push(r); continue; }
    out.push({ subgoal, runs: [r] });
  }
  return out;
}

/**
 * The cheap envelope — facets that separate "explore a repo" from "land a migration" without
 * reading a single command string, computed from a run list alone.
 *
 * Split out from `sessionEnvelope` so a MOTIF WINDOW (a slice of one session's runs — see
 * motifs.mjs) is described by exactly the same code as a whole session. Two descriptions of "what
 * this work was" that drift apart is how a segmentation layer starts measuring something subtly
 * different from the layer above it.
 */
export function envelopeFromRuns(runs) {
  const subgoals = segmentSubgoals(runs);
  const intents = new Set(runs.map((r) => r.intent));
  const writes = runs.filter((r) => CHANGE_INTENTS.has(r.intent)).flatMap((r) => r.targets);
  const verifications = runs.flatMap((r) => [
    ...(r.intent === INTENTS.TEST || r.intent === INTENTS.BUILD ? r.targets : r.targets.filter(isVerificationTarget)),
    ...(r.verifyTargets || []),
  ]);
  const errors = runs.reduce((n, r) => n + r.errors, 0);
  // Directories, not files: two sessions editing different files under the same package are the
  // same kind of work; two editing the same-named file in different packages are not.
  const writeDirs = [...new Set(writes.map((f) => String(f).split('/').slice(0, -1).join('/')).filter(Boolean))];

  return {
    runs,
    subgoals,
    subgoalPath: subgoals.map((s) => s.subgoal),
    intents: [...intents],
    writeDirs,
    verifications: [...new Set(verifications)],
    errors,
    // "Did it close the loop?" — changed something AND proved it.
    changed: runs.some((r) => CHANGE_INTENTS.has(r.intent)),
    verified: runs.some((r) => VERIFY_INTENTS.has(r.intent)),
    // "Reached a deliver subgoal" — a commit counts, because handing work over is what the subgoal
    // means and the path already types it that way. Keeping the flag narrower than the path it
    // summarizes made a session read as `…→deliver` with `delivered: false`.
    delivered: runs.some((r) => r.intent === INTENTS.DELIVER || r.intent === INTENTS.VCS_MUTATE),
    // Narrower, and separate: did it reach an EXTERNAL system (a PR, a ticket) rather than only the
    // local git history?
    handedOff: runs.some((r) => r.intent === INTENTS.DELIVER),
    recovered: runs.some((r, i) => r.errors > 0 && runs.slice(i + 1).some((n) => VERIFY_INTENTS.has(n.intent) && n.errors === 0)),
    // Tool calls the runs actually account for. Excludes plumbing, which is the point: a window
    // whose "size" is thirty `echo`s is not thirty steps of work.
    toolCalls: runs.reduce((n, r) => n + r.count, 0),
    // Cost signal: a long run of one intent is the agent going in circles.
    longestRun: runs.reduce((n, r) => Math.max(n, r.count), 0),
  };
}

/**
 * The whole-session envelope. `toolCalls` is overridden with the RAW step count here — for a
 * session that number is the captured cost including the plumbing, and existing readers mean it
 * that way.
 */
export function sessionEnvelope(session, { commandVerbs }) {
  const runs = collapseIntents(session.steps, { commandVerbs });
  return { ...envelopeFromRuns(runs), toolCalls: (session.steps || []).length };
}

/**
 * The deterministic eligibility gate, run BEFORE any model sees the session.
 *
 * Every rule here answers "is this a procedure, or is it a primitive the model already knows?".
 * A session that only looked at state, or that changed nothing and proved nothing, has no procedure
 * in it to distil — and the single most important rule is the last one: a fragment of length one is
 * a tool call. `git status` is not a skill no matter how often it recurs.
 */
export const MIN_INTENT_FRAGMENTS = 3;

export function eligibility(envelope) {
  const reasons = [];
  const meaningful = envelope.runs.filter((r) => !INSPECT_ONLY.has(r.intent));
  if (envelope.runs.length < MIN_INTENT_FRAGMENTS) {
    reasons.push(`fewer than ${MIN_INTENT_FRAGMENTS} intent fragments after merging repeats. A few tool calls are too little to be a procedure`);
  }
  if (!meaningful.length) {
    reasons.push('only inspect intents (search, read, git status/diff/log). It only looked around and did no work');
  }
  if (!envelope.changed && !envelope.verified) {
    reasons.push('nothing was changed and nothing was checked, so there is no procedure to learn from');
  }
  return { eligible: reasons.length === 0, reasons };
}
