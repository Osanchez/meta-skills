# Design notes

The original README of the meta-skills subsystem: why each piece is shaped the way it is. For setup and
deployment see the top-level README.


Turns the meta-skills loop from a *recommender* (detect a gap, point a human at the docs) into
an *autonomous author* (draft/repair skills from what actually happens when agents work, human
veto as the only manual step).

**Status: fully built.** Capture → redact → cluster → author (a model API, or Claude Code or Codex on a Mac) → gate → review → approve
→ branch/PR, plus a local web UI (Dashboard / Skills / Evals / Review queue / Atlas / Schedules /
Settings), a systemd unit, a podman-compose path, and a pluggable session-storage backend
(sqlite by default, or a JSON file per session, or DynamoDB).
Authoring and delivery both ship **disabled by default** — nothing calls a model or touches git
until you turn the jobs on.

## Quick start

```bash
cp .env.example .env   # optional — blank is fine
npm run ms:capture:install     # wire the hooks into ~/.claude/settings.json (idempotent) and start
                               # recording — capture begins on your NEXT tool call
npm run ms:serve               # the web UI at http://127.0.0.1:8095/
npm run ms:status              # hooks installed?, storage backend, session counts, token expiry
npm run ms:selftest            # the full test suite
```

To run it as a persistent service instead of a foreground command, or in a container: see the
`setup-metaskills-hub` skill (`npx openskills read setup-metaskills-hub`) — it covers systemd,
launchd, and `docker/`.

## Layout

| Path | What it does |
|---|---|
| `lib/redact-rules.mjs`, `lib/redact.mjs`, `lib/egress-guard.mjs` | Fail-closed redaction (secrets/passwords/keys/tokens/PII — not source code) and a second, independent check before anything reaches a model. |
| `lib/session.mjs` | Capture spool → prompt/turn boundaries → finalize state machine. Every `UserPromptSubmit` appends a timestamp-only `prompt-boundary`; a `Stop` seal is recorded separately, because it means the AGENT stopped, not that a human typed. |
| `lib/session-store/` | Where FINALIZED session records live — pluggable backend, see below. |
| `lib/cluster.mjs`, `lib/outcome.mjs` | Group sessions into authoring/heal candidates; label success/failure/unknown. |
| `lib/intents.mjs`, `lib/cluster-intent.mjs` | Typed intents + subgoal structure — clustering on what a session DID rather than which tools it called. Advisory. |
| `lib/motifs.mjs`, `lib/cluster-motif.mjs` | Cut a session into **procedure windows** and cluster those. The unit of a skill is a procedure, not a working day. Advisory. |
| `lib/linkage.mjs` | Complete-linkage agglomeration, shared by both detectors. Single linkage chained 9 of 11 sessions into one blob — see the module header. |
| `lib/pre-author-gates.mjs` | Six deterministic checks on the CLUSTER, before the paid model call. Enforced inside `authorCandidate`, so every entry path goes through it. |
| `lib/cluster-snapshot.mjs` | Persisted detector output — diagnostic only; nothing reads a snapshot back to make a decision. |
| `lib/motif-labels.mjs`, `bench/calibrate-motifs.mjs` | Hand-labelled motif pairs and the session-split hold-out that has to justify the motif threshold. |
| `lib/session-summary.mjs`, `lib/embedder.mjs`, `lib/kmeans.mjs`, `lib/partition-metrics.mjs`, `lib/atlas.mjs` | The **Atlas**: one model line per real session, embedded locally (all-MiniLM-L6-v2 via `@huggingface/transformers` — CPU, ~23 MB downloaded once into `state/models/`, no dollar cost), k chosen by silhouette scan, clusters named by the model. A **SUBJECT** instrument by declaration — it answers "what was this session about", which is the opposite of what the procedure gates ask, so an atlas cluster may never be quoted as evidence two sessions share a procedure and nothing in it feeds authoring. `npm run ms:atlas`, `ms:calibrate:atlas`; domains are configured in the committed `atlas.config.json`. |
| `lib/mutation-similarity.mjs`, `bench/mine-mutation-patterns.mjs` | **ADVISORY** third instrument, gates nothing. Scores two windows by what they CHANGED AND RAN and ignores what they read — the discovery half measured BELOW chance (AUC 0.449) because investigation targets are the SUBJECT. `npm run ms:patterns` mines recurring product-domain mutation patterns and consolidates spellings of one phenomenon by window overlap; it STATES EVIDENCE and never grants eligibility. |
| `lib/candidates.mjs` | The review-queue state machine (`clustered → authoring → gated → awaiting_review → approved → merged`), plus `superseded` — a newer revision of the same skill from the same cluster retires the older one still in the queue. Distinct from `rejected`: nobody judged it bad, it stopped being current. |
| `lib/providers/*`, `lib/prompt.mjs`, `lib/author.mjs` | The provider adapters, prompt builder, and author→gate→retry loop. |
| `lib/gates.mjs`, `lib/staging.mjs` | Runs the schema, references and forbidden-strings gates, the tests and contract gates, and the 11 structure checks against a staged candidate; the path-safe staging writer + diff producer. |
| `lib/merge.mjs` | The approve action: worktree → commit → (push → PR). |
| `lib/scheduler.mjs`, `lib/cron.mjs`, `lib/locks.mjs` | The in-process cron loop driving the six scheduled jobs (`capture-ingest`, `cluster`, `author`, `gate`, `library-eval`, `canary-monitor`). |
| `web/` | The `node:http` server, API routes, and `web/app/` — a Vite/React frontend that `web/ensure-built.mjs` builds on serve (`ms:ui:install` / `ms:ui:build` / `ms:ui:dev`). |
| `hooks/` | The `PostToolUse`/`UserPromptSubmit`/`Stop`/`SessionEnd` hook scripts + installer. `UserPromptSubmit` is load-bearing: procedure-window boundaries are cut on the moments a human actually typed. |
| `docker/`, `metaskills.service` | The two deployment paths — container and systemd. |
| `tests/` | `node --test` suites, including a **programmatically-generated** fixture corpus (`corpus.mjs`) — no credential-shaped literal is ever committed. |

