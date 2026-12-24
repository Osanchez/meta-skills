# Meta-Skills Command Center

Teams adopt coding agents fast, and agent skills pile up just as fast. Nothing tells you when a
skill helps, when it stops helping, or when it breaks unrelated work. Meta-Skills is a local hub
that watches how agents actually work, drafts skills for the procedures that keep recurring,
and measures each skill against runs without it. A person approves every skill before it ships.

![Dashboard](docs/images/dashboard.png)

*Dashboard: recorded sessions, work types, and what is awaiting review.*

## The loop

**capture → cluster → author → gate → review → approve → measure.**

- **Capture.** The hub reads the session files that Claude Code, Codex and Kiro keep, and records the
  sessions that started in your registered project folders (redacted for secrets and PII).
- **Cluster.** Sessions are cut into procedure windows, and windows that recur across sessions are
  grouped.
- **Author.** A model drafts a skill for a cluster, through the Anthropic API by default (or Gemini,
  OpenRouter, or the Claude Code or Codex program on your Mac).
- **Gate.** Schema, references, forbidden strings, tests, contract and structure checks run on the
  draft.
- **Review.** You read the draft, its gate results and its diff, then approve or reject it.
- **Approve.** The skill is committed to the skill library on its own branch, optionally pushed
  with a PR opened.
- **Measure.** Tier-3 runs compare agents with and without a skill (lift), against unrelated tasks
  (regression), and across the whole library (routing).

It ships with no data: no sessions, no candidates, no results. The starter skill library holds only
four skills about running the hub itself.

## Repo-aware drafting

