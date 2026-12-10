#!/usr/bin/env bash
# serve.sh — launcher for the Meta-Skills Command Center.
#
# Exists so the systemd unit can be a plain `ExecStart=<this script>` with no machine-specific
# paths and no shell gymnastics. systemd expands `$VAR` in ExecStart ITSELF and supports none of
# sh's `${VAR:?message}` / `${VAR:-default}` forms, so resolving node there is either impossible
# or silently wrong. Here it is ordinary bash.
#
# THE NODE GOTCHA (see metaskills.service): with nvm there is often no /usr/bin/node at all — nvm
# puts node on PATH via a shell function sourced from ~/.bashrc, which systemd never reads. So the
# absolute path must be resolved, not assumed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MS="$ROOT"

resolve_node() {
  # 1. explicit override wins
  if [ -n "${METASKILLS_NODE:-}" ] && [ -x "${METASKILLS_NODE}" ]; then echo "$METASKILLS_NODE"; return; fi
  # 2. whatever is on PATH (true for an interactive shell, rarely under systemd)
  if command -v node >/dev/null 2>&1; then command -v node; return; fi
  # 3. the newest nvm-installed node, since that is the common case this works around
  local candidate
  candidate="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true)"
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then echo "$candidate"; return; fi
  echo "" ; return
}

NODE="$(resolve_node)"
if [ -z "$NODE" ]; then
  echo "serve.sh: could not find node." >&2
  echo "  Set METASKILLS_NODE to its absolute path in $MS/.env  (get it with: command -v node)" >&2
  exit 1
fi

# THE SAME GOTCHA, ONE LEVEL DOWN — and it cost a whole eval run before it was noticed. A Tier-3
# run shells out to the `claude` CLI, which npm/the installer puts in ~/.local/bin or a nvm bin dir;
# a systemd user unit inherits a minimal PATH containing neither. The spawn then fails ENOENT, and
# because the harness records a spawn failure per trial rather than throwing, the run completed in
# 13 seconds and reported "done" with no cost. Resolving it here — the one place that already knows
# how to find things systemd cannot — is what stops that happening again.
#
# BENCH_CLAUDE_BIN is the override the harness already honours (eval-harness.mjs resolveBinary).
resolve_claude() {
  if [ -n "${BENCH_CLAUDE_BIN:-}" ] && [ -x "${BENCH_CLAUDE_BIN}" ]; then echo "$BENCH_CLAUDE_BIN"; return; fi
  if command -v claude >/dev/null 2>&1; then command -v claude; return; fi
  local c
  for c in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" "$HOME/bin/claude"; do
    if [ -x "$c" ]; then echo "$c"; return; fi
  done
  c="$(ls -d "$HOME"/.nvm/versions/node/*/bin/claude 2>/dev/null | sort -V | tail -1 || true)"
  if [ -n "$c" ] && [ -x "$c" ]; then echo "$c"; return; fi
  echo ""; return
}

CLAUDE="$(resolve_claude)"
if [ -n "$CLAUDE" ]; then
  export BENCH_CLAUDE_BIN="$CLAUDE"
  # Its directory goes on PATH too: the CLI shells out to helpers of its own, and a bare exec path
  # with an empty PATH around it is the next ENOENT waiting to happen.
  export PATH="$(dirname "$CLAUDE"):${PATH:-/usr/local/bin:/usr/bin:/bin}"
else
  # NOT fatal: the server does far more than Tier-3 runs, and refusing to start would trade a
  # broken feature for a broken app. It is loud, and /api/health reports it, so it cannot be
  # discovered only by paying for a run that then does nothing.
  echo "serve.sh: WARNING — could not find the 'claude' CLI. Tier-3 evaluation runs will fail to" >&2
  echo "  spawn (ENOENT). Set BENCH_CLAUDE_BIN to its absolute path in $MS/.env" >&2
  echo "  (get it with: command -v claude)" >&2
fi

# Auto-reload, scoped deliberately to SERVER-side code. A bare `node --watch` also reacts to writes
# under state/ (sessions, candidates, logs) — which this server makes constantly — and would restart
# itself in a loop. It must also NOT watch web/app or web/dist: cli.mjs rebuilds the frontend into
# web/dist on start, and watching that would restart node mid-build. Frontend iteration has its own
# HMR dev server (`npm run ms:ui:dev`); this watch is for the Node server only.
WATCH_ARGS=()
if [ "${METASKILLS_WATCH:-0}" = "1" ]; then
  WATCH_ARGS=(--watch-path="$MS/lib" --watch-path="$MS/web/routes" --watch-path="$MS/cli.mjs")
  # web/*.mjs is the top-level server code (server, router, sse, static, …). The glob deliberately
  # matches only that level, so web/app/ and web/dist/ — which cli.mjs rebuilds on start — are never
  # watched and can't restart node mid-build.
  for f in "$MS"/web/*.mjs; do WATCH_ARGS+=(--watch-path="$f"); done
  echo "serve.sh: auto-reload ON (watching lib/, web/*.mjs, web/routes/, cli.mjs)" >&2
fi

# The frontend (web/dist, a gitignored artifact) is kept current by cli.mjs's `serve` verb itself
# — it installs deps on a fresh checkout and rebuilds when app source is newer than the bundle, so
# there is nothing to build here. See web/ensure-built.mjs. Best-effort there too: a failed build
# never stops the server, it just serves the previous build or the build-me page.
exec "$NODE" "${WATCH_ARGS[@]}" "$MS/cli.mjs" serve