## Turning capture on and off

Installing the hooks IS the switch. There is no `state/capture.enabled` marker any more — a flag
behind an installed hook only allowed one useless state, "hooks installed, recording nothing", so
capture is now unconditional:

```bash
npm run ms:capture:install     # start recording
npm run ms:capture:uninstall   # stop recording
```

Hooks are installed at **user level**, so once installed they apply to every Claude Code project on
this machine, not just this repo. The Settings tab reports whether they are installed; it does not
offer a toggle.

## Redaction scope

The rule is narrow and deliberate: **secrets, passwords, keys, tokens, and identity/PII are
redacted or dropped; source code, commands, and diffs are not.** Full bash commands and full diff
bodies egress by design when authoring is enabled, because withholding them would gut what the authoring loop
learns from. Two independent fail-closed layers (per-step in `redact.mjs`, per-session in
`session.mjs`) re-verify the *entire* serialized record against the credential rules regardless
of which fields were explicitly redacted — a leftover match drops the step/session, logging only
the reason, never the content.

## Session storage — sqlite by default, JSON or DynamoDB when you want it

`lib/session-store/index.mjs` is the only module any other code imports for reading/writing
**finalized** session records (the live capture spool always stays local — it's ephemeral,
single-process working state, not the durable data this exists to relocate). Three backends,
picked by `storage.backend` in config (or `METASKILLS_STORAGE_BACKEND` env) — the default is
`sqlite` (`state/metaskills.db` via `node:sqlite`: no daemon, no dependency, indexed; on first
use it imports any existing JSON session files and leaves them in place, so switching back to
`local` loses nothing):