Before drafting, a read-only agent explores the registered repos the cluster's sessions ran in (all
registered repos if none match), so the draft is checked against real code. Its tools are Read,
Glob, Grep and GitLog; it cannot write, run commands or reach the network. It runs as a separate
locked-down user that cannot read your API keys, and secret-looking strings in what it reads are
redacted. Its findings must cite file lines, and each citation is checked against the real file;
uncited or unverifiable findings are dropped. Auto-fix reuses the saved findings instead of
exploring again. A per-exploration cap ($1.00 by default) sits under the monthly cap. If an
exploration fails, drafting continues without repo context and the draft is marked "no repo
context". Listing a repo in Settings means excerpts of its code are sent to the configured provider.
In the demo, two explorations of the demo repo each took 5 turns and cost about $0.13 to $0.14.
The first kept 18 cited findings and dropped 12 it could not verify; the second, shown on the
Review page below, kept 21 and dropped none. See
[configuration](docs/configuration.md#repo-aware-drafting-authoringexplore) and
[design notes](docs/design-notes.md#repo-aware-drafting-explore-then-draft).

![Explore repos before drafting settings](docs/images/settings-explore.png)

*Settings: the "Explore repos before drafting" card, with the on/off switch, repo scope, spend limit, turn limit and git history option.*

## Screenshots

![Review queue](docs/images/review.png)

*Review page for a draft: the "Explored repos" panel (repo flowestra, 5 turns, $0.1383, 21 citations kept, 0 dropped), then the gate list.*

![Evaluation](docs/images/evals.png)

*Evaluation: every skill's evaluation stage; the drafted skill has been piloted with a real agent run.*

## How evaluation works

Three questions, each answered by a Tier-3 run that starts real agents on real tasks:

| Measure | Question | How |
|---|---|---|
| **Lift** | Does the skill help on the task it was written for? | Run the same task with and without the skill, N times each, and compare. |
| **Regression** | Does it hurt unrelated work? | Run control tasks owned by no skill with the skill installed, and compare against without. |
| **Routing** | With the whole library installed, does the agent pick the right skill? | Run prompts against the full library and check which skill was used. |

Skill tests run meta-skills' own agent loop (`bench/agent`) against the provider and model you
choose for the `agent` job. The agent gets seven tools (Bash, Read, Glob, Grep, Write, Edit, Skill)
and turn, token, time and output budgets. The tools and the prompt are the same for every provider.
Results are grouped by provider, model and loop version and are never pooled across them. Old
results made with Claude Code or Kiro show as "(legacy)".

Deterministic checks come first: file contents, command exit codes, test results. A model judge
grades only the open-ended output that a script cannot check. The judge may come from the same
model family as the agent it grades. Every result records that (`familyCheck` is `same`,
`different` or `agent-family-unknown`), so you can see it and discount it.

A run in which the agent itself failed (for example, the provider rejected a call) is never
counted as a measurement, and it blocks approval until the cause is fixed and the tests are rerun.
You can run a drafted skill's tests from the Review page before approving it. Where agent tests cannot run, you can
approve without one by giving a reason; the skill is then marked "Not agent-tested".

## Demo run

17 Claude Code sessions were recorded (16 demo tasks plus one early attempt that was interrupted) on a throwaway copy of a public repo (a small Python service and client); the 16 demo tasks were billed to an API key. Clustering found recurring procedures and drafted one skill (`edit-benchmark-fixture`) with Claude Opus 5.5 for about $0.18. Its first live test ran meta-skills' own agent on Claude Sonnet 5.5 in the per-user sandbox, once with and once without the skill (about $0.09). Both runs met 1 of 3 required checks, so the skill showed no lift in that single run and was not approved. This is the system working as intended: the approval gate wants evidence, and one run is below the consistency bar.

## Keeping the library healthy

Some upkeep runs on its own, and every change still waits for a person.

- **Fixes from your corrections.** When you push back on the agent right after a skill fired
  ("no", "stop", "don't", "I said ...", "undo that"), that is recorded as a turn reference, not as
  your text. A skill corrected in at least 2 sessions and at least 25% of the sessions where it
  fired gets a fix draft (a heal candidate) for you to review. On by default. The detector's word
  list is not yet tuned against labelled data, so it will miss some corrections and flag some
  that are not.
- **No learning from dead ends.** Drafting prompts carry a do-not-capture list (one machine's setup
  problems, "this tool does not work" claims, transient errors, one-off ticket ids). A final-run
  gate also blocks a draft when most of its source sessions ended on a failing test or build.
- **Stale skills.** A skill with no real fire for 30 days is proposed for archiving. Accepting
  the proposal opens a branch that moves the skill to `.ai-shared/archive/skills/`. Nothing is ever
  deleted, and reverting the PR restores it. The weekly `library-lifecycle` job ships disabled.
- **Revise instead of duplicate.** A draft that nearly copies a live skill becomes a revision of
  that skill. Groups of overlapping skills get a merge (consolidate) proposal, and a gate checks
  the umbrella skill still covers everything it absorbs.
- **Revision windows.** Each merged revision is scored only on sessions between its merge and the
  next revision, and the skills view shows whether a skill was used again after a revision.
  A revision with no uses yet is shown as untouched, not as passing.

Some upkeep ideas were inspired by Hermes Agent by Nous Research (MIT); the implementation here is independent.

## Safety by design

- **Redaction fails closed.** Secrets, passwords, keys, tokens and PII are redacted or dropped at
  capture, and the whole serialized record is re-checked. A leftover match drops the step or
  session. This is a safeguard, not a guarantee: review what you capture
  (`npm run ms:redact:check`). See [secret detection](docs/secret-detection.md).
- **Egress guard.** A second, independent check runs on every prompt before it reaches a model.
- **Tool-less drafting.** The model that writes the draft gets no tools. It sees the prompt, plus
  the cited findings of the read-only exploration below, and returns a draft.
- **Per-run HOME and a filtered environment.** Tier-3 agent runs get their own HOME, so they do not
  read your real configuration. Commands the agent runs get an allowlisted environment with every
  `*_API_KEY`, `*_TOKEN`, `*_SECRET` and `METASKILLS_*` variable removed. This does not stop a
  command from reading files in the checkout, including `.env`; see
  [the sandbox](docs/configuration.md#tier-3-sandbox).
- **Human approval.** Nothing is committed to the library, pushed or opened as a PR until a person
  approves it.
- **Off by default.** The cluster, author, gate and evaluation jobs ship disabled, auto-draft is
  off, and the repo allowlist is empty. Nothing calls a model until you turn it on.

## Quick start

Docker on Linux or WSL2 (a podman path exists but is untested):

```bash
npm run setup                  # deps, UI build, an empty skill library at ./library, .env
cp .env.example .env           # if setup did not create it; then set ANTHROPIC_API_KEY
cd docker && ./metaskills.sh up
# http://127.0.0.1:8095/
```

macOS with OrbStack: a few folders have to be set first; see [setup](docs/setup.md#orbstack-macos).

Native, with Node 22.13 or newer and git:

```bash
npm run setup
cp .env.example .env           # set ANTHROPIC_API_KEY
npm start                      # http://127.0.0.1:8095/
```

To record sessions, add your project folders in Settings -> Repositories. The hub records the Claude Code,
Codex and Kiro sessions that started in them, when it starts and every 4 hours. There is nothing to
install in the agents. The Docker setup on Linux needs one more step; see
[recording sessions](docs/setup.md#recording-sessions).

More detail: [docs/setup.md](docs/setup.md).

## Model access

Three providers: the Anthropic API, the Gemini API and OpenRouter. Anthropic is the default for
every job.

- Set `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` (from Google AI Studio) and/or `OPENROUTER_API_KEY`
  either on Settings -> Credentials or in `.env`. Settings is write-only: the key is saved to `.env`
  (`state/secrets.env` with OrbStack) and only "set, ends in ..." with the last four characters is shown back. Keys are never logged,
  written to state or sent to the UI.
- Each key is billed by its provider, not by a chat subscription. The Anthropic key is billed to a
  Claude Console organization; some Claude plans include claimable API credits, so check your account.
- A Claude Code login token is not an API key and will not work here.
- Use a dedicated key with a low spend limit for skill tests (see the sandbox note in
  [docs/configuration.md](docs/configuration.md#tier-3-sandbox)).
- **No API key?** On a Mac, the hub can run most jobs in your installed Claude Code or Codex program, on your own
  plan and for your own use only. It is off by default and needs a small helper; see
  [setup](docs/setup.md#claude-code-or-codex-instead-of-an-api-key). Skill tests and repo exploration still need an
  API key. Meta-skills never runs Kiro.

Each job has its own provider and model: author, autofix, chat, tests, probes, atlas, summaries,
judge and agent. Shipped defaults (Anthropic), all configurable per job in Settings or
`config.default.json`:

| Job | Model |
|---|---|
| Skill authoring, auto-fix, chat | `claude-opus-5-5` |
| Window and session summaries, atlas naming | `claude-haiku-5-5` |
| Tests, probes, Tier-3 agent, judge | `claude-sonnet-5-5` |

OpenRouter has no default models: any job that uses it needs a model chosen in Settings. A model
flagged `tools: false` cannot be the agent.

Spend is capped by one combined monthly budget across providers, `budgets.totalMonthlyUsd` (40 by
default), plus optional per-provider budgets. Calls and Tier-3 starts are refused once the cap is
reached. A run whose cost cannot be priced needs explicit confirmation; an unknown cost is never
counted as free. See [docs/configuration.md](docs/configuration.md).

## Architecture

| Path | What |
|---|---|
| `cli.mjs` | Every command (`serve`, `status`, `ingest`, `gate`, `eval`, ...) |
| `lib/` | The pipeline: redaction, clustering, authoring, gates, review state machine |
| `web/` | `node:http` server, API routes, and the Vite/React UI in `web/app/` |
| `hooks/` | Claude Code capture hooks and their installer, optional |
| `bench/` | Calibration and Tier-3 runners (lift, regression, routing) |
| `tooling/` | Skill library tooling: installs, export, validation |
| `schemas/` | Session source specs (Claude Code, Codex, Kiro; Cursor is pending) |
| `helper/` | The macOS helper that starts Claude Code or Codex for the hub, optional |
| `integrations/` | GitHub, Jira and Confluence clients (Python), optional |
| `templates/library/` | The empty skill library `npm run setup` creates |
| `tests/` | `node --test` suites on a throwaway library and state dir |

The app, its state (`./state/`, gitignored) and the skill library (a separate git repo) are three different
places. The library keeps skills in `.ai-shared/skills/`, or by domain in `<domain>/skills/`. See [docs/setup.md](docs/setup.md). Why each
piece is shaped as it is: [docs/design-notes.md](docs/design-notes.md).

## Tests

```bash
npm test
```

The preload `tests/setup-isolated-state.mjs` points state at a temp dir and builds a fixture
library, so a test run never touches your real library or state.

## Status and limits

- Claude Code, Codex and Kiro sessions are recorded. Cursor sessions are not yet. Only sessions that
  started in a registered folder are recorded, and a very long one keeps only its newest 2,000 steps.
  Exports cover the harnesses listed by
  `node tooling/export-skill.mjs --list-harnesses`.
- Redaction is best effort. Source code, commands and diffs are not redacted and go to the model
  when authoring is on.
- The judge can share a model family with the agent it grades.
- Repo-aware drafting sends excerpts of the repos you list to the configured provider, and costs up to the per-exploration cap on top of each draft. Brief candidates do not explore.
- The Podman path is untested.
- In OrbStack, skill tests and repo exploration refuse to run, with or without an API key: a folder mounted from a
  Mac does not keep the agent away from your keys.
- With the default `basic` sandbox, a Tier-3 agent command can still read `.env` in the mounted
  checkout.
- Single user, local machine. The server binds to loopback by default.
- No measured results are published yet.

## License

GPL-3.0-only. See the `LICENSE` file.

The Gemini and OpenRouter logos in `web/app/public/img` come from [Simple Icons](https://simpleicons.org) (CC0 1.0).
