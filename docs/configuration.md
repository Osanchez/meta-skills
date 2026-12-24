# Configuration

Defaults live in `config.default.json`. Changes you make in **Settings** are saved as overrides in
`state/config.json`, which is created on the first change. Secrets go in `.env` (gitignored; the
template is `.env.example`), or on macOS with OrbStack in `state/secrets.env`; see [Keys](#keys).

## Where to change things

| What | Where |
|---|---|
| Skill library location | Settings -> Skill library, or `node cli.mjs library:set <folder>`; `METASKILLS_LIBRARY_ROOT` beats both. See [Skill library](#skill-library) |
| Root folder repos are looked for in | Settings -> Root folder (default `~`) |
| Repos and their locations | Settings -> Repositories |
| Provider, model and effort per job | Settings -> Models (`models.<job>`) |
| Claude Code or Codex instead of an API key | Settings -> Models (`localRunner`); see [The program on this Mac](#the-program-on-this-mac-localrunner) |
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

## Skill library

The library is a git repo in one of two layouts. The hub detects which.

| | `.ai-shared` library | Domain library |
|---|---|---|
| Skills | `.ai-shared/skills/<name>/SKILL.md` | `<domain>/skills/<name>/SKILL.md` |
| Contracts and tests | Beside the skill, committed | Support folder, never committed |
| Repo list, guides, probes, scores, `personal/` | `.ai-shared/` in the repo | Support folder |
| The four starter skills | Copied into the repo | Not copied: listed as "Hub skills", read-only |

A domain is a folder such as `general` or `game-development`: lowercase letters, digits and hyphens. If a repo
has a `.ai-shared/` folder, it is an `.ai-shared` library, whatever else it holds.

**Choosing it.** Use Settings -> Skill library, or run this in the checkout:

```bash
node cli.mjs library:set /full/path/to/repo      # --init creates an empty .ai-shared library there
```

Both save the full path in `state/library.json`, and the hub uses it after a restart. Pick the root of the
repo, not a folder inside it. `METASKILLS_LIBRARY_ROOT` beats the saved choice, so leave it unset if you want
to change the library in Settings. If the saved folder is missing, the hub falls back to `./library`.

**Finding things.** These work in both layouts:

```bash
node cli.mjs library:path                  # the library repo
node cli.mjs library:path --support        # the folder whose .ai-shared/ holds guides, probes and the repo list
node cli.mjs skill:path <name>             # a skill's folder
node cli.mjs skill:path <name> --evals     # the folder of its eval-contract.md and tests/
```

**Support folder.** For a domain library the hub keeps everything except the skills in
`state/libraries/<repo folder>-<id>/`, so it cannot be committed to a repo that may be public. **This is the
only copy of your contracts and tests: include `state/` in your backups.** When an approved draft replaces a
contract or tests, the old ones move to `.ai-shared/skills/.history/<name>/`. The id comes from the repo's
path. If you move or rename the repo, the hub starts a new, empty support folder: stop the hub and copy
`.ai-shared/` over from the old one. The `library.json` in each names the repo it belongs to.

**Approving into a domain library.** You choose the domain of a new skill in Review. The commit holds only the
skill's folder and, if the README has a table of skills, its row there. It starts from the default branch of
`origin` as last fetched, so unpushed commits are not in it. The hub never pulls: a merged skill
appears after you pull. A skill name can be in only one domain; while it is in two, the hub shows both folders and
refuses to approve, install or export it.

## What a skill says it needs

Four optional lines under `metadata:` in `SKILL.md` name what a skill needs:

```yaml
metadata:
  requires-env: "ELEVENLABS_API_KEY; MESHY_API_KEY (optional)"
  requires-services: "ElevenLabs (paid); Meshy (paid, optional)"
  requires-mcp: "unity-mcp"
  requires-tools: "ffmpeg; blender (optional)"
```

| Key | Lists |
|---|---|
| `requires-env` | Environment variables, such as API keys. Names only, never values |
| `requires-services` | Outside services. Add `(paid)` when one costs money |
| `requires-mcp` | MCP servers |
| `requires-tools` | Commands that are not on every machine |

Separate items with `;`, at most 12 per key. An item is required unless marked `(optional)`. Write each key
once, indented two spaces, as one double-quoted line; any other form is an error. Leave out a key with
nothing to list. With none of them the hub shows "None declared", which does not mean the skill needs nothing.

The hub shows these on the skill's page, before an install and in an export. It does not check that you have
them. A key name or MCP server that the skill mentions but does not declare is a warning.

**Credit.** A skill that comes from or adapts someone else's work names it in one more line:

```yaml
metadata:
  credits: "<author>, <project> (<licence>), <https url>"
```

Separate several with `;`, and write `no licence stated` when there is none. Also add an "Adapted from" line to
the skill and keep the original `LICENSE` file in its folder. Never guess an author.

## Models

Each job has a provider, model and effort under `models.<job>`. Providers: Anthropic (`anthropic`),
Gemini (`gemini`) and OpenRouter (`openrouter`). On a Mac, Claude Code or Codex can run most jobs
instead; see [below](#the-program-on-this-mac-localrunner). Jobs: author, autofix,
chat, tests, probes, atlas, summaries, judge and agent.

The older `authoring.provider`, `authoring.byHarness`, `authoring.models`, `evaluation.agentModel` and
`evaluation.judge` keys are still read as fallbacks, and the old provider id `api` is read as
`anthropic`. Settings writes only `models.<job>`. The retired values `claude-code` and `kiro-cli` are
ignored. To run jobs in Claude Code, use `localRunner`, not a provider id.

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

Keys are set on Settings -> Credentials or in the secrets file: write-only, only the last four characters are
shown, never logged. Settings warns, and does not refuse, when a key has an unusual prefix (Gemini
keys usually start with `AIza`, OpenRouter keys with `sk-or-`). Meta-skills never calls the provider
to validate a key. Each provider bills its own key. The Anthropic key is billed to a Claude Console
organization, not a chat subscription, and a Claude Code login token is not an API key.

The secrets file is `.env` in the checkout, or the file named by `METASKILLS_ENV_FILE`. On macOS with OrbStack
that is `state/secrets.env`. The hub reads the provider keys and `GH_TOKEN` from it at every start:

- **In a container the file wins** over the container's own environment. A blank line such as
  `ANTHROPIC_API_KEY=` clears that key, even one passed with `docker run -e`. A `.env` copied from the template
  has blank lines, so fill in the line, or delete it to use the key you passed. Clearing a key in Settings
  writes a blank line.
- **Outside a container** the file only fills in keys that are not already set.

### Rates

`providers.<id>.rates` holds USD-per-1M-token rates, used to price calls that report no cost. The
older `authoring.rates` is read as a fallback. OpenRouter reports the cost it charged. A model with
no rate and no reported cost has an unknown cost, never 0.

Repo exploration before drafting is described in [Repo-aware drafting](#repo-aware-drafting-authoringexplore).

## The program on this Mac (`localRunner`)

**Settings -> Models -> Use the program on this Mac instead of an API key** runs model jobs in the Claude Code
or Codex program installed on your Mac, signed in to your own plan. It is off by default and needs the helper;
see [setup](setup.md#claude-code-or-codex-instead-of-an-api-key).

| Key | Default | Meaning |
|---|---|---|
| `localRunner.enabled` | `false` | The checkbox. `METASKILLS_LOCAL_RUNNER=0` or `1` overrides it |
| `localRunner.harness` | `"claude"` | `"claude"` (Claude Code) or `"codex"` (Codex) |
| `localRunner.models.<harness>.<job>` | `{}` | `model` and `effort` for a job while the box is checked |

- **One switch for the whole hub.** Neither side stands in for the other. If the program is not ready, the job
  fails and says why; it never falls back to a paid API call.
- **Your API setup stays as it is.** The box never changes `models.<job>`, so unchecking it brings that back.
- **Models.** With no choice of its own, Claude Code uses the job's model when that job is set to Anthropic, else
  the Anthropic default. Codex uses `gpt-6.2-sol`, and `gpt-5.6-luna` for summaries and atlas. Both use the
  job's effort.
- **What still needs an API key.** Skill tests (the `agent` job) are refused while the box is checked. Repo
  exploration is skipped and the draft is made without it, even when `onFailure` is `"fail"`.
- **Results are kept apart.** They are labelled `claude-cli` or `codex-cli` and never pooled with API results. A
  judge calibrated through the API is not calibrated for the program.

**What it costs.** These calls use your plan and count toward its limits. They are not billed in dollars, so they
are not in the monthly spend or its cap. The usage card counts them separately and, for Claude Code, shows what
they would have cost at API prices. The helper stops at 200 runs a day; change `limits` in its `config.json`.

**Is this allowed?** This is for your own use on your own Mac. Anthropic documents
[running `claude -p` from scripts](https://code.claude.com/docs/en/headless) and says it
[draws from your plan's limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan).
Its [terms for Claude Code](https://code.claude.com/docs/en/legal-and-compliance) do not allow running other people's
requests through your plan, so do not offer this hub to others. For Codex the answer is unclear: OpenAI
[recommends an API key](https://learn.chatgpt.com/docs/auth.md) for programmatic use. That is why Codex is not the
default. Monthly API credits that come with a Claude plan are used through an API key, so they apply only when
the box is unchecked.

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

An exploration is skipped, and the draft made without repo context, when it is disabled, the program on
this Mac runs the jobs, no repo matches, the model cannot use tools, the locked-down tool host cannot start, or monthly spend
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

Skill tests need an API key, and do not run in OrbStack at all (see the sandbox below).

**Approving without an agent test.** Approval normally needs a Tier-3 run. When that is the only check that
fails, and no agent run has failed, Review has a separate button to approve without one. It asks for a reason (up to 500
characters), which goes in the audit log. The skill shows "Not agent-tested" until a Tier-3 result exists. The free
checks can never be skipped.

### Tier-3 sandbox

`evaluation.sandbox` is `uid` or `basic`. The default is `uid` inside the container
(`METASKILLS_IN_CONTAINER=1`) and `basic` everywhere else; an explicit value in `state/config.json`
wins. Every trial records the mode that ran.

| | `basic` | `uid` (container default) |
|---|---|---|
| Agent command environment | Allowlist: `PATH`, `LANG`, `TERM`, a per-trial `HOME`, git push-block and test stand-in variables. Every `*_API_KEY`, `*_TOKEN`, `*_SECRET` and `METASKILLS_*` variable is removed. | Same |
| Per command | Own process group, killed on timeout (120 s default, 600 s maximum); output capped | Same |
| Files in the mounted checkout, including `.env` | Readable by agent commands | Agent commands run as uid 2000 with no capabilities (`setpriv`), so, on a mount that respects file owners, `.env` (mode 0600), the app directory and the server's `/proc/<pid>/environ` are unreadable |
| Network | Not restricted | Not restricted |

In `uid` mode the agent shares the server's group and runs with umask 002. The per-trial worktree,
`HOME` and skills folders are made group-shared (mode 2770, files group read/write) so the agent can
work in them and the server can read the results. `uid` fails closed: if the switch cannot be made
(`setpriv` missing, no setuid/setgid capability), the trial refuses to run, is marked as an environment
failure and names the cause. It never falls back to `basic`. `basic` runs only when configured, or
outside the container.

`uid` protects files only where the mount respects file owners. A Mac folder mounted into an OrbStack
container does not: every container user sees itself as the owner, so the agent could read `.env`
whatever its mode. Before the first agent command, the hub therefore writes a random mode-0600 file in
the state folder, tries to read it as uid 2000 and deletes it. If the file can be read, or the check
cannot be made, skill tests and repo exploration refuse to run: "this folder mount ignores file owners,
so the agent could read your keys; refusing to run". The hub then checks, without reading any content,
that uid 2000 cannot open the env file (`METASKILLS_ENV_FILE`, or `.env` in the checkout) or the
checkout's own `.env`, and refuses in the same way. A state folder on a Docker volume is therefore not
enough while a `.env` sits on a Mac folder mount. Other files on such a mount are not checked, and the
agent can read them.

The agent can still reach the network, and anything it can read through its own
shared folders is not secret. Use a dedicated key with a low spend limit for skill tests.

## Budget

`budgets.totalMonthlyUsd` is one combined monthly cap in dollars across all providers, `40` by
default. `0` means no cap. It sums priced model calls from `state/llm-usage.jsonl`, the old measured
Claude Code rows and Tier-3 trials, and covers only what this hub spent, not account-wide spend. Calls through
[the program on this Mac](#the-program-on-this-mac-localrunner) use your plan and are not in it.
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

What is recorded, and from which agents: [setup](setup.md#recording-sessions). Choose the folders in
Settings -> Repositories. These keys are set in the config file:

| Key | Default | Meaning |
|---|---|---|
| `capture.autoInstall` | `false` | Install the optional Claude Code hooks when the hub starts. An explicit uninstall is remembered. |
| `capture.matcher` | commands, edits, skills, MCP | Pattern for the tool calls that are kept |
| `capture.idleSweepMinutes` | `30` | How long a session must be quiet before it is recorded |
| `capture.scan.firstRunDays` | `30` | A session file unchanged for longer than this is not recorded for the first time |
| `capture.scan.maxStepsPerSession` | `2000` | Steps kept per session; the oldest are left out |
| `capture.scan.maxTurnsPerSession` | `500` | Prompts kept per session; the oldest are left out |
| `capture.scan.maxInputChars`, `maxOutputChars` | `4000`, `2000` | Longer tool input and output loses its middle |
| `capture.scan.maxStoredMb` | `100` | Total size of scanned sessions. Over it, the oldest are removed from the hub |
| `capture.retention.maxFinalizedSessions` | `2000` | The same, by number of sessions. Subagent sessions do not count |

The `scan` and `retention` limits cover Claude Code and Codex sessions the hub read itself, not Kiro sessions or
those from the hooks. The agents' own files are never changed.

| Key | Meaning |
|---|---|
| `redaction.failClosed` | Drop a step or session if any credential rule still matches |
| `redaction.sensitivePathsFile` | Paths the redactor never captures |
| `egress.diffMode` | How much of a diff reaches a model |

Redaction is a safeguard, not a guarantee. Source code, commands and diffs are not redacted. See
[secret-detection.md](secret-detection.md).

## Tokens

Settings writes `GH_TOKEN` to the [secrets file](#keys) (mode 0600). A save takes effect immediately. Values never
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