- **`local`** (default) — `state/sessions/finalized/*.json`, exactly as before.
- **`dynamodb`** — same SDK calls whether pointed at DynamoDB Local (dev) or real AWS DynamoDB
  (production) — swapping is a config change, not a code change:
  ```bash
  cd docker
  ./metaskills.sh db:up       # starts DynamoDB Local (amazon/dynamodb-local, in-memory)
  ./metaskills.sh db:setup    # creates the table (idempotent)
  export METASKILLS_STORAGE_BACKEND=dynamodb
  export DYNAMODB_ENDPOINT=http://127.0.0.1:8000
  npm run ms:serve
  ```
  For real AWS: leave `DYNAMODB_ENDPOINT` unset and let the AWS SDK's default credential chain
  (env vars, shared config, IAM role) take over — `lib/session-store/dynamodb.mjs` only passes
  explicit fake credentials when an `endpoint` override is set (the DynamoDB Local case).

Why DynamoDB Local over a simpler local stand-in: it's the actual AWS API, so there's no rewrite
later, only a config change. Why not S3: the pipeline's own code (`cluster.mjs`, the metrics
routes) already loads every session into memory and filters in JS — that's a key-value access
pattern, not a query workload, and DynamoDB's on-demand billing means an idle table costs nothing.
`listSessions()` does a full `Scan` — this matches that access pattern; it is not a general
query layer, and a GSI hasn't been added because nothing here needs one yet.

## Test isolation

`npm run ms:selftest` preloads `tests/setup-isolated-state.mjs`, which points
`METASKILLS_STATE_DIR` and `METASKILLS_ENV_FILE` at a fresh temp directory **per test child
process**, then removes it on exit.

It has to be a preload (`node --test --import …`), not setup inside a test file: `paths.mjs` resolves
`STATE_DIR` once at import time, so setting the variable later is too late.

This is not hygiene for its own sake. Before it, the suite wrote into the developer's real state and
that leaked into the product:

| Symptom | Cause |
|---|---|
| Settings usage meter read 8,196 tokens against 18 real ones | fixture rows appended to `llm-usage.jsonl` |
| `ms-dbg-*`, `ms-test-env-*` rows in the review queue | candidates left in `state/candidates/` |
| 1,522 orphaned staging dirs, 6.1 MB | staging written, candidate cleaned up, staging not |
| A flaky scheduler test | two test files sweeping the same `state/sessions/` concurrently |
| Tests backing up the developer's `.env` to run at all | `.env` is the real credentials file |

Because every mutable path derives from `STATE_DIR`, one override relocates the whole writable
surface: sessions, candidates, staging, gates, schedules, the config override, locks, runs, and all
four logs. `.env` needed its own variable since it sits beside the code rather than under `state/`.

`tests/isolation.test.mjs` is the guard: run the suite without the preload and it fails loudly rather
than quietly resuming the old behaviour. Verified by snapshotting every real state file, running the
suite three times, and confirming every checksum unchanged — including `.env` — with no stray
`feature/ms-*` branches and no leftover temp directories.

## Getting a skill authored end to end

The pipeline is `capture-ingest → cluster → author → gate → review`. Four separate defects each
stopped it dead before a candidate could ever reach review; all four are fixed, and the chain has now
been run unattended to `awaiting_review` with **Structure gate at 100/85**.

**1. Sessions were never labelled.** `finalizeSession` writes `outcome: 'unknown'` and `labelSession`
had *no caller at all* — while `detectAuthoringCandidates` only considers `outcome === 'success'`. So
clustering could never propose anything, regardless of how the schedules were set. `capture-ingest`
now labels every unlabelled session.

**2. The test-result classifier read words, not results.** It matched `FAIL|failing|Error:|✗`
anywhere in the output, and test OUTPUT contains test NAMES — a real session was labelled `failure`
because a *passing* test is called "detects a failing test command". Now it reads structured
summaries in confidence order: `# fail 0`, `N failed`/`N failing`, pytest's `FAILED [ 42%]`, TAP's
`not ok`. The required digit in the counted forms is what keeps them safe from names.

