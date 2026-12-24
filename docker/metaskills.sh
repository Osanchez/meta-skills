#!/bin/bash
# metaskills.sh — run the meta-skills command center (web UI + API) in one container.
#
# Wraps docker-compose.yaml plus the per-engine override (docker-compose.<engine>.yaml). On macOS it
# also adds docker-compose.orbstack.yaml, then docker-compose.local.yaml if you made one (gitignored).
# Engine: ENGINE=docker|podman; unset means podman if installed, else docker. Per-machine settings (GH_TOKEN,
# METASKILLS_PORT) come from ../.env — copy ../.env.example first.
#
# Usage:
#   ./metaskills.sh up          build (if needed) and start; prints the URL. The image it replaces is
#                               kept as :previous. On macOS it starts the local program helper first
#   ./metaskills.sh down        stop and remove the container (macOS: and stop the helper)
#   ./metaskills.sh status      container state + /api/health
#   ./metaskills.sh logs [-f]   container logs (tail 60 by default)
#   ./metaskills.sh restart     restart without rebuilding
#   ./metaskills.sh rebuild     force image rebuild (--no-cache) and recreate
#   ./metaskills.sh open        open the UI in a browser
#   ./metaskills.sh config      rendered compose config (values from env files are left out)
#   ./metaskills.sh doctor      preflight: engine, .env, folders, ANTHROPIC_API_KEY set/unset, port free
#   ./metaskills.sh db:up       start DynamoDB Local (docker-compose.dynamodb.yaml)
#   ./metaskills.sh db:down     stop it
#   ./metaskills.sh db:status   verify from the HOST — the image has no shell for an in-container healthcheck
#   ./metaskills.sh db:setup    create the DynamoDB table (idempotent) — needs METASKILLS_STORAGE_BACKEND=dynamodb
#   ./metaskills.sh help
#
# The systemd unit (../metaskills.service) is the simpler alternative if you don't need
# container isolation — see README.md for both paths.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yaml"
DB_COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.dynamodb.yaml"
PROJECT="metaskills-hub"
DB_PROJECT="metaskills-db"
# Engine: ENGINE env wins; otherwise podman if present, else docker.
if [[ -z "${ENGINE:-}" ]]; then
  if command -v podman >/dev/null 2>&1; then ENGINE=podman; else ENGINE=docker; fi
fi
case "$ENGINE" in
  docker) COMPOSE_CMD=(docker compose) ;;
  podman)
    if command -v podman-compose >/dev/null 2>&1; then COMPOSE_CMD=(podman-compose); else COMPOSE_CMD=(podman compose); fi ;;
  *) echo "unknown ENGINE '$ENGINE' (use docker or podman)" >&2; exit 2 ;;
esac
# COMPOSE env, if set, replaces the command (word-split on purpose).
if [[ -n "${COMPOSE:-}" ]]; then read -r -a COMPOSE_CMD <<<"$COMPOSE"; fi
OVERRIDE_FILE="${SCRIPT_DIR}/docker-compose.${ENGINE}.yaml"
CHECKOUT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${CHECKOUT}/.env"
MACOS=0
if [[ "$(uname -s)" == "Darwin" ]]; then MACOS=1; fi
# Installed by helper/install.sh; verbs: start, stop, status.
HELPER_CTL="${HOME:-}/Library/Application Support/MetaSkillsHelper/helperctl"

# Prints one setting the way compose resolves it: the shell first, then ../.env (last line wins).
# Only for the non-secret settings below.
setting() {
  if [[ -n "${!1+x}" ]]; then printf '%s' "${!1}"; return 0; fi
  [[ -f "$ENV_FILE" ]] || return 0
  sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 \
    | sed -E -e 's/\r$//' -e "s/^\"([^\"]*)\".*/\1/;t" -e "s/^'([^']*)'.*/\1/;t" -e 's/(^|[[:space:]]+)#.*$//' -e 's/[[:space:]]+$//'
}

PORT="$(setting METASKILLS_PORT)"
PORT="${PORT:-8095}"
DYNAMODB_PORT="${DYNAMODB_PORT:-8000}"

