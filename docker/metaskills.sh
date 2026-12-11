#!/bin/bash
# metaskills.sh — run the meta-skills command center (web UI + API) in one container.
#
# Wraps docker-compose.yaml plus the per-engine override (docker-compose.<engine>.yaml).
# Engine: ENGINE=docker|podman; unset means podman if installed, else docker. Per-machine settings (GH_TOKEN,
# METASKILLS_PORT) come from ../.env — copy ../.env.example first.
#
# Usage:
#   ./metaskills.sh up          build (if needed) and start; prints the URL
#   ./metaskills.sh down        stop and remove the container
#   ./metaskills.sh status      container state + /api/health
#   ./metaskills.sh logs [-f]   container logs (tail 60 by default)
#   ./metaskills.sh restart     restart without rebuilding
#   ./metaskills.sh rebuild     force image rebuild (--no-cache) and recreate
#   ./metaskills.sh open        open the UI in a browser
#   ./metaskills.sh config      rendered compose config
#   ./metaskills.sh doctor      preflight: engine, .env, ANTHROPIC_API_KEY set/unset, port free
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
ENV_FILE="$(cd "$SCRIPT_DIR/.." && pwd)/.env"
PORT="${METASKILLS_PORT:-8095}"
DYNAMODB_PORT="${DYNAMODB_PORT:-8000}"

# podman-compose 1.6.0 wraps every service in a pod by default, which conflicts with
# userns_mode: keep-id ("--userns and --pod cannot be set together"), so it needs --in-pod false.
# `docker compose` and the `podman compose` wrapper do not take that flag.
# ../.env is passed with --env-file so compose interpolates ${METASKILLS_APP_DIR} etc. in the YAML
# (env_file: in the YAML only sets the container's environment). Values are never printed.
# Optional repos mount: added only when METASKILLS_REPOS_DIR is set in the shell or in .env.
compose() {
  local extra=() files=(-f "$COMPOSE_FILE" -f "$OVERRIDE_FILE")
  [[ "${COMPOSE_CMD[0]}" == "podman-compose" ]] && extra=(--in-pod false)
  if [[ -f "$ENV_FILE" ]]; then extra+=(--env-file "$ENV_FILE"); fi
  if [[ -n "${METASKILLS_REPOS_DIR:-}" ]] || { [[ -f "$ENV_FILE" ]] && grep -Eq '^[[:space:]]*METASKILLS_REPOS_DIR=[^[:space:]]' "$ENV_FILE"; }; then
    files+=(-f "${SCRIPT_DIR}/docker-compose.repos.yaml")
  fi
  (cd "$SCRIPT_DIR" && "${COMPOSE_CMD[@]}" "${extra[@]}" -p "$PROJECT" "${files[@]}" "$@")
}

db_compose() {
  local extra=()
  [[ "${COMPOSE_CMD[0]}" == "podman-compose" ]] && extra=(--in-pod false)
  (cd "$SCRIPT_DIR" && "${COMPOSE_CMD[@]}" "${extra[@]}" -p "$DB_PROJECT" -f "$DB_COMPOSE_FILE" "$@")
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

  if command -v ss >/dev/null 2>&1 && ss -tln 2>/dev/null | grep -q ":${PORT} "; then
    echo "  ⚠ port ${PORT} already in use — set METASKILLS_PORT to something else"
  else
    echo "  ✓ port ${PORT} free"
  fi
}

cmd_up() {
  compose up -d --build
  echo "meta-skills command center: http://127.0.0.1:${PORT}/"
}

cmd_status() {
  compose ps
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
  down) compose down ;;
  status) cmd_status ;;
  logs) shift; compose logs --tail=60 "$@" ;;
  restart) compose restart ;;
  rebuild) compose build --no-cache && compose up -d ;;
  open) command -v xdg-open >/dev/null 2>&1 && xdg-open "http://127.0.0.1:${PORT}/" || echo "http://127.0.0.1:${PORT}/" ;;
  config) compose config ;;
  doctor) cmd_doctor ;;
  "db:up") db_compose up -d ;;
  "db:down") db_compose down ;;
  "db:status") cmd_db_status ;;
  "db:setup") cmd_db_setup ;;
  help|*)
    sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
    ;;
esac