**3. "Any failure anywhere" was the wrong aggregation.** Development is run → fail → fix → pass, so a
session with 34 passing runs and 7 failing ones came out `failure`. The **last conclusive run** wins.

**4. The egress guard blocked the pipeline with its own vocabulary.** Its keyword regex matched
substrings, so `auth` inside **"authoring"** matched — and every authoring candidate's cluster id is
`authoring::<repo>::Bash+Edit+Skill+Write`, whose `+`-joined tool list is a 21-character high-entropy
token. Every candidate blocked itself. The same substring rule matched `pwd` in `$(pwd)` and `secret`
inside a filename, so ordinary shell transcripts were blocked too. Keywords are now matched as words
(boundary = "not adjacent to a letter", so `GH_TOKEN` still matches where `\b` would fail), and
paths, URL fragments and env-var names are excluded from the entropy scan.

### The gate the model cannot pass without help

Schema gate rejects a draft containing prohibited patterns — `.claude/skills/`, absolute home paths,
force-push, hard-reset. The author prompt never mentioned them, so the model could not comply: it
learns from **real transcripts**, which are full of exactly those strings. One run scored Structure gate at
100/100 and was still rejected for "references `.claude/skills/`".

`prompt.mjs` now renders that list into the prompt **from `PROHIBITED_IN_SKILLS` itself**, so gate and
prompt cannot drift, and tells the model why a transcript is not a template to copy.

### What still gates a real unattended run

Two things, and they are different in kind.

**Recurrence.** `clustering.authoring.minOccurrences` is **3** sessions sharing a shape key of
`(repoName, sorted set of tool names)`. That key is measurably broken — `Bash` appears in 99% of
sessions, so it barely distinguishes anything, while one extra `Grep` forks a whole new shape. On the
live corpus it puts 11 successful sessions into 11 groups of one, which is why the automatic path has
never proposed anything. `cluster-motif.mjs` is the answer to that (16 groups at support ≥ 2 distinct
sessions, 6 at ≥ 3), but its threshold is inherited rather than calibrated at window grain, so it
authors nothing unattended.

**The pre-author gates.** Before any model call, `pre-author-gates.mjs` asks whether there is a
procedure in the cluster worth paying to write up:

| Check | Refuses |
|---|---|
| `support` | fewer than 2 distinct sessions — one occurrence is an anecdote |
| `distinct-days` | one calendar day. **Off by default** (`clustering.preAuthor.requireDistinctDays`); when on, **graded**: blocking from 3 sessions upward, a warning below. Unconditional, it refused exactly one live cluster — the PR review, the most transferable thing in the corpus |
| `eligibility` | a member that fails the intent gate |
| `not-plumbing` | nobody closes a loop: no change→prove, no external system driven, no error recovered |
| `not-a-blob` | member prompts share nothing and no ticket key. Measured **both** ways — Jaccard (bar 0.10) *and* the overlap coefficient (bar 0.30), because Jaccard punishes length asymmetry and a 66-term handoff next to `lets review PROJ-10001` scored 0.0149 against an overlap of 0.500 |
| `no-verification-sink` | nothing in the cluster ever ran a test, a build or a linter. There is no prove step to write a verification gate from, and handoff-only work stays non-authorable until something proves it |
| `not-harness-selfwork` | every write lands in this repo's own tooling tree AND the only proof is this repo's own runner. Lifted by an external system (github/jira/confluence) or a product repo's runner |
| `novelty` | already covered by a live skill or a pending draft. Runs against a PROXY description built from cluster facets, labelled as one |

A blocked cluster produces **no candidate at all** on the unattended path — no bill, no staging
directory, no review-queue row to dismiss — and the cluster job logs which check refused it.

Authoring past a block is always available and never silent: it takes a written reason (≥ 12
characters), which is stored on the candidate as `preAuthorOverride` and written to the audit log.
There is deliberately no force flag.

```bash
npm run ms:calibrate:motifs            # what the motif threshold can honestly claim (today: PROXY-labelled and stale — see below)
node bench/calibrate-motifs.mjs pairs  # the pairs nearest the threshold, where a label changes the answer
```

