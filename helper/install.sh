#!/bin/bash
# install.sh — install the helper that lets the containerised hub use Claude Code or Codex on this Mac.
#
#   bash helper/install.sh                  install or update; does not start it
#   bash helper/install.sh --rotate-token   replace the token (then: docker/metaskills.sh up)
#   bash helper/install.sh --uninstall      stop it and remove its files
#
# Nothing starts at login: docker/metaskills.sh starts and stops the helper through `helperctl`.
#
#   METASKILLS_HELPER_DIR    install folder, a full path (the tests use it)
#   METASKILLS_CLAUDE_BIN    full path of claude, when it is not the one on PATH
#   METASKILLS_CODEX_BIN     full path of codex, likewise
set -euo pipefail
umask 077

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/metaskills-helper.mjs"
fail() { echo "install.sh: $*" >&2; exit 1; }

if [[ -n "${METASKILLS_HELPER_DIR:-}" ]]; then
  DIR="$METASKILLS_HELPER_DIR"
else
  [[ "$(uname -s)" == Darwin ]] || fail "the helper is for macOS"
  DIR="${HOME:?}/Library/Application Support/MetaSkillsHelper"
fi
[[ "$DIR" == /?* ]] || fail "METASKILLS_HELPER_DIR must be a full path"
CTL="$DIR/helperctl"

# helperctl holds the path of the Node.js it was installed with. When that one has moved, use the one on PATH.
stop_installed() {
  [[ -f "$DIR/metaskills-helper.mjs" ]] || return 0
  if [[ -x "$CTL" ]] && "$CTL" stop; then return 0; fi
  local node
  node="$(command -v node)" || return 1
  /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin "$node" "$DIR/metaskills-helper.mjs" stop
}

# Only names the helper creates, so a wrong METASKILLS_HELPER_DIR cannot take other files with it.
uninstall() {
  [[ -d "$DIR" ]] || { echo "the helper is not installed"; return 0; }
  stop_installed || fail "the helper did not stop; nothing was removed"
  local name
  for name in metaskills-helper.mjs helperctl config.json helper.env helper.pid helper.log helper.log.1 runs.json; do
    rm -f "$DIR/$name"
  done
  if [[ -f "$DIR/runs/.metaskills-runs" && ! -L "$DIR/runs" ]]; then rm -rf "$DIR/runs"; fi
  rmdir "$DIR" 2>/dev/null || echo "kept $DIR: it holds files that are not the helper's"
  echo "helper removed"
}

# find_program <name> <override>: the link on PATH, not its target, so program updates keep working.
find_program() {
  local name="$1" given="$2" found
  if [[ -n "$given" ]]; then
    [[ "$given" == /* && -x "$given" && ! -d "$given" ]] || fail "$name: $given is not a program with a full path"
    echo "$given"
    return
  fi
  for found in "$(command -v "$name" 2>/dev/null || true)" "${HOME:-}/.local/bin/$name" "/opt/homebrew/bin/$name" "/usr/local/bin/$name"; do
    if [[ "$found" == /* && -x "$found" && ! -d "$found" ]]; then echo "$found"; return; fi
  done
}

install_helper() {
  local node claude codex
  command -v node >/dev/null 2>&1 || fail "Node.js is not on PATH"
  node="$(node -p 'Number(process.versions.node.split(".")[0]) >= 22 ? require("fs").realpathSync(process.execPath) : ""')"
  [[ -n "$node" ]] || fail "Node.js 22 or newer is needed"
  claude="$(find_program claude "${METASKILLS_CLAUDE_BIN:-}")"
  codex="$(find_program codex "${METASKILLS_CODEX_BIN:-}")"

  mkdir -p "$DIR/runs"
  chmod 700 "$DIR" "$DIR/runs"
  : > "$DIR/runs/.metaskills-runs"
  # An update must not leave the old version running, because `start` would then keep it.
  stop_installed || fail "the running helper did not stop; nothing was changed"

  # Copied, then renamed into place: the helper never runs from the checkout.
  cp "$SRC" "$DIR/metaskills-helper.mjs.new"
  chmod 600 "$DIR/metaskills-helper.mjs.new"
  mv -f "$DIR/metaskills-helper.mjs.new" "$DIR/metaskills-helper.mjs"
  {
    echo '#!/bin/bash'
    echo '# Written by helper/install.sh. Usage: helperctl start|stop|status|rotate-token'
    printf 'NODE=%q\n' "$node"
    echo 'DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"'
    echo 'case "${1:-}" in'
    echo '  start|stop|status|rotate-token) ;;'
    echo '  *) echo "usage: helperctl start|stop|status|rotate-token" >&2; exit 2 ;;'
    echo 'esac'
    echo '[[ -x "$NODE" ]] || { echo "helperctl: Node.js has moved; run helper/install.sh again" >&2; exit 1; }'
    echo 'exec /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin "$NODE" "$DIR/metaskills-helper.mjs" "$1"'
  } > "$CTL.new"
  chmod 700 "$CTL.new"
  mv -f "$CTL.new" "$CTL"
  "$node" "$DIR/metaskills-helper.mjs" configure "$claude" "$codex"

  echo "helper installed in $DIR"
  echo "  SHA-256      $(shasum -a 256 "$DIR/metaskills-helper.mjs" | cut -d' ' -f1)"
  echo "  Claude Code  ${claude:-not found}"
  echo "  Codex        ${codex:-not found}"
  echo "It is not running. docker/metaskills.sh up starts it together with the hub."
}

case "${1:-}" in
  '') install_helper ;;
  --uninstall) uninstall ;;
  --rotate-token) [[ -x "$CTL" ]] || fail "the helper is not installed"; "$CTL" rotate-token ;;
  *) echo "usage: install.sh [--rotate-token | --uninstall]" >&2; exit 2 ;;
esac
