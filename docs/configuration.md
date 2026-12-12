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
| Provider, model and effort per job | Settings -> Models (`models.<job>`) |
| Provider API keys | Settings -> Credentials, or `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` in `.env` |
| Tier-3 sandbox | `evaluation.sandbox` in `state/config.json` (Settings shows it read-only); default `uid` in the container, `basic` otherwise |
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

Each job has a provider, model and effort under `models.<job>`. Providers: Anthropic (`anthropic`),
Gemini (`gemini`) and OpenRouter (`openrouter`). No others are supported. Jobs: author, autofix,
chat, tests, probes, atlas, summaries, judge and agent.

The older `authoring.provider`, `authoring.byHarness`, `authoring.models`, `evaluation.agentModel` and
`evaluation.judge` keys are still read as fallbacks, and the old provider id `api` is read as
`anthropic`. Settings writes only `models.<job>`. The retired values `claude-code` and `kiro-cli` are
ignored: meta-skills no longer runs either CLI.

Shipped defaults (`config.default.json`), all on `anthropic`:

| Job | Default |
|---|---|
| author, autofix, chat | `claude-opus-5-5` |
| summaries, atlas | `claude-haiku-5-5` |
| tests, probes | `claude-sonnet-5-5` |
| judge | `claude-sonnet-5-5` |
| agent (Tier-3 runs) | `claude-sonnet-5-5` |

If you pick Gemini for a job without naming a model, the registry defaults are `gemini-4-carbon`
(author, autofix, chat), `gemini-4-neon` (tests, probes, judge), `gemini-3.5-flash-lite` (summaries,
atlas) and `gemini-4-hydrogen` (agent).

OpenRouter has no default models. A job that uses it needs a model id chosen in Settings. A model
flagged `tools: false` cannot be the agent and is not offered for that job.

### Keys

Keys are set on Settings -> Credentials or in `.env`: write-only, only the last four characters are
shown, never logged. Settings warns, and does not refuse, when a key has an unusual prefix (Gemini
keys usually start with `AIza`, OpenRouter keys with `sk-or-`). Meta-skills never calls the provider
to validate a key. Each provider bills its own key. The Anthropic key is billed to a Claude Console
organization, not a chat subscription, and a Claude Code login token is not an API key.

### Rates

`providers.<id>.rates` holds USD-per-1M-token rates, used to price calls that report no cost. The
older `authoring.rates` is read as a fallback. OpenRouter reports the cost it charged. A model with
no rate and no reported cost has an unknown cost, never 0.