## The review queue

Two views on one route, with real URLs:

- **`/review`** — the queue. One row per candidate, titled by the **skill it would add or update**,
  with its kind, rev, status, and a one-line test summary (`tests FAIL · 72/100`). Candidates
  awaiting review sort first.
- **`/review/<candidateId>`** — that candidate's detail page: why it was proposed, its branch and
  commit with the **Create PR** button, a grouped test report, the diff, and the Approve / Reject /
  Re-run tests actions.

The test report is grouped so it reads as a report rather than a wall of lights: blocking gates
first, then the structure rubric with its score against the passing threshold, then anything not
evaluated. Each failing row carries its own evidence inline — `missing: assets/foo.md`,
`found: <forbidden string>`, `errors: …` — instead of making you re-run the gate from a shell to
find out why.

### URLs are real paths, not hash fragments

`#/review` was replaced with `/review`. A hash fragment never reaches the server, so it cannot be
opened, bookmarked or linked; `web/static.mjs` already served `index.html` for unmatched non-API
paths, so real paths work. Tabs are `<a href>` elements, so modifier- and middle-click still open a
new tab.

One trap this exposes: **asset paths in `index.html` must be root-absolute** (`/js/main.mjs`, not
`js/main.mjs`). With relative paths a deep link to `/review/<id>` makes the browser request
`/review/<id>/js/main.mjs`, the SPA fallback answers with `index.html`, and the module load dies on
`Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of
"text/html"`. Tab clicks worked; only deep links broke.

### Orphaned staging directories

A staged package lives at `state/staging/<candidateId>/`, so once the candidate record is gone it is
unreachable by definition. `pruneOrphanStaging()` reclaims those, and the `capture-ingest` job calls
it each run. This was not theoretical: 1,522 orphaned directories (6.1 MB) had accumulated, almost
all from test runs that clean up the candidate but not its staging.

## What is and is not a setting

Three switches were removed because they were second gates on decisions already made elsewhere, and
each one produced a state where the system looked configured and did nothing:

| Removed | Why | What decides it now |
|---|---|---|
| `capture.enabled` | A marker file behind an installed hook. Installing the hook IS the opt-in; the flag only allowed "hooks installed, recording nothing". | Whether the hooks are installed (`ms:capture:install` / `:uninstall`) |
| `authoring.enabled` | A global switch in front of the `author` job, so an enabled author schedule still skipped every run. | The `author` job's schedule |
| `scheduler.enabled` | A global switch in front of per-job schedules, so a fully configured Schedules tab did nothing. | Each job's own `enabled` flag |
| `delivery.prMode` | Four values, three of them wrong: `off` just meant "don't approve", and `push` produced a branch on origin that no PR pointed at. | Nothing — every skill takes the same route |

What the header shows instead is **readiness**, not on/off: whether the selected harness's CLI is
on this machine, whether a `GH_TOKEN` is present, whether the hooks are installed, whether the tick loop is running.

## Where authored skills are written

**Always `.ai-shared/skills/<name>/`, never `.claude/`.** `.ai-shared/` is the canonical source; the
provider directories (`.claude/`, `.cursor/`, `.kiro/`, `.github/`) are generated from it by
`npm run ai:sync`, and installed to `~/.claude/skills` by `npm run ai:setup`. The pipeline writes only
the canonical source and never the generated output.

Three things enforce that, at different layers:

- `merge.copyStagedIntoWorktree` commits to `join(worktreePath, '.ai-shared', 'skills', skillName)` —
  the destination is not derived from anything the model produced.
- `staging.mjs` restricts a staged package to `SKILL.md` plus one segment under
  `assets/`, `references/` or `scripts/`, so a model cannot write a path of its choosing at all.
- **Schema gate rejects a skill whose body even mentions `.claude/skills/`** — which is what failed a real
  run that had otherwise scored Structure gate at 100/100.

