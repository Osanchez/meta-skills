---
name: setup-metaskills-hub
description: |
  Install and run the Meta-Skills Command Center — the local web UI (Dashboard, Skills, Evals,
  Review queue, Schedules, Settings) that drives the capture -> cluster -> author -> gate ->
  approve pipeline — on a developer's own machine, from a meta-skills checkout: first-time setup
  (npm run setup, the skill library), then as a host-native systemd user service (Linux/WSL2), a
  launchd agent (macOS), or a podman/docker container via the checked-in compose file. Wires the
  .env (GH_TOKEN, ports, the claude binary path), resolves the real Node binary a service manager
  needs (nvm shims are not on PATH under systemd), installs and verifies the service, and points at
  the separate capture-hook install. Use when the user wants to set up, configure, install, start,
  or fix the meta-skills hub locally, wants it running as a persistent service instead of a
  foreground `npm start`, or wants another developer to run their own instance. Triggers on "set up
  the meta-skills hub", "install the metaskills service", "run metaskills as a service", "configure
  metaskills.service", "get the meta-skills UI running", "metaskills container won't start",
  "userns and pod cannot be set together", "metaskills health check failing", "set up metaskills on
  my mac/wsl/linux box". Do NOT use for changing the pipeline's own logic (lib/, web/) — that is
  ordinary engineering against the running server. Do NOT use for installing the Claude Code
  capture hooks themselves — that is `npm run ms:capture:install` (hooks/README.md in the checkout);
  this skill gets the WEB SERVER running and links to that step rather than duplicating it.
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - all
    category: dev-workflow
    tags:
      - metaskills
      - systemd
      - launchd
      - podman
      - docker-compose
      - local-setup
      - nodejs
    alwaysApply: false
    qualityLevel: standard
    createdBy: manual
    lastReviewed: "2026-11-30"
---

# Set Up the Meta-Skills Command Center Locally

Bring the meta-skills hub up on a developer's own machine as a persistent service. The server code,
the systemd unit and the compose file are the same for everyone; what differs per machine is the
service mechanism (systemd, launchd, or a container), whether Node is reachable from a
non-interactive process, and where the checkout lives. This skill resolves all of those and ends
with a running, verified UI at `http://127.0.0.1:8095/`.

## Use this skill when

- First-time setup of the hub on a new machine (Linux, WSL2, or macOS).
- The user wants it running persistently (survives a terminal closing, restarts on crash) instead of
  a foreground `npm start` they have to keep open.
- `http://127.0.0.1:8095/` isn't reachable, or `systemctl --user status metaskills` shows the unit
  failed, inactive, or pointing at stale paths.
- `./metaskills.sh up` (the container path) fails with `--userns and --pod cannot be set together`,
  or the container reports healthy but the host can't reach it.
- Another developer wants to run their own instance.

## Do not use this skill when

- The service is already running and healthy and the task is unrelated to it — just proceed.
- The task is editing the pipeline's own behavior (`lib/*.mjs`, `web/routes/*.mjs`, the frontend) —
  regular engineering against the running server, not setup.
- The task is enabling/disabling capture, or installing the
  `PostToolUse`/`UserPromptSubmit`/`Stop`/`SessionEnd` hooks — that's `npm run ms:capture:install`,
  a separate step (`hooks/README.md`). Mention it; don't redo it here.

## Inputs

Before starting, know:
- Where the meta-skills checkout is. Default `~/meta-skills`; `METASKILLS_HOME` overrides it.
- The OS: `uname -s` (Linux, Darwin), and if Linux, whether it's WSL2 (`uname -r` shows
  `-microsoft-`/`-WSL2`).
- Whether the user wants host-native (systemd/launchd) or a container (podman-compose) — ask if it
  isn't obvious. Host-native sees every repo on the machine; the container mounts only the checkout
  and needs `podman`/`podman-compose` (or Docker).
- Which skill library to use: the empty one setup creates at `<checkout>/library`, or an existing
  repo with a `.ai-shared/` folder.

## Procedure

### 0. Resolve the checkout and run first-time setup

```bash
MS="${METASKILLS_HOME:-$HOME/meta-skills}"
test -f "$MS/cli.mjs" || echo "no meta-skills checkout at $MS"
cd "$MS"
npm run setup        # deps, UI build, empty library at ./library, python venv, .env — idempotent
```

`npm run setup` needs Node 22.13+ and git. It skips every step already done, so re-running it is
safe. It does NOT install the capture hooks (step 4).

