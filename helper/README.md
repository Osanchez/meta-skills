# The helper: Claude Code or Codex for the hub in a container

The hub's container has no Claude or ChatGPT sign-in. This small service runs on the Mac, listens on `127.0.0.1:8097` only, and
starts the installed `claude` or `codex` program for one prompt at a time. Your sign-in stays on the Mac.

It is for your own use on your own Mac. Runs use your plan and count toward its limits.

## Install

```
bash helper/install.sh                  # install or update
bash helper/install.sh --rotate-token   # new token, then docker/metaskills.sh up
bash helper/install.sh --uninstall
```

Needs Node.js 22 or newer. The script copies one file to `~/Library/Application Support/MetaSkillsHelper/` and prints its SHA-256;
the helper never runs from this checkout. Run it again after updating the checkout: it stops the old helper and keeps your token
and limits. `METASKILLS_CLAUDE_BIN` and `METASKILLS_CODEX_BIN` set a program's full path when the right one is not on `PATH`. A
program that is itself a script needing `node` on `PATH` will not start, because the helper gives programs a system-only `PATH`.

## Running it

Nothing starts at login. `docker/metaskills.sh up` starts the helper and `down` stops it. The helper also ends by itself after 10
minutes without a request; a run in progress counts as activity. By hand, with `helperctl` in the install folder:

| Command | Does | Exit code |
|---|---|---|
| `start` | Starts it in the background and returns once it answers. Already running: does nothing | 0, or 1 if it did not start |
| `stop` | Stops it, any run in progress and anything a crashed helper left behind. It only signals your own processes that are verified to be the helper or a program it started | 0, or 1 if it did not stop |
| `status` | Shows version, runs used today and sign-in | 0 running, 3 not running, 1 error |
| `rotate-token` | Saves a new token, and restarts the helper if it was running | 0 or 1 |

## Files in the install folder

| File | Holds |
|---|---|
| `config.json` | Token, port, program paths and `limits`. Restart the helper after editing it |
| `helper.env` | The token, for the hub's container |
| `helper.log` | Time, program, job, model, result code and duration. Never a prompt, reply, token or email |
| `runs.json` | Today's run count |
| `runs/` | One private folder per run, deleted when it ends |

Limits: 200 runs a day, 2 at once with 8 waiting, 600 seconds, 8 MB in, 16 MB out.

## Interface

Every request needs `Authorization: Bearer <token>`. A `Host` other than `host.docker.internal:8097` or `127.0.0.1:8097`, or any
`Origin` header, gets 403.

- `GET /v1/status` returns `{version, runsToday, maxRunsPerDay, codexGlobalInstructions, harnesses: {claude: {installed, version,
  signedIn, plan}, codex: {installed, version, signedIn}}}`. `signedIn` is `null` when the program gave no clear answer.
  `codexGlobalInstructions` is `true` when `~/.codex/AGENTS.md` exists.
- `POST /v1/run` takes JSON with exactly `requestId` (UUID), `harness`, `job`, `model`, `effort`, `system`, `input` and `schema`
  (object or `null`). An accepted run answers 200 with one JSON object per line:
  - `{type: "progress", kind: "text" | "status", text}` and `{type: "ping"}`
  - last, `{type: "result", text, structured, model, modelSource, usage: {input, output, cacheRead, cacheWrite}, listPriceUsd,
    stopReason, durationMs, toolAttempts}` or `{type: "error", code, message, resetsAt?}` (`resetsAt` is an ISO time).
    `usage.input` leaves out cached tokens.
- A request that is not accepted gets a 4xx or 5xx status and the same `error` object as its body: `unauthorized`, `forbidden`,
  `bad-request`, `busy`, `daily-limit`, `not-installed`.
- Codes during a run: `signed-out`, `usage-limit`, `timeout`, `output-limit`, `cancelled`, `unexpected-setup`,
  `no-structured-output`, `not-installed`, `cli-error`.

Closing the connection stops the run. Programs start with fixed arguments, no tools, no plugins of yours, an empty folder and a
short fixed environment without any API key. If Claude Code reports a tool, MCP server or added plugin, or Codex does anything but reply, the run is stopped.

## Codex reads your global AGENTS.md

Codex adds `~/.codex/AGENTS.md` to every run, and has no setting that turns this off. What you wrote there goes to OpenAI with each
prompt and can change the replies. The helper never opens that file; it only reports that it exists. To keep it out, choose Claude
Code, or move the file away while you use Codex here.

## What it does not protect against

Any program running as you can read the token, and `docker inspect` shows it. With the token, a caller can spend plan usage up to
the daily limit; it cannot choose the program, its flags or its folder.