The pipeline deliberately does **not** run `ai:sync` itself: the skill is not in the repo until the PR
merges, and installation happens per machine afterwards. The generated PR body says so, so whoever
merges knows the skill is inert until they run it:

> **Canonical source only.** This adds `.ai-shared/skills/<name>/` — nothing under `.claude/` is
> touched.
>
> After merging, run `npm run ai:sync && npm run ai:setup` to project it into the provider
> directories and install it. Until then the skill exists in the repo but no agent can load it.

## Delivery: branch during authoring, PR at review

Every authoring attempt commits the staged package to the skill's own branch and pushes it —
**including the attempts that fail their gates**. That is the point: `git log <branch>` becomes the
record of how a skill was arrived at, and a skill that keeps failing leaves evidence instead of
disappearing. The push is recorded as `delivery` metadata and deliberately does **not** move the
review lifecycle, so the candidate stays `authoring`/`gated` while its branch accumulates commits.

Opening the PR is a separate, human-triggered step from the review queue
(`POST /api/candidates/:id/pr`), taken after the gate results and canary have actually been looked
at. It refuses rather than guesses: no branch pushed, nothing on origin, a PR already open, or no
`GH_TOKEN` each return a 409 with the reason.

There is no `branched` lifecycle status any more — the branch exists long before approval.

Without a `GH_TOKEN` the commit still lands locally and `delivery.pushSkippedReason` says why, so a
missing credential costs you the push, not the draft.

## Canary: post-merge monitoring

The `canary-monitor` scheduled job (`lib/canary.mjs`) is the CANARY / MONITOR stage of
the autonomous pipeline (the phase after merge), and closes a gap `merge.mjs` names explicitly:
nothing else ever moves a candidate past `approved`. It does two independent things, every run:

1. **Reconciles PRs.** For every `approved` candidate with a PR open, it asks GitHub the PR's real
   state. MERGED → the candidate becomes `merged` (with `mergedAt` and `mergeCommitSha` recorded from
   GitHub, not guessed). CLOSED unmerged → `failed`. Still OPEN, or nothing to ask (no PR yet, no
   `GH_TOKEN`) → left alone for the next run.
2. **Scores every merged skill.** For each `merged` candidate, it counts the sessions since its
   `mergedAt` that actually invoked it (`skillsUsedInSession`) and labels the result:
   - `insufficient_data` — fewer than `canary.minSamples` post-merge invocations. Never rendered as a
     clean pass; a sample too small to say anything is a real, distinct answer.
   - `ok` — enough samples, failure rate below `canary.failureRateThreshold`.
   - `regressed` — enough samples, failure rate at or above the threshold.

A **new** regression (one this candidate wasn't already flagged for) opens a heal candidate
(`clusterId: canary::<skillName>`) so it surfaces in the review queue like any other candidate — it
does **not** revert or touch the live skill itself. Whether to actually roll back is a human decision,
same as whether to promote in the first place: the tiered-graduation rule that nothing self-activates
applies to the rollback direction too, not just the forward one.

## Library upkeep

Five features keep the library from rotting. Each one proposes or drafts; none changes the live
library without a person approving. Some ideas were inspired by Hermes Agent by Nous Research (MIT);
the code and prompt wording here are independent. No measured results exist for any of this yet.

### Correction signals

*Why.* Pushback right after a skill fired is cheap evidence that the skill misled the agent.
*How.* `lib/corrections.mjs` matches the opening of a user turn within `windowTurns` of a library
skill's fire against five word classes (stop, negate, don't, undo, redirect). Pasted turns and
follow-ups are skipped, and a bare "no" after the agent asked a question is an answer, not a
correction. It stores turn indexes, never the text; evidence is re-read from the session at
authoring time. A skill that meets `minSessions` and `minRate` gets a `correction::<skill>` heal
draft. Sessions with no stored turns are counted apart and left out of the rate.
*Limits.* The lexicon is not tuned against labelled data, and 25% / 2 sessions are first guesses.
Correlation is not cause: the user may have redirected for a reason unrelated to the skill.
Drafts are reviewed like any other.

