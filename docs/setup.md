# Setup

Install paths, the two-folder layout, and running as a service. For settings, see
[configuration.md](configuration.md).

## Requirements

- Node 22.13 or newer (`node:sqlite`), and git
- A key for at least one provider (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY`); see "Model access" in the [README](../README.md).
  On a Mac, [Claude Code or Codex](#claude-code-or-codex-instead-of-an-api-key) can do most jobs without one
- Claude Code, Codex or Kiro as a source of [recorded sessions](#recording-sessions). The hub runs Claude Code or Codex
  only if you turn that on, and never runs Kiro
- Python 3 with `requests`, only for PR delivery and Jira/GitHub context (`integrations/`)
- Docker or podman, for the container path

## Docker or podman (Linux, WSL2)

```bash
npm run setup
cp .env.example .env            # set a provider key here, or later on Settings -> Credentials (write-only)
cd docker && ./metaskills.sh up
./metaskills.sh help            # status, logs, doctor, down, ...
```

The engine is detected: set `ENGINE=docker` or `ENGINE=podman` to force one. Otherwise podman is used
if it is installed, else docker. The Podman path is untested. `./metaskills.sh doctor` reports the
engine and whether `ANTHROPIC_API_KEY` is set (set or unset only, never the value).

Open the UI at `http://127.0.0.1:8095/`, not `localhost`: `localhost` can resolve to IPv6 and hang on
some Windows setups. On WSL2, Windows shuts the distro down when it is idle, which stops the
container, so keep an Ubuntu terminal open (or similar) while the container runs.

Inside the container `METASKILLS_IN_CONTAINER=1` turns off the `install-update` scheduled job by
default, since it would copy skills into a container HOME that no host tool reads.

The container starts as root with all capabilities dropped except setuid, setgid and setpcap, and
`docker/entrypoint.sh` immediately drops to `METASKILLS_UID:METASKILLS_GID` (default 1000) with `setpriv`
before running the app. Skill-test agent commands then run as uid 2000 and cannot read `.env`, the app
directory or the server's process environment (`evaluation.sandbox` = `uid`, the container default; see
[configuration](configuration.md#tier-3-sandbox)). They still have network access. `HOME` is
`<checkout>/state/home` (mode 0700), not a named volume. The entrypoint is copied into the image, so
rebuild once after updating it (`./metaskills.sh up` rebuilds). The Podman path
(`userns_mode: keep-id`, no root, `basic` sandbox unless configured) is unchanged and untested.

The container does not mount `~/.claude` or `~/.codex` and holds no credentials file, so it finds no
sessions by itself. To record them, add read-only volumes for `~/.claude/projects` and `~/.codex/sessions` in
`docker/docker-compose.yaml`, at the same paths as on the host, and set `METASKILLS_HARNESS_HOME` in `.env` to
the full path of your home folder. Never mount all of `~/.codex`: it holds your sign-in. For Claude Code
alone, the [optional hooks](#optional-claude-code-hooks) on the host work without a volume. The container never
installs hooks itself (`METASKILLS_CAPTURE_AUTOINSTALL=0`).

Registered repos and `--add-dir` use absolute host paths, so the compose files mount the app
checkout at the same path as on the host (set `METASKILLS_APP_DIR` in `.env`). To mount demo repos too,
set `METASKILLS_REPOS_DIR`; `metaskills.sh` then adds `docker-compose.repos.yaml`, which mounts it at the
same path.
To use a library elsewhere, add a volume for it in `docker/docker-compose.yaml`, at the same path as on the
host, then pick it in Settings -> Skill library.

### OrbStack (macOS)

```bash
cp .env.example .env            # then set the settings below
cd docker && ./metaskills.sh doctor
./metaskills.sh up              # http://127.0.0.1:8095/
./metaskills.sh down
```

| Setting in `.env` | Value |
|---|---|
| `METASKILLS_APP_DIR` | Full path of this checkout |
| `METASKILLS_REPOS_DIR` | Full path of the folder that holds your projects |
| `METASKILLS_LIBRARY_DIR` | Full path of the git repo your skills live in |
| `METASKILLS_UID`, `METASKILLS_GID` | `id -u`, `id -g` |
| `METASKILLS_GIT_NAME`, `METASKILLS_GIT_EMAIL` | Optional: the author of commits made when you approve a skill |

On macOS `metaskills.sh` adds `docker/docker-compose.orbstack.yaml`, which differs from the setup above:

- **The hub runs on demand.** It does not come back when OrbStack or the Mac restarts; run `up` again.
- **Folders.** The checkout, your projects, `~/.claude/projects` and `~/.codex/sessions` are read-only.
  Only `state/`, `library/` and `METASKILLS_LIBRARY_DIR` can be changed, so the hub cannot install skills
  into your projects or your home folder. The install dialog marks those places unavailable and says why;
  copy the skill's folder there yourself, or download it. For a project outside `METASKILLS_REPOS_DIR`, add a volume in
  `docker/docker-compose.local.yaml` (gitignored).
- **The skills repo is writable, including its `.git` folder.** If the hub were ever compromised, it could plant
  git settings or hooks there that run on your Mac the next time you use git in that repo. Set
  `METASKILLS_LIBRARY_DIR` only to a repo you accept that for. Reviewing the commits and pushing them stay with
  you: leave `GH_TOKEN` unset and the hub only commits.
- **Mounts are checked at every start.** `up` and `restart` refuse to run when a mounted folder is a symbolic
  link, or sits inside a folder the hub can write to.
- **File permissions protect nothing inside the container.** A folder mounted from a Mac ignores file
  owners, so the uid 2000 separation described above does not keep agent commands away from `.env` or `state/`.
- **Packages.** The container keeps its own Linux packages and UI build in `.container/`. The first
  start installs them, so it takes longer.
- **Keys** saved in Settings go to `state/secrets.env`.
- **Skill library.** `METASKILLS_LIBRARY_DIR` only makes the folder available. Choose it once in
  Settings -> Skill library, then run `./metaskills.sh restart`.
- **No skill tests or repo exploration.** Because of the file permissions above, both refuse to run, even with an
  API key. You can still [approve a skill without an agent test](configuration.md#skill-tests-tier-3).
- **Local program helper.** If it is installed (`bash helper/install.sh`), `up` starts it and `down` stops
  it. Without it the hub still runs, but jobs cannot use the Claude Code or Codex program. After
  installing it, run `up` again so the container gets its token.

`up` keeps the image it replaces as `metaskills-hub:previous`. To roll back, check out the old commit, run
`docker tag metaskills-hub:previous metaskills-hub:local`, then `./metaskills.sh up`. Copy
`state/metaskills.db` and `state/config.json` somewhere safe before an upgrade, and put them back too.

### Claude Code or Codex instead of an API key

On a Mac the hub can run its model jobs in the Claude Code or Codex program you already use, on your own plan.
The container has no sign-in of its own: a small helper on the Mac starts the program for it.

1. Sign in to the program in Terminal (`claude`, or `codex login`).
2. In the checkout, run `bash helper/install.sh`. It needs Node.js 22 or newer.
3. Run `cd docker && ./metaskills.sh up`, so the container gets the helper's token.
4. In Settings -> Models, check **Use the program on this Mac instead of an API key** and pick the program. The line
   below it should say it is ready.

Nothing starts at login. `up` starts the helper and `down` stops it. The hub contacts it every minute while the
box is checked, and it stops by itself after 10 minutes without a request. If Settings says the helper isn't
running, run `./metaskills.sh up` again. After updating the checkout, run `bash helper/install.sh` again, then `up`.

What it can run, what it costs and who may use it:
[configuration](configuration.md#the-program-on-this-mac-localrunner). Commands, files and limits:
[helper/README.md](../helper/README.md).

## Native

```bash
npm run setup     # deps, UI build, an empty skill library at ./library, .env
npm start         # http://127.0.0.1:8095/
```

## Recording sessions

The hub reads the session files your agents already keep. There is nothing to install in the agents.

| Agent | Recorded? | Read from |
|---|---|---|
| Claude Code | Yes | `~/.claude/projects` |
| Codex | Yes | `~/.codex/sessions` |
| Kiro | Yes, when the session names its folder (a tool call with a workspace address) | `~/.kiro/sessions/cli` |
| Cursor | Not yet | |

In OrbStack only the Claude Code and Codex folders are shared with the container, so Kiro sessions are not
found there.

**Which sessions.** Only those that started in a folder registered in Settings -> Repositories, or in one of its
subfolders or git worktrees. Folders you add, or whose location you set, record from the start. Folders the
hub found by itself do not until you switch them on. To stop recording one, use its switch in the
**Recording** column there. Sessions already recorded stay.

A session started in a parent folder is not recorded, even if it changed files in a registered project. To
include those, register the parent folder, which covers every project inside it. The hub's own runs and work in
a temporary folder are never recorded.

**When.** Once when the hub starts, which catches up on what it missed while it was off, and then every 4 hours.
The "Collect finished sessions" job in Schedules controls both. A Claude Code or Codex session is recorded once
its file has been quiet for 30 minutes, and again if it grows. One that runs for over a day is recorded as it
stands, once a day.

**What is kept.** Your prompts, the agent's replies, and its commands, file edits, skill calls and MCP calls with
their results. Long text is shortened, and secrets and personal data are redacted or dropped. Ordinary source
code and commands are not redacted; see [secret detection](secret-detection.md). Recordings are stored in
`state/` by default.

**Limits for Claude Code and Codex.** They do not apply to Kiro or to sessions recorded by the hooks.

- The first scan goes back 30 days.
- A session keeps its newest 2,000 steps.
- Recorded sessions are kept until they pass 100 MB or 2,000 sessions in all. Then the hub removes its oldest
  copies, never the agents' own files.

The keys are in [configuration](configuration.md#capture-and-redaction).

### Optional: Claude Code hooks

Install the hooks only if you also want sessions whose file is deleted or never saved. They follow the
same folder switches. When the hub can read a session itself, its own record replaces the one from the hooks.

```bash
npm run ms:capture:install      # user level: ~/.claude/settings.json
npm run ms:capture:install -- --settings <repo>/.claude/settings.local.json   # one project
npm run ms:capture:uninstall
```

Run these on the host, not in the container. `npm run ms:status` shows whether they are installed. More:
[hooks/README.md](../hooks/README.md).

## Two folders: the app and the skill library

| | What | Where |
|---|---|---|
| **App** | This checkout: server, UI, bench runners, tooling, integration clients | `~/meta-skills` |
| **State** | Sessions, candidates, schedules, logs, Tier-3 results, settings overrides | `./state/` (gitignored) |
| **Skill library** | The git repo that holds the skills | `./library` by default |

Skills and tests can name the library repo itself with the reserved repo key `library`.

The library is a separate git repo because approving a skill commits to it. The one `npm run setup` creates
looks like this:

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

A repo that sorts skills by domain works too:

```
<library>/
  general/skills/<name>/SKILL.md
  game-development/skills/<name>/SKILL.md
```

Only skills go in such a repo. The hub keeps the rest, contracts and tests included, in a private support
folder, `state/libraries/<repo folder>-<id>/`. That is the only copy, so **back up `state/`**.

Pick the library in **Settings -> Skill library** ("Create empty library here" makes a new one), or run
`node cli.mjs library:set <folder>`. The change applies on the next restart. `METASKILLS_LIBRARY_ROOT` in `.env`
beats both. More: [configuration](configuration.md#skill-library).

## Running as a service

**systemd (Linux, WSL2).** A user unit, so no sudo:

```bash
mkdir -p ~/.config/systemd/user
cp metaskills.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now metaskills
journalctl --user -u metaskills -f
```

The unit assumes the checkout is at `~/meta-skills`. Edit its three paths if not (`WorkingDirectory`,
`ExecStart` and `EnvironmentFile`). It runs `bin/serve.sh`, which finds `node`, which systemd's minimal PATH
usually cannot. `.env` is read through `EnvironmentFile=-` (the leading `-` makes it optional), and the
unit sets `NoNewPrivileges=true` and `PrivateTmp=true`. It runs on the host, so none of the container
settings above apply.

## Integrations

`integrations/` holds the GitHub, Jira and Confluence clients the approve action and session
context use. Credentials go in `personal/` (gitignored), for example `personal/jira_config.json`;
see [integrations/README.md](../integrations/README.md).

## Tests

```bash
npm test
```

The preload `tests/setup-isolated-state.mjs` points state at a temp dir and builds a fixture
skill library from `templates/library/` as a temp git repo. Running a test file without it fails
loudly instead of writing to real state.