# podman-compose 1.6.0 wraps every service in a pod by default, which conflicts with
# userns_mode: keep-id ("--userns and --pod cannot be set together"), so it needs --in-pod false.
# `docker compose` and the `podman compose` wrapper do not take that flag.
# ../.env is passed with --env-file so compose interpolates ${METASKILLS_APP_DIR} etc. in the YAML
# (env_file: in the YAML only sets the container's environment). Values are never printed.
# Optional repos mount (read-write): added only when METASKILLS_REPOS_DIR is set in the shell or in .env.
# On macOS docker-compose.orbstack.yaml mounts that folder instead, read-only.
# ${extra[@]+...}: bash 3.2 (macOS) treats expanding an empty array as an unset variable under set -u.
compose() {
  local extra=() files=(-f "$COMPOSE_FILE" -f "$OVERRIDE_FILE")
  if [[ "$MACOS" == 1 ]]; then require_mac_settings; fi
  [[ "${COMPOSE_CMD[0]}" == "podman-compose" ]] && extra=(--in-pod false)
  if [[ -f "$ENV_FILE" ]]; then extra+=(--env-file "$ENV_FILE"); fi
  if [[ "$MACOS" == 1 ]]; then
    files+=(-f "${SCRIPT_DIR}/docker-compose.orbstack.yaml")
    if [[ -f "${SCRIPT_DIR}/docker-compose.local.yaml" ]]; then files+=(-f "${SCRIPT_DIR}/docker-compose.local.yaml"); fi
  elif [[ -n "${METASKILLS_REPOS_DIR:-}" ]] || { [[ -f "$ENV_FILE" ]] && grep -Eq '^[[:space:]]*METASKILLS_REPOS_DIR=[^[:space:]]' "$ENV_FILE"; }; then
    files+=(-f "${SCRIPT_DIR}/docker-compose.repos.yaml")
  fi
  (cd "$SCRIPT_DIR" && "${COMPOSE_CMD[@]}" ${extra[@]+"${extra[@]}"} -p "$PROJECT" "${files[@]}" "$@")
}