### Dead ends

*Why.* A skill written from failed work teaches the failure. *How.* `lib/capture-rules.mjs` holds one
list, `DO_NOT_CAPTURE`, rendered into every authoring and revise prompt, so what the model is told
cannot drift from what a reviewer checks. Failed attempts may still appear as pitfalls. The enforced
counterpart is the `final-run` pre-author gate: it looks at each session's last conclusive test or
build and blocks when the failed share reaches `maxFailedShare`. *Limits.* The prompt rule is advice,
not enforcement. The gate sees only sessions that ran a recognised test runner; with none it warns
"unmeasured". Heal, brief and consolidate drafts are exempt from pre-author gates.

### Stale skills and archiving

*Why.* Unused skills still cost routing attention. *How.* `lib/skill-lifecycle.mjs` is pure: pinned and
referenced skills are exempt; a skill whose last real fire is more than `staleDays` old is stale; one
that never fired is stale only once its added/last-revised date is that old. The
`library-lifecycle` job opens one archive proposal per newly stale skill (`lib/library-proposals.mjs`)
and withdraws it if the skill fires again. Accepting a proposal pushes a branch that `git mv`s the
skill to `lifecycle.archiveDir` and writes `ARCHIVED.json`; the skill stays live until that PR
merges, and reverting restores it. Dismissing snoozes for `snoozeDays`. *Limits.* Usage is seen in
recorded sessions only, so a skill used on a machine without the capture hooks can look stale (the
caveat travels with every stale result). The job ships disabled.

### Revise instead of duplicate, and merging

*Why.* Two near-identical skills split routing and drift apart. *How.* When the novelty check finds a
live skill at or above `reviseInPlace.minOverlap`, the gate redirects instead of blocking and the
draft becomes an `extend` revision of that skill (a pending draft never redirects, and an open heal
on the same skill defers the extend). Only one revision per skill is in flight at a time. The
lifecycle job also groups overlapping live skills into `consolidate` proposals; accepting one creates
a candidate that is authored, gated and approved normally. The `absorbed-into` gate verifies, not
trusts, that the umbrella matches every absorbed skill's `must_mention` patterns and carries at least
`minContainment` of its body; delivery adds the archive moves. *Limits.* Overlap is a text
measure and can group skills that differ in intent. Review each merge.

### Revision windows

*Why.* A skill's score should describe the version that earned it. *How.* `lib/skill-revisions.mjs`
derives, from merged candidates, numbered revisions each with a window from its merge to the next
one. The canary scores only sessions inside the window. Zero uses in an open window is
`untouched`; a closed window is `superseded`, keeps its numbers, and never raises a heal. "Used
again after revision" counts sessions in the window that invoked the skill. *Limits.* Only
pipeline merges are revisions; hand edits are invisible. Nothing is stored, so every number is
recomputed from candidates and sessions.

## Tokens and the usage meter

The Settings tab edits `GH_TOKEN` directly, writing it to
`.env` (mode 0600, gitignored via `*.env`). Three properties matter:

- **A save takes effect immediately.** Tokens reach config via `applyEnvOverrides`, which reads
  `process.env` — so `secrets.mjs` updates the live process AND persists to `.env`, rather than
  leaving the running service on the old value until a restart.
- **A value never round-trips.** `GET /api/settings` returns presence, a last-4 fingerprint, length
  — never the token. The audit log records key names only.
- **Values are single-line-validated.** A newline in a value would inject arbitrary extra
  environment variables into every process that sources `.env`, so it is rejected.

### The usage meter

The meter summarizes `state/llm-usage.jsonl`, which both providers append to on every call. Claude
Code reports a measured dollar cost per call; Kiro reports credits, which are never converted to
dollars. A call that reports no cost is priced from `authoring.rates` and labelled `estimated`. The
denominator is `authoring.monthlyTokenBudget` (and one monthly budget per harness), set on the
Settings tab. It is what this hub spent, not account-wide spend.

## First run — nothing to set up by hand

