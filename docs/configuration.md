# Configuration

Defaults live in `config.default.json`. Changes you make in **Settings** are saved as overrides in
`state/config.json`, which is created on the first change. Secrets go in `.env` (gitignored; the
template is `.env.example`).

## Where to change things

| What | Where |
|---|---|
| Skill library location | Settings -> Skill library, or `METASKILLS_LIBRARY_ROOT` |
| Root folder repos are looked for in | Settings -> Root folder (default `~`) |
| Repos and their locations | Settings -> Repositories |
| Authoring harness, model, effort | Settings -> Harness |
| Anthropic API key | `ANTHROPIC_API_KEY` in `.env` |
| GitHub token for push/PR | Settings -> GitHub (`GH_TOKEN` in `.env`) |
| Ticket key prefix for commits/PRs | `delivery.ticketPrefix` (empty by default) |
| Skill quality scoring and validation | `npm run skills:judge -- --report`, `npm run skills:validate` |
| Repos the unattended path may draft for | `clustering.motif.autoDraft.repoAllowlist` (empty by default) |
| Ticket-key projects for clustering | `METASKILLS_TICKET_PROJECTS=PROJ,OPS` in `.env` |
| Mods marketplace repo | `METASKILLS_MARKETPLACE_REPO` in `.env` |
| Port, bind host, auth token | `METASKILLS_PORT`, `METASKILLS_BIND_HOST`, `METASKILLS_AUTH_TOKEN` |
| Session storage | sqlite by default; `local` JSON or DynamoDB (`METASKILLS_STORAGE_BACKEND`) |

## Inert by default

The cluster, author, gate and evaluation jobs are off, auto-draft is off and the repo allowlist is
empty. Turn jobs on in **Schedules** once you have sessions.

## Models

`authoring.provider` picks the harness: the Anthropic API, the local Claude Code CLI, or Kiro CLI. <!-- VERIFY: provider default is "api" after unit A2 -->
Model and effort are set per harness under `authoring.byHarness`, with optional per-job overrides
in `models.<job>`. Jobs are author, autofix, chat, tests, atlas, summaries and judge. <!-- VERIFY: models.<job> key names after unit A2 -->

| Job | Default |
|---|---|
| author, autofix, chat | `claude-opus-5-5` |
| summaries, atlas | `claude-haiku-5-5` |
| tests (test and probe drafts) | `claude-sonnet-5-5` |
| judge | `claude-sonnet-5-5` |

`authoring.rates` holds USD-per-1M-token rates, used to price calls that report no cost. A model
with no row reports unknown cost, never 0.

Repo-read authoring (the model reads files in your repos) is available through the Claude Code CLI
provider only. Under the API provider it is not supported.

## Budget

`budgets.totalMonthlyUsd` is one combined monthly cap in dollars, `40` by default. <!-- VERIFY: default and enforcement land with A2/A4 -->
It counts API spend and Tier-3 runs from `state/llm-usage.jsonl`, and covers only what this hub
spent, not account-wide spend. Kiro bills credits, which are never converted to dollars
(`budgets.kiro-cli.monthlyCredits`). `0` means no budget.

Tier-3 also has its own run cap: `evaluation.schedule.monthlyInvocations` (agent runs per month,
0 = off).

## Evaluation judge

`evaluation.judge` sets the provider and model that grade open-ended output. A judge from the same
model family as the agent is allowed. Each result records `familyCheck` (`same`, `different` or
`agent-family-unknown`).

## Capture and redaction

| Key | Meaning |
|---|---|
| `capture.autoInstall` | Install hooks when the hub starts. An explicit uninstall is remembered. |
| `capture.retention` | Caps on finalized sessions and dropped-log entries |
| `redaction.failClosed` | Drop a step or session if any credential rule still matches |
| `redaction.sensitivePathsFile` | Paths the redactor never captures |
| `egress.diffMode` | How much of a diff reaches a model |

Redaction is a safeguard, not a guarantee. Source code, commands and diffs are not redacted. See
[secret-detection.md](secret-detection.md).

## Tokens

Settings writes `GH_TOKEN` to `.env` (mode 0600). A save takes effect immediately. Values never
round-trip: `GET /api/settings` returns presence and a last-4 fingerprint, not the token. Values
must be single-line.

## Pipeline thresholds

Clustering, pre-author gates, canary and gate settings are in `config.default.json`, each with a
`_note` explaining it. Why they are shaped as they are: [design-notes.md](design-notes.md).