# macOS: what is wrong with the folder settings, one line each; nothing when they are fine.
mac_settings_problems() {
  local key value
  if [[ ! -f "$ENV_FILE" ]]; then echo "${ENV_FILE} is missing: cp .env.example .env"; fi
  for key in METASKILLS_APP_DIR METASKILLS_REPOS_DIR METASKILLS_LIBRARY_DIR; do
    value="$(setting "$key")"
    if [[ -z "$value" ]]; then echo "$key is not set: put its full path in ${ENV_FILE}"
    elif [[ "$value" != /* ]]; then echo "$key must be a full path, starting with / (~ is not expanded)"
    elif [[ ! -d "$value" ]]; then echo "$key is not a folder: $value"
    elif [[ "$key" == METASKILLS_APP_DIR && ! "$value" -ef "$CHECKOUT" ]]; then echo "$key must be this checkout: $CHECKOUT"
    fi
  done
}

require_mac_settings() {
  local problems
  problems="$(mac_settings_problems)"
  if [[ -n "$problems" ]]; then printf '%s\n' "$problems" >&2; exit 1; fi
}

# The folders the merged compose config mounts from the Mac, one per line: ro or rw, a tab, the path.
# The config holds env file values, so it only ever goes into the pipe.
bind_sources() {
  compose config --format json | awk '
    /^ *"type": /                { bind = /"bind"/; path = ""; mode = "rw" }
    bind && /^ *"source": "/     { path = $0; sub(/^ *"source": "/, "", path); sub(/",?$/, "", path) }
    bind && /\\u00/              { gsub(/\\u0026/, "\\&", path); gsub(/\\u003c/, "<", path); gsub(/\\u003e/, ">", path) }
    bind && /^ *"read_only": true/ { mode = "ro" }
    bind && /^ *},?$/            { print mode "\t" path; bind = 0 }'
}

# macOS: mounts that would let the container choose what gets mounted at the next start, one line each.
# Docker follows links in a source, so a source must not be a link, nor sit where the container can write.
mac_mount_problems() {
  local sources mode src path dir writable=()
  if ! sources="$(bind_sources)" || [[ -z "$sources" ]]; then
    echo "the folder mounts could not be read from the compose config, so they could not be checked"
    return 0
  fi
  while IFS=$'\t' read -r mode src; do
    if [[ "$mode" == rw ]]; then writable+=("$src"); fi
  done <<<"$sources"
  while IFS=$'\t' read -r mode src; do
    if [[ "$src" == *\\* ]]; then echo "this mounted path has characters that cannot be checked: $src"; continue; fi
    path="${src%/}"
    while [[ -n "$path" ]]; do
      if [[ -L "$path" ]]; then echo "$path is a symbolic link: mount the real folder instead"; break; fi
      [[ "$path" == "$CHECKOUT"/* ]] || break
      path="${path%/*}"
    done
    # By file identity (-ef) too, so another spelling of the same folder still matches.
    path="$(cd -P "$src" 2>/dev/null && /bin/pwd -P || printf '%s' "$src")"
    while [[ "$path" == /?* ]]; do
      path="${path%/*}"
      for dir in ${writable[@]+"${writable[@]}"}; do
        if [[ "$path" == "$dir" || "${path:-/}" -ef "$dir" ]]; then echo "$src is inside $dir, which the hub can change: choose separate folders"; fi
      done
    done
  done <<<"$sources"
}

# Checks the mounts, then makes the folders. The checkout is mounted read-only, so every folder mounted
# on top of it has to exist already.
prepare_mac_mounts() {
  local problems
  problems="$(mac_mount_problems)"
  if [[ -n "$problems" ]]; then printf 'refusing to start:\n%s\n' "$problems" >&2; exit 1; fi
  if [[ -e "$CHECKOUT/state/container" ]]; then
    echo "state/container is no longer used (its contents moved to .container); you can delete it"
  fi
  mkdir -p "$CHECKOUT"/state "$CHECKOUT"/.container/{node_modules,web_node_modules,dist,empty} \
    "$CHECKOUT"/node_modules "$CHECKOUT"/web/app/node_modules "$CHECKOUT"/web/dist
  # Never a bare mkdir: init-library.sh leaves an existing folder alone, so an empty one would stay empty.
  if [[ ! -e "$CHECKOUT/library" ]]; then bash "$CHECKOUT/bin/init-library.sh"; fi
}

# A Mac without Claude Code or Codex has no session folder to mount; an empty one stands in for it.
if [[ "$MACOS" == 1 ]]; then
  if [[ ! -d "${HOME:-}/.claude/projects" ]]; then export METASKILLS_CLAUDE_SESSIONS_SOURCE="$CHECKOUT/.container/empty"; fi
  if [[ ! -d "${HOME:-}/.codex/sessions" ]]; then export METASKILLS_CODEX_SESSIONS_SOURCE="$CHECKOUT/.container/empty"; fi
fi

start_helper() {
  if [[ ! -x "$HELPER_CTL" ]]; then
    echo "local program helper not installed: jobs cannot use Claude Code or Codex. To install it: bash helper/install.sh"
    return 0
  fi
  "$HELPER_CTL" start || echo "⚠ the local program helper did not start; starting the hub without it" >&2
}

db_compose() {
  local extra=()
  [[ "${COMPOSE_CMD[0]}" == "podman-compose" ]] && extra=(--in-pod false)
  (cd "$SCRIPT_DIR" && "${COMPOSE_CMD[@]}" ${extra[@]+"${extra[@]}"} -p "$DB_PROJECT" -f "$DB_COMPOSE_FILE" "$@")
}

port_in_use() {
  if [[ "$MACOS" == 1 ]]; then lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; return; fi
  command -v ss >/dev/null 2>&1 && ss -tln 2>/dev/null | grep -q ":${PORT} "
}

cmd_doctor() {
  echo "engine: $ENGINE"
  command -v "$ENGINE" >/dev/null 2>&1 && echo "  ✓ $ENGINE found" || echo "  ✗ $ENGINE not found on PATH"
  command -v "${COMPOSE_CMD[0]}" >/dev/null 2>&1 && echo "  ✓ ${COMPOSE_CMD[*]} found" || echo "  ✗ ${COMPOSE_CMD[0]} not found on PATH"
  [[ -f "$OVERRIDE_FILE" ]] && echo "  ✓ override $(basename "$OVERRIDE_FILE")" || echo "  ✗ override $OVERRIDE_FILE missing"

  if [[ -f "$ENV_FILE" ]]; then
    echo "  ✓ ${ENV_FILE} exists"
  else
    echo "  ⚠ ${ENV_FILE} missing — cp ../.env.example ../.env (authoring/delivery stay disabled without it)"
  fi

  # Set/unset only, never the value. Checks the shell env and an uncommented, non-empty line in .env.
  if [[ -n "${ANTHROPIC_API_KEY:-}" ]] || { [[ -f "$ENV_FILE" ]] && grep -Eq '^[[:space:]]*ANTHROPIC_API_KEY=[^[:space:]]' "$ENV_FILE"; }; then
    echo "  ✓ ANTHROPIC_API_KEY set"
  else
    echo "  ⚠ ANTHROPIC_API_KEY unset — API authoring is unavailable"
  fi

  if [[ "$MACOS" == 1 ]]; then
    local problems
    problems="$(mac_settings_problems)"
    if [[ -z "$problems" ]]; then echo "  ✓ folders set"; else printf '%s\n' "$problems" | sed 's/^/  ✗ /'; fi
    if [[ -x "$HELPER_CTL" ]]; then echo "  ✓ local program helper installed"
    else echo "  ⚠ local program helper not installed (bash helper/install.sh)"; fi
  fi

  if port_in_use; then
    echo "  ⚠ port ${PORT} already in use — fine if the hub is running; otherwise set METASKILLS_PORT to something else"
  else
    echo "  ✓ port ${PORT} free"
  fi
}

# What an image holds. Not its ID: every build stamps a new one, even when nothing changed.
image_content() { docker image inspect -f '{{json .RootFS}} {{json .Config}}' "$1" 2>/dev/null; }

# Builds the image. When the result differs from the image it replaces, that one is kept as :previous,
# for a rollback; an unchanged build leaves :previous alone. Arguments go to `compose build`.
build_image() {
  if [[ "$ENGINE" != "docker" ]]; then compose build "$@"; return; fi
  local image held before rc=0
  image="$(compose config --images)"
  held="${image%:*}:replaced"
  before="$(image_content "$image" || true)"
  # Docker can drop an image that loses its last tag, so a second tag holds the old one during the build.
  if [[ -n "$before" ]]; then docker tag "$image" "$held"; fi
  compose build "$@" || rc=$?
  if [[ -n "$before" ]]; then
    if [[ "$rc" == 0 && "$(image_content "$image")" != "$before" ]]; then docker tag "$held" "${image%:*}:previous"; fi
    # Removing the last tag of an image in use is refused, so the spare tag moves to the current image first.
    docker tag "$image" "$held"
    docker rmi "$held" >/dev/null
  fi
  return "$rc"
}

# Arguments go to `compose build`.
cmd_up() {
  if [[ "$MACOS" == 1 ]]; then require_mac_settings; prepare_mac_mounts; start_helper; fi
  build_image "$@"
  compose up -d
  echo "meta-skills command center: http://127.0.0.1:${PORT}/"
}

# macOS: recreates the container instead. A plain restart keeps the mounts it was created with, unchecked.
cmd_restart() {
  if [[ "$MACOS" != 1 ]]; then compose restart; return; fi
  require_mac_settings
  prepare_mac_mounts
  compose up -d --no-build --force-recreate
}

cmd_down() {
  local rc=0
  # In a subshell, so bad settings (exit 1) still leave the helper stopped.
  (compose down) || rc=$?
  if [[ "$MACOS" == 1 && -x "$HELPER_CTL" ]]; then "$HELPER_CTL" stop || rc=$?; fi
  return "$rc"
}

# `compose config` prints env file values, API keys and the helper token included, unless told not to.
cmd_config() {
  local help
  help="$("${COMPOSE_CMD[@]}" config --help 2>/dev/null || true)"
  if [[ "$help" != *--no-env-resolution* ]]; then
    echo "config: ${COMPOSE_CMD[*]} has no --no-env-resolution option, so this would print your API keys. Update Docker Compose." >&2
    return 1
  fi
  compose config --no-env-resolution
}

cmd_open() {
  local url="http://127.0.0.1:${PORT}/" opener=xdg-open
  if [[ "$MACOS" == 1 ]]; then opener=open; fi
  command -v "$opener" >/dev/null 2>&1 && "$opener" "$url" || echo "$url"
}

cmd_status() {
  compose ps
  if [[ "$MACOS" == 1 && -x "$HELPER_CTL" ]]; then echo; "$HELPER_CTL" status || true; fi
  echo
  curl -sf -m 3 "http://127.0.0.1:${PORT}/api/health" | python3 -m json.tool 2>/dev/null \
    || echo "health check failed — is it up? (./metaskills.sh up)"
}

cmd_db_status() {
  db_compose ps
  echo
  # No in-container healthcheck (the image has no shell at all) — verify from the host with a
  # real DynamoDB request instead. A well-formed "MissingAuthenticationToken" response means
  # the server is genuinely up and processing requests; anything else means it isn't.
  local response
  response="$(curl -s -m 3 -X POST "http://127.0.0.1:${DYNAMODB_PORT}/" \
    -H 'Content-Type: application/x-amz-json-1.0' \
    -H 'X-Amz-Target: DynamoDB_20120810.ListTables' -d '{}' 2>&1)"
  if [[ "$response" == *MissingAuthenticationToken* ]]; then
    echo "✓ DynamoDB Local is up on 127.0.0.1:${DYNAMODB_PORT}"
  else
    echo "✗ DynamoDB Local not responding as expected: $response"
  fi
}

cmd_db_setup() {
  (cd "$SCRIPT_DIR/../.." && METASKILLS_STORAGE_BACKEND=dynamodb DYNAMODB_ENDPOINT="http://127.0.0.1:${DYNAMODB_PORT}" \
    node "$SCRIPT_DIR/../cli.mjs" db:setup)
}

case "${1:-help}" in
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
  logs) shift; compose logs --tail=60 "$@" ;;
  restart) cmd_restart ;;
  rebuild) cmd_up --no-cache ;;
  open) cmd_open ;;
  config) cmd_config ;;
  doctor) cmd_doctor ;;
  "db:up") db_compose up -d ;;
  "db:down") db_compose down ;;
  "db:status") cmd_db_status ;;
  "db:setup") cmd_db_setup ;;
  help|*)
    sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'
    ;;
esac