A fresh clone has no `state/config.json`, no `state/schedules.json`, no `state/sessions/` and no
capture flag; `state/` is git-ignored and created at runtime, so a fresh clone has no `state/` directory at all. That is a supported state, not a
half-installed one:

- **Readers degrade.** A missing config file means "no overrides" (defaults from
  `config.default.json`), a missing `schedules.json` means the Schedules page seeds the full job
  list from config, and a missing directory reads as empty rather than throwing.
- **Writers create.** Every write goes through `store.mjs`, which `mkdir -p`s the parent first. The
  first toggle on the Settings page is what creates `state/config.json` — you never edit it by hand.
- **The default backend needs no AWS SDK.** `session-store/index.mjs` imports the DynamoDB backend
  lazily, so a pruned or offline install still captures sessions on the `local` backend.

`config.json` is deliberately NOT pre-written with the defaults. It is an *override* file:
materializing today's defaults into it would pin them, and a later change to `config.default.json`
would be silently shadowed by every developer's stale copy. Absent means "follow the defaults",
which is what makes shipped default changes actually reach people.

`tests/first-run.test.mjs` guards these invariants. To prove the whole thing end to end — server
boot, Settings page, first toggle — with no `state/`, no `.env` and no `node_modules` at all:

```bash
SB=$(mktemp -d)
METASKILLS_STATE_DIR="$SB/state" METASKILLS_ENV_FILE="$SB/.env" METASKILLS_PORT=8097 node cli.mjs serve
# then: curl 127.0.0.1:8097/api/settings, and PATCH one setting to confirm it persists
```

## Repo-aware drafting: explore-then-draft

Drafting is two phases. Phase 1 (`lib/explore.mjs`) runs the agent loop with read-only tools over
the registered repos and returns bounded, cited findings. Phase 2 is the existing structured draft
call, unchanged except that the findings are appended to the last user message, like rejection
feedback. Gates, retries and JSON repair are untouched, and findings are computed once and carried
into every retry. No findings means today's prompt.

- **uid tool host.** In the container the file tools do not run in the server process. They run in
  `bench/agent/ro-tool-host.mjs` as uid 2000, which cannot read `.env`, the server's `/proc`
  environment or app state. Confinement is the kernel's, not only path checks. GitLog runs with a
  hardened argv through the same host.
- **Fail closed.** If the tool host cannot start, exploration is skipped (reason `sandbox`) and the
  draft is made blind. File tools never fall back to running in-process in uid mode. Any failure
  (`onFailure: "blind"`) yields a draft marked "no repo context"; exploration never throws into
  drafting. Tool results are redacted before they reach the model or the egress check.
- **Citation check.** Findings must cite `path:line`. Each citation is checked against the real
  file, and findings that are uncited or do not verify are dropped. If none survive, the
  exploration counts as failed.
- **Budgets.** Turn, token, wall-clock and `maxUsd` caps apply per exploration, under the monthly
  cap; a spend-headroom check skips exploration when the month is nearly spent.

Rejected alternatives:

- **One loop with a terminal submit tool.** The model would explore and then submit the draft
  through a `submit_draft` tool. This drops the per-provider structured outputs, the truncation
  diagnosis and the retry loop, and a failed exploration would take the draft with it.
- **In-process tools in the container.** Read, Glob and Grep as server-uid handlers rely on path
  checks alone, so a prompt-injected repo file could aim them at `.env` or other server state. A
  separate uid keeps the key unreadable even if those checks have a bug.

## Verifying it's working

```bash
npm run ms:capture:install
# ...do some normal work in Claude Code...
ls state/sessions/    # a live .ndjson spool per open session
npm run ms:ingest                           # finalize anything idle (the idle-sweep backstop)
npm run ms:status                           # finalized session count, storage backend, capture state
npm run ms:redact:check                     # what got dropped, and why (reasons only, never content)
npm run ms:serve                            # http://127.0.0.1:8095/ — Dashboard / Skills / Evals / Review / Atlas / Schedules / Settings
```