Repo exploration before drafting is described in [Repo-aware drafting](#repo-aware-drafting-authoringexplore).

## Repo-aware drafting (`authoring.explore`)

Before a skill is drafted, a read-only agent explores your registered repos (Read, Glob, Grep and
GitLog) and returns cited findings that are appended to the draft prompt. Listing a repo in
Settings -> Repositories is consent to send excerpts of its code to the configured provider. Brief
candidates never explore. Auto-fix reuses saved findings.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Turn exploration on or off |
| `repos` | `"sessions"` | `"sessions"` = registered repos the cluster's sessions ran in (all registered repos if none match); `"all"`; or a list of repo keys |
| `model` | `null` | `null` = the agent job's model |
| `effort` | `null` | `null` = the author job's effort |
| `maxTurns` | `16` | Turn cap (clamped to 40) |
| `maxTokens` | `350000` | Cumulative billed context |
| `maxOutputTokens` | `8000` | Output cap per turn |
| `maxWallSeconds` | `360` | Wall-clock cap |
| `maxUsd` | `1.0` | Per-exploration spend cap, clamped to (0, `budgets.totalMonthlyUsd`] |
| `draftEstimateUsd` | `0.5` | Used only by the spend-headroom check |
| `findingsMaxChars` | `12000` | Size cap on the findings passed to the draft |
| `gitLog` | `true` | Allow the GitLog tool (runs only through the locked-down tool host) |
| `onFailure` | `"blind"` | `"blind"` drafts without repo context; `"fail"` stops the draft |
| `reuseForAutofix` | `true` | Auto-fix reuses the saved findings |
| `denyGlobs` | `[]` | Extra paths the tools may never read, added to the built-in deny list |

An exploration is skipped, and the draft made without repo context, when it is disabled, no repo
matches, the model cannot use tools, the locked-down tool host cannot start, or monthly spend
headroom is too low.

**Settings.** Settings has a card titled "Explore repos before drafting" with `enabled`, the repos scope
(`sessions` or `all`), the spend limit per exploration (`maxUsd`), `maxTurns` and `gitLog`. The other keys
are set in the config file. Edit the repo list in Settings -> Repositories.

## Skill tests (Tier-3)

Lift, regression and routing runs use meta-skills' own agent loop (`bench/agent`), not Claude Code or
Kiro. The agent has seven tools: Bash, Read, Glob, Grep, Write, Edit and Skill. The tools and the
prompt are identical for every provider; only the skills index differs between the with-skill and
no-skill conditions. Default budgets per trial: 40 turns, 1,500,000 cumulative tokens, 20 minutes of
wall-clock time and 32,000 output tokens per turn. Each result records the provider, model, loop
version and sandbox mode. Results are grouped by provider, model and loop version and are never
pooled. Results from the old Claude Code and Kiro runners show as "(legacy)" and are kept out of the
headline.

### Tier-3 sandbox

`evaluation.sandbox` is `uid` or `basic`. The default is `uid` inside the container
(`METASKILLS_IN_CONTAINER=1`) and `basic` everywhere else; an explicit value in `state/config.json`
wins. Every trial records the mode that ran.

| | `basic` | `uid` (container default) |
|---|---|---|
| Agent command environment | Allowlist: `PATH`, `LANG`, `TERM`, a per-trial `HOME`, git push-block and test stand-in variables. Every `*_API_KEY`, `*_TOKEN`, `*_SECRET` and `METASKILLS_*` variable is removed. | Same |
| Per command | Own process group, killed on timeout (120 s default, 600 s maximum); output capped | Same |
| Files in the mounted checkout, including `.env` | Readable by agent commands | Agent commands run as uid 2000 with no capabilities (`setpriv`), so `.env` (mode 0600), the app directory and the server's `/proc/<pid>/environ` are unreadable |
| Network | Not restricted | Not restricted |

In `uid` mode the agent shares the server's group and runs with umask 002. The per-trial worktree,
`HOME` and skills folders are made group-shared (mode 2770, files group read/write) so the agent can
work in them and the server can read the results. `uid` fails closed: if the switch cannot be made
(`setpriv` missing, no setuid/setgid capability), the trial refuses to run, is marked as an environment
failure and names the cause. It never falls back to `basic`. `basic` runs only when configured, or
outside the container. The agent can still reach the network, and anything it can read through its own
shared folders is not secret. Use a dedicated key with a low spend limit for skill tests.

## Budget

`budgets.totalMonthlyUsd` is one combined monthly cap in dollars across all providers, `40` by
default. `0` means no cap. It sums priced model calls from `state/llm-usage.jsonl`, the old measured
Claude Code rows and Tier-3 trials, and covers only what this hub spent, not account-wide spend.
Optional per-provider budgets are `budgets.<provider>.monthlyUsd`. Old Kiro usage rows were billed in
credits, which are never converted to dollars (`budgets.kiro-cli.monthlyCredits`, read for history).

Before a Tier-3 run starts, the planned cost is estimated from the agent model's rates. If the model
has no rates and the provider does not report cost, the run is refused unless you explicitly confirm
the unknown cost. A bare `--yes` is not enough. Nothing with an unknown cost counts as free.

Tier-3 also has its own run cap: `evaluation.schedule.monthlyInvocations` (agent runs per month,
0 = off).

## Evaluation judge

The `judge` job (`models.judge`; `evaluation.judge` is the older key) sets the provider and model that grade open-ended output. A judge from the same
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

## Library upkeep

Defaults in `config.default.json`, each with a `_note`. None of these are measured results; the
thresholds are first guesses.

| Key | Default | Meaning |
|---|---|---|
| `corrections.enabled` | `true` | Turn correction detection on or off |
| `corrections.windowTurns` | `1` | User turns after a skill fired that can count as a correction |
| `corrections.minSessions` | `2` | Corrected sessions a skill needs before a heal is raised |
| `corrections.minRate` | `0.25` | Corrected sessions as a share of sessions where the skill fired |
| `corrections.createCandidates` | `true` | `false` makes it report-only: counted and logged, no draft created |
| `clustering.heal.windowDays` | `30` | Sessions older than this are ignored by correction heals (shared with failure heals) |
| `clustering.reviseInPlace.enabled` | `true` | Revise a near-copied live skill (an `extend` candidate) instead of authoring a duplicate |
| `clustering.reviseInPlace.minOverlap` | `0.6` | Overlap with a live skill at or above which the draft redirects to a revision |
| `clustering.preAuthor.deadEnd.enabled` | `true` | Turn the `final-run` gate on or off |
| `clustering.preAuthor.deadEnd.maxFailedShare` | `0.5` | Blocks a cluster when this share of sessions with a verdict ended on a failing test or build. No verdicts is a warning, never a pass |
| `lifecycle.staleDays` | `30` | Days without a real fire before a skill is proposed for archiving |
| `lifecycle.snoozeDays` | `90` | How long a dismissed proposal stays quiet |
| `lifecycle.archiveDir` | `.ai-shared/archive/skills` | Where an approved archive moves a skill (restorable, never deleted) |
| `consolidate.minOverlap` | `0.45` | Pairwise overlap needed to group skills for a merge proposal |
| `consolidate.maxGroup` | `4` | Largest group proposed; bigger groups are skipped |
| `consolidate.minContainment` | `0.8` | One-way containment split between a nested skill and a true overlap; also the share of an absorbed skill the umbrella draft must carry |
| `scheduler.jobs.library-lifecycle.enabled` | `false` | The weekly job that opens archive and merge proposals |
| `scheduler.jobs.library-lifecycle.cron` | `0 9 * * 1` | Mondays at 09:00 |

`canary.minSamples` (3) and `canary.failureRateThreshold` (0.5) now apply per revision window.
Pinned skills are never proposed for archiving or absorbed.

## Pipeline thresholds

Clustering, pre-author gates, canary and gate settings are in `config.default.json`, each with a
`_note` explaining it. Why they are shaped as they are: [design-notes.md](design-notes.md).
