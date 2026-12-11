# Setup

Install paths, the two-folder layout, and running as a service. For settings, see
[configuration.md](configuration.md).

## Requirements

- Node 22.13 or newer (`node:sqlite`), and git
- A key for at least one provider (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY`); see "Model access" in the [README](../README.md)
- Claude Code (hook capture) or Kiro (session import) only as a source of sessions; meta-skills never runs either CLI.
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

The container does not mount `~/.claude` and holds no credentials file. Capture hooks therefore
run on the host: use `npm run ms:capture:install` there. Inside the container, hook auto-install
is off (`METASKILLS_CAPTURE_AUTOINSTALL=0`).

Registered repos and `--add-dir` use absolute host paths, so the compose files mount the app
checkout at the same path as on the host (set `METASKILLS_APP_DIR` in `.env`). To mount demo repos too,
set `METASKILLS_REPOS_DIR`; `metaskills.sh` then adds `docker-compose.repos.yaml`, which mounts it at the
same path.
To use a library elsewhere, add a volume for it in `docker/docker-compose.yaml` and set
`METASKILLS_LIBRARY_ROOT` to its path inside the container.

## Native

```bash
npm run setup     # deps, UI build, an empty skill library at ./library, .env
npm start         # http://127.0.0.1:8095/
```

## Capture

```bash
npm run ms:capture:install      # user level: ~/.claude/settings.json, every project
npm run ms:capture:install -- --settings <repo>/.claude/settings.local.json   # one project
npm run ms:capture:uninstall
```

Capture begins on your next tool call. The hub also installs the hooks on start unless
`capture.autoInstall` is false. Check with `npm run ms:status`.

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

Any repo with that `.ai-shared/` layout can be the library. Point at it in
**Settings -> Skill library** (or "Create empty library here" for a new folder), or set
`METASKILLS_LIBRARY_ROOT` in `.env`. The change applies on the next restart.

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