To use an existing library instead of `./library`, set it in the hub's **Settings → Skill library**
after the first start, or put `METASKILLS_LIBRARY_ROOT=/abs/path` in `.env`. Either applies on the
next restart.

### 1. The .env

`.env` (written blank by setup) is gitignored and shared by every deployment path (systemd's
`EnvironmentFile`, the compose file's `env_file`). The server starts fine with everything blank. Only
fill in:
- `GH_TOKEN` only if approving a skill should push a branch and open a PR — a fine-grained PAT
  scoped to the skill library's repo with exactly `Contents: Read and write` + `Pull requests: Read
  and write`.
- `METASKILLS_CLAUDE_BIN` / `METASKILLS_KIRO_BIN` if the CLI is not found automatically — see
  below. Neither harness needs a token.
- Never put a token in `metaskills.service`, the launchd plist, or `docker-compose.yaml` — only in
  `.env`.

**Do NOT set `METASKILLS_STORAGE_BACKEND` unless a non-default backend is genuinely wanted.** It is
an override that beats `config.default.json`, so pinning it means future changes to the shipped
default silently do not apply. The template ships it commented out; leave it that way.

### Authoring runs through the local Claude Code CLI (no token)

`authoring.provider` defaults to `claude-code`: drafting shells out to the `claude` binary already on
the developer's machine, the same path the bench runners use. Consequences for setup:

- **No token is required.**
- **`claude` must be resolvable by the SERVICE.** It usually lives at `~/.local/bin/claude`, and a
  systemd user unit does NOT inherit your shell PATH. `bin/serve.sh` and the provider probe
  `~/.local/bin`, `/usr/local/bin` and `/opt/homebrew/bin`; if the binary is elsewhere, set an
  absolute path:

  ```bash
  command -v claude          # then, if it is not in one of the probed locations:
  echo "METASKILLS_CLAUDE_BIN=$(command -v claude)" >> "$MS/.env"
  ```

- **Authoring is constrained to text generation** — every tool is refused explicitly, because
  authoring runs against the real library and must not be able to edit it.
- **Spend moves to the developer's own Claude Code limits** and competes with their interactive
  usage. Say so before enabling the `author` job.

Two harnesses are selectable in Settings → Harness:

| Provider | Needs | Notes |
|---|---|---|
| `claude-code` (default) | the `claude` binary | No token. Reports real dollar cost. |
| `kiro-cli` | the `kiro-cli` binary (NOT `kiro`, which is the IDE) | A **different model family**, which is how a skill gets evaluated by a family other than the one that authored it. Reports **credits**, not dollars, so its spend shows as unpriced rather than $0. Set `METASKILLS_KIRO_BIN` if the probe fails. |

### 2. Choose the path for this OS

| OS | Recommended | Why |
|---|---|---|
| Native Linux, or WSL2 with systemd (`ps -p 1 -o comm=` → `systemd`) | systemd — go to 2a | Simplest; sees the real filesystem |
| WSL2 without systemd | enable it first (below), then 2a | |
| macOS | container — go to 2c (launchd works, but see its caveat) | Avoids the launchd secrets limitation |
| Anyone who wants isolation | container — go to 2c | |

Enabling systemd on WSL2 needs `sudo` and a WSL restart, so hand it to the human:

```bash
printf '[boot]\nsystemd=true\n' | sudo tee -a /etc/wsl.conf
# then, from Windows PowerShell:  wsl --shutdown   and reopen the WSL terminal
```

### 2a. Linux / WSL2 — systemd branch

The unit is a systemd **USER** unit, so there is **no `sudo`** to install it, and an agent can
restart it itself. It resolves paths from `%h` (your home folder) and assumes the checkout is at
`~/meta-skills`.

1. Install and enable. If the checkout is somewhere else, the `sed` rewrites the three paths in the
   installed copy (never in the checked-in file):
   ```bash
   mkdir -p ~/.config/systemd/user
   sed "s#%h/meta-skills#$MS#g" "$MS/metaskills.service" > ~/.config/systemd/user/metaskills.service
   systemctl --user daemon-reload
   systemctl --user enable --now metaskills
   systemctl --user status metaskills --no-pager
   ```

2. **The node gotcha is handled by `bin/serve.sh`, not by the unit.** If Node came from nvm there is
   often no `/usr/bin/node` at all, and a bare `ExecStart=node ...` fails under systemd with
   `node: command not found`. `bin/serve.sh` resolves it — explicit `METASKILLS_NODE`, then PATH,
   then the newest `~/.nvm/versions/node/*/bin/node` — and exits with a message naming the fix if
   none works. Verify with no shell setup:
   ```bash
   env -i HOME="$HOME" "$MS/bin/serve.sh" --help 2>&1 | head -2
   ```
   If it cannot find node, put the absolute path (`readlink -f "$(command -v node)"`; systemd can't
   expand `~`) into `$MS/.env` as `METASKILLS_NODE=…`.

3. Optional auto-reload: add `METASKILLS_WATCH=1` to `$MS/.env` and the server restarts itself when
   `lib/`, `web/` or `cli.mjs` change. The watch is scoped on purpose: a bare `node --watch` also
   reacts to writes under `state/`, which the server makes constantly, and would restart in a loop.

4. Optional, only if it should run while you are logged out. A user unit starts at login and stops
   at your last logout. For a box you `ssh` into, enable lingering:
   ```bash
   loginctl enable-linger "$USER"    # reverse with: loginctl disable-linger "$USER"
   ```

5. If a foreground `npm start` is still holding port 8095, stop it first (`Ctrl-C` in that terminal,
   or `pkill -f "$MS/cli.mjs serve"`) so the unit doesn't collide with it.

### 2b. macOS — launchd branch

There is no committed launchd plist; generate a machine-specific one from the template.

1. Write `~/Library/LaunchAgents/com.metaskills.hub.plist` from
   [assets/launchd-plist-template.xml](assets/launchd-plist-template.xml), replacing every
   `METASKILLS_HOME` with the real absolute checkout path and `NODE_BIN` with
   `$(command -v node)`'s output on this machine (launchd doesn't source shell rc files either).
2. **Caveat, be upfront about this**: launchd's `EnvironmentVariables` dict has no "load from a
   file" option, so a `GH_TOKEN` there sits in a plist on disk in cleartext. If the user wants
   delivery enabled on macOS, recommend the container path (2c), where the secret stays in the
   gitignored `.env`. launchd is fine for a hub with delivery left disabled.
3. Load it — no `sudo`, LaunchAgents run at user level:
   ```bash
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.metaskills.hub.plist
   ```
   (Older macOS without `bootstrap`: `launchctl load -w ~/Library/LaunchAgents/com.metaskills.hub.plist`.)

### 2c. Container — podman-compose branch (cross-platform)

```bash
cd "$MS/docker"
./metaskills.sh doctor   # confirms podman/podman-compose on PATH, .env present, port free
./metaskills.sh up
```

The container mounts only the checkout, so the default `./library` works as is. For a library
elsewhere, add a volume for it in `docker/docker-compose.yaml` and set `METASKILLS_LIBRARY_ROOT` to
its path inside the container.

Two gotchas already fixed in the checked-in files — know about them, don't rediscover them:

- **`--userns and --pod cannot be set together`**: podman-compose 1.6.0 wraps services in a pod by
  default, which conflicts with `userns_mode: keep-id` (the setting that makes the approve action's
  git writes land owned by the real user). `metaskills.sh` passes `--in-pod false` on every compose
  call; if you invoke `podman-compose` directly, add that flag yourself.
- **Loopback bind is unreachable from the host inside a container**: the app binds `127.0.0.1` by
  default, which inside a container is a different network namespace from the host's.
  `docker-compose.yaml` sets `METASKILLS_BIND_HOST=0.0.0.0` and relies on the host-side
  `127.0.0.1:PORT:PORT` mapping as the loopback restriction. Don't "fix" an unreachable container by
  changing the app's default bind; check that override is present first.

On Docker Desktop instead of podman: `userns_mode: keep-id` is podman-specific. Verify a file the
container writes under `state/` is owned by the real user on the host before trusting it.

### 2d. Optional — DynamoDB for session storage

The default backend is `sqlite` (`state/metaskills.db` via Node's built-in `node:sqlite`): no daemon,
no dependency. DynamoDB is only for session data that must live in a remote database:

```bash
cd "$MS/docker"
./metaskills.sh db:up       # DynamoDB Local (in-memory, disposable)
./metaskills.sh db:status
./metaskills.sh db:setup    # creates the table (idempotent)
```

Then set in `$MS/.env`: `METASKILLS_STORAGE_BACKEND=dynamodb` and
`DYNAMODB_ENDPOINT=http://127.0.0.1:8000`. For real AWS DynamoDB, leave `DYNAMODB_ENDPOINT` unset and
let the AWS SDK's default credential chain take over.

### 2z. The frontend is a built React app

The UI is a React app under `web/app/`, built to `web/dist/` (gitignored). The `serve` verb keeps the
bundle current on every start (`web/ensure-built.mjs`): it installs the frontend deps on a fresh
checkout and rebuilds when app source is newer than the bundle, so after a `git pull` a plain
`systemctl --user restart metaskills` picks up the new UI. A failed build never stops the server —
it serves the previous bundle, or a "build me" page. To build by hand:

```bash
npm --prefix "$MS" run ms:ui:build
```

`npm --prefix "$MS" run ms:ui:dev` runs Vite with hot reload and proxies `/api` to the running
service on :8095.

### 3. Verify (every path)

1. Service state:
   - systemd: `systemctl --user status metaskills --no-pager` → `Active: active (running)`.
   - launchd: `launchctl list | grep com.metaskills.hub` → shows a PID, no repeated crash.
   - container: `./metaskills.sh status` → container `Up ... (healthy)` and a real `/api/health` body.
2. HTTP: `curl -s http://127.0.0.1:8095/api/health` → `{"ok":true,...}`. If this hangs or resets on
   the container path, check the bind-host override from 2c first.
3. The library: `curl -s http://127.0.0.1:8095/api/library-root` shows the active library path, that
   it is a git repo, and its skill count.
4. Open `http://127.0.0.1:8095/` and confirm the Dashboard loads. An empty dashboard is fine on a
   fresh install; a blank white page or console errors is not.

### 4. Capture hooks — related, separate, don't redo here

The UI and the capture hooks are independent. If the user wants sessions flowing into the Review
queue, point them at the existing step:

```bash
npm --prefix "$MS" run ms:capture:install    # wires the hooks into ~/.claude/settings.json
npm --prefix "$MS" run ms:capture:uninstall  # the off switch: installing the hook IS the switch
```

The hooks apply to every Claude Code project on the machine. The hub also installs them on start
unless `capture.autoInstall` is turned off in Settings. Full detail: `$MS/hooks/README.md`.

## Constraints

- NEVER run `sudo` through an automated/non-interactive shell. Hand the exact commands to the human
  and wait for their confirmation before treating anything as installed.
- NEVER put `GH_TOKEN` in `metaskills.service`, the launchd plist, or
  `docker-compose.yaml` — only in the gitignored `.env`.
- ALWAYS resolve the real, absolute Node binary path before writing `ProgramArguments` — a bare
  `node` relying on PATH fails under launchd and systemd when Node comes from nvm.
- ALWAYS use `./metaskills.sh` (not a bare `podman-compose`) for the container path, or pass
  `--in-pod false` yourself.
- NEVER remove the `METASKILLS_BIND_HOST=0.0.0.0` override in `docker-compose.yaml` — the container
  is unreachable without it; the host-side `127.0.0.1:PORT:PORT` mapping is the loopback restriction.
- NEVER edit the checked-in `metaskills.service` with a personal path; rewrite the INSTALLED copy
  (step 2a) instead.
- If a stale process already holds the port, stop it before installing the service — never leave two
  processes competing for 8095.
- On macOS, if the user wants delivery enabled, recommend the container path over launchd.

## Output contract

Report:
1. Which path was configured (systemd unit path, launchd plist path, or container) and its running
   state.
2. The checkout path and the active skill library (from `/api/library-root`).
3. The resolved Node binary path (systemd/launchd only), and confirmation it runs with no shell setup.
4. Verification evidence: the service-state check, the `curl /api/health` response, and confirmation
   the Dashboard loaded without console errors.
5. Whether `.env` was created, and whether `GH_TOKEN` was filled in (never echo its value).
6. Whether the capture hooks are installed — if not, say so and point at step 4.
7. Any commands the human still needs to run themselves (the `sudo` steps), as exact text — never
   claim those are done until they confirm.

## References

- `assets/launchd-plist-template.xml` — the macOS launchd plist template (step 2b).
- `$MS/metaskills.service` — the systemd user unit (step 2a).
- `$MS/docker/` — the compose file, Dockerfile, and `metaskills.sh` wrapper (step 2c).
- `$MS/README.md` — setup, configuration and layout.
- `$MS/hooks/README.md` — capture hook install (step 4).
