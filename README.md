# Meta-Skills Command Center

Teams adopt coding agents fast, and agent skills pile up just as fast. Nothing tells you when a
skill helps, when it stops helping, or when it breaks unrelated work. Meta-Skills is a local hub
that watches how agents actually work, drafts skills for the procedures that keep recurring,
and measures each skill against runs without it. A person approves every skill before it ships.

![Dashboard](docs/images/dashboard.png) <!-- TODO screenshot -->

## The loop

**capture → cluster → author → gate → review → approve → measure.**

- **Capture.** Claude Code hooks record each session's tool calls (redacted for secrets and PII).
  Kiro sessions can be imported. These are input sources only; meta-skills does not run either CLI.
- **Cluster.** Sessions are cut into procedure windows, and windows that recur across sessions are
  grouped.
- **Author.** A model drafts a skill for a cluster, through the Anthropic API by default (or Gemini or OpenRouter).
- **Gate.** Schema, references, forbidden strings, tests, contract and structure checks run on the
  draft.
- **Review.** You read the draft, its gate results and its diff, then approve or reject it.
- **Approve.** The skill is committed to the skill library on its own branch, optionally pushed
  with a PR opened.
- **Measure.** Tier-3 runs compare agents with and without a skill (lift), against unrelated tasks
  (regression), and across the whole library (routing).

It ships with no data: no sessions, no candidates, no results. The starter skill library holds only
four skills about running the hub itself.

## Screenshots

| | |
|---|---|
| ![Review clusters](docs/images/review-clusters.png) <!-- TODO screenshot --> | ![Review a candidate](docs/images/review-candidate.png) <!-- TODO screenshot --> |
| Recurring procedures, grouped across sessions | A draft with its gate results and diff |
| ![Skill detail](docs/images/skill-detail.png) <!-- TODO screenshot --> | ![Evals](docs/images/evals.png) <!-- TODO screenshot --> |
| One skill, its history and its results | Lift, regression and routing results |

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

<!-- TODO demo results -->

## Safety by design

- **Redaction fails closed.** Secrets, passwords, keys, tokens and PII are redacted or dropped at
  capture, and the whole serialized record is re-checked. A leftover match drops the step or
  session. This is a safeguard, not a guarantee: review what you capture
  (`npm run ms:redact:check`). See [secret detection](docs/secret-detection.md).
- **Egress guard.** A second, independent check runs on every prompt before it reaches a model.
- **Tool-less authoring.** The authoring model gets no tools. It sees the prompt and returns a
  draft.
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

Native, with Node 22.13 or newer and git:

```bash
npm run setup
cp .env.example .env           # set ANTHROPIC_API_KEY
npm start                      # http://127.0.0.1:8095/
```

Start recording Claude Code sessions (run this on the host, not in the container):

```bash
npm run ms:capture:install
# or, for one project only:
npm run ms:capture:install -- --settings <repo>/.claude/settings.local.json
```

`ms:capture:install` without `--settings` writes hooks into `~/.claude/settings.json`, so they apply
to every Claude Code project on the machine. `npm run ms:capture:uninstall` removes them.

More detail: [docs/setup.md](docs/setup.md).

## Model access

Three providers: the Anthropic API, the Gemini API and OpenRouter. Anthropic is the default for
every job.

- Set `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` (from Google AI Studio) and/or `OPENROUTER_API_KEY`
  either on Settings -> Credentials or in `.env`. Settings is write-only: the key is saved to `.env`
  and only "set, ends in ..." with the last four characters is shown back. Keys are never logged,
  written to state or sent to the UI.
- Each key is billed by its provider, not by a chat subscription. The Anthropic key is billed to a
  Claude Console organization; some Claude plans include claimable API credits, so check your account.
- A Claude Code login token is not an API key and will not work here.
- Use a dedicated key with a low spend limit for skill tests (see the sandbox note in
  [docs/configuration.md](docs/configuration.md#tier-3-sandbox)).
- Meta-skills does not run Claude Code or Kiro. It only reads their session files and writes their
  file formats.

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
| `hooks/` | Capture hooks and their installer |
| `bench/` | Calibration and Tier-3 runners (lift, regression, routing) |
| `tooling/` | Skill library tooling: installs, export, validation |
| `schemas/` | Session source specs (Claude Code, Kiro; Cursor is pending) |
| `integrations/` | GitHub, Jira and Confluence clients (Python), optional |
| `templates/library/` | The empty skill library `npm run setup` creates |
| `tests/` | `node --test` suites on a throwaway library and state dir |

The app, its state (`./state/`, gitignored) and the skill library (a separate git repo with an
`.ai-shared/` folder) are three different places. See [docs/setup.md](docs/setup.md). Why each
piece is shaped as it is: [docs/design-notes.md](docs/design-notes.md).

## Tests

```bash
npm test
```

The preload `tests/setup-isolated-state.mjs` points state at a temp dir and builds a fixture
library, so a test run never touches your real library or state.

## Status and limits

- Capture is built for Claude Code hooks. Kiro sessions can be imported. Cursor is documented in
  `schemas/` but not implemented. Exports cover the harnesses listed by
  `node tooling/export-skill.mjs --list-harnesses`.
- Redaction is best effort. Source code, commands and diffs are not redacted and go to the model
  when authoring is on.
- The judge can share a model family with the agent it grades.
- Repo-read drafting (the model reading files in your repos while authoring) is not available.
- The Podman path is untested.
- With the default `basic` sandbox, a Tier-3 agent command can still read `.env` in the mounted
  checkout.
- Single user, local machine. The server binds to loopback by default.
- No measured results are published yet.

## License

GPL-3.0-only. See the `LICENSE` file.

The Gemini and OpenRouter logos in `web/app/public/img` come from [Simple Icons](https://simpleicons.org) (CC0 1.0).
