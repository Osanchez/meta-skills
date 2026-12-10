# Meta-Skills Command Center

A local hub that watches how coding agents actually work, finds procedures that keep coming up,
drafts skills for them, and measures whether those skills help. A person approves every skill
before it ships. Nothing is published on its own.

The loop: **capture → cluster → author → gate → review → approve → measure.**

- **Capture.** Claude Code hooks record each session's tool calls (redacted for secrets and PII).
  Kiro sessions can be imported.
- **Cluster.** Sessions are cut into procedure windows, and windows that recur across sessions are
  grouped.
- **Author.** A model drafts a skill for a cluster, through the local Claude Code CLI by default.
- **Gate.** Schema, references, forbidden strings, tests, contract and structure checks run on the
  draft.
- **Review.** You read the draft, its gate results and its diff, then approve or reject it.
- **Approve.** The skill is committed to the skill library on its own branch, optionally pushed
  with a PR opened.
- **Measure.** Tier-3 runs compare agents with and without a skill (lift), against unrelated tasks
  (regression), and across the whole library (routing).

It ships with no data: no sessions, no candidates, no results. The starter skill library holds only
four skills about running the hub itself (`setup-metaskills-hub`, `write-skill-contract`,
`write-regression-probe`, `skill-upgrade-assistant`).

## Requirements

- Node 22.13 or newer (`node:sqlite`)
- git
- Claude Code CLI (`claude`) for authoring and Tier-3 runs. Kiro CLI is optional.
- Python 3 with `requests`, only for PR delivery and Jira/GitHub context (`integrations/`)

## Quick start

```bash
npm run setup                 # deps, UI build, an empty skill library at ./library, python venv, .env
npm start                     # http://127.0.0.1:8095/
npm run ms:capture:install    # start recording Claude Code sessions
npm test                      # the full suite
```

`ms:capture:install` writes hooks into `~/.claude/settings.json`, so they apply to **every** Claude
Code project on the machine. `npm run ms:capture:uninstall` removes them. The hub also installs
them on start unless `capture.autoInstall` is false in Settings.

## Two folders: the app and the skill library

| | What | Where |
|---|---|---|
| **App** | This checkout: server, UI, bench runners, tooling, integration clients | `~/meta-skills` |
| **State** | Sessions, candidates, schedules, logs, Tier-3 results, settings overrides | `./state/` (gitignored) |
| **Skill library** | The git repo whose `.ai-shared/` folder holds the skills | `./library` by default |

Skills and tests can name the library repo itself with the reserved repo key `library`.

The library is a separate git repo because approving a skill commits to it. Its layout:

```
<library>/
  .ai-shared/
    skills/<name>/SKILL.md          one folder per skill
    probes/                         regression probes (control tasks owned by no skill)
    context/repos.yaml              repo registry (can stay empty; add repos in Settings)
    context/sensitive-paths.yaml    paths the redactor never captures
    context/forbidden-strings.yaml  strings a draft may not contain
    guides/creating-skills.md       the authoring guide the prompt reads
    guides/skill-contract-template.md
    metaskills/skill-classification.json
    mods/  workflows/  mcp/         Claude Code mods, Kiro workflows, MCP servers
    personal/                       per-person settings (gitignored)
```

Any repo with that `.ai-shared/` layout can be the library, including one this hub did not
create. Point at it in **Settings → Skill library** (or "Create empty library here" for a new
folder), or set `METASKILLS_LIBRARY_ROOT` in `.env`. The change applies on the next restart.

## Configuring for your environment

Everything below is in the **Settings** page unless noted.

| What | Where |
|---|---|
| Skill library location | Settings → Skill library, or `METASKILLS_LIBRARY_ROOT` |
| Root folder repos are looked for in | Settings → Root folder (default `~`) |
| Repos and their locations | Settings → Repositories (add, move, remove) |
| Authoring harness, model, effort | Settings → Harness |
| GitHub token for push/PR | Settings → GitHub (`GH_TOKEN` in `.env`) |
| Ticket key prefix for commits/PRs | Settings → GitHub (`delivery.ticketPrefix`, empty by default) |
| Skill quality scoring and validation | `npm run skills:judge -- --report`, `npm run skills:validate` |
| Which repos the unattended path may draft for | `clustering.motif.autoDraft.repoAllowlist` (empty by default) |
| Ticket-key projects for clustering | `METASKILLS_TICKET_PROJECTS=PROJ,OPS` in `.env` (default: any Jira-shaped key) |
| Mods marketplace repo | `METASKILLS_MARKETPLACE_REPO` in `.env` |
| Port, bind host, auth token | `METASKILLS_PORT`, `METASKILLS_BIND_HOST`, `METASKILLS_AUTH_TOKEN` |
| Session storage | sqlite by default; `local` JSON or DynamoDB (`METASKILLS_STORAGE_BACKEND`) |

Shipped defaults are deliberately inert: the cluster, author, gate and evaluation jobs are off,
auto-draft is off, and the repo allowlist is empty. Turn them on in **Schedules** once you have
sessions.

## Running as a service

**systemd (Linux, WSL2).** A user unit, so no sudo:

```bash
mkdir -p ~/.config/systemd/user
cp metaskills.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now metaskills
journalctl --user -u metaskills -f
```

The unit assumes the checkout is at `~/meta-skills`. Edit its three paths if not.
`bin/serve.sh` finds `node` and `claude`, which systemd's PATH usually cannot.

**Container (podman or docker).**

```bash
npm run library:init          # on the host, once
cd docker && ./metaskills.sh up
```

The container mounts only this checkout. To use a library elsewhere, add a volume for it in
`docker/docker-compose.yaml` and set `METASKILLS_LIBRARY_ROOT` to its path inside the container.

## Integrations

`integrations/` holds the GitHub, Jira and Confluence clients the approve action and session
context use. Credentials go in `personal/` (gitignored), for example
`personal/jira_config.json`; see `integrations/README.md`.

## Layout

| Path | What |
|---|---|
| `cli.mjs` | Every command (`serve`, `status`, `ingest`, `gate`, `eval`, …) |
| `lib/` | The pipeline. `roots.mjs` and `paths.mjs` derive every path. |
| `web/` | `node:http` server, API routes, and the Vite/React UI in `web/app/` |
| `hooks/` | Capture hooks and their installer |
| `bench/` | Calibration and Tier-3 runners (`ms:calibrate*`, `ms:contract-lift`, `ms:routing`, …) |
| `tooling/` | Skill library tooling: installs, mods, workflows, MCPs, repo settings, export |
| `integrations/` | GitHub/Jira/Confluence clients (Python) |
| `templates/library/` | The empty library `npm run setup` creates |
| `tests/` | `node --test` suites. They build a throwaway fixture library and state dir per process, so a test run never touches your real library or state. |
| `docs/design-notes.md` | Why each piece is shaped the way it is |

## Tests

```bash
npm test
```

The preload (`tests/setup-isolated-state.mjs`) points state at a temp dir and builds a fixture
skill library from `templates/library/` as a temp git repo. Running a test file without it
fails loudly instead of writing to real state.
