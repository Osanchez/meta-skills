#!/bin/bash
# metaskills.sh — run the meta-skills command center (web UI + API) in one container.
#
# Wraps docker-compose.yaml in this directory. Per-machine settings (GH_TOKEN,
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
#   ./metaskills.sh doctor      preflight: podman, .env present, port free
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
COMPOSE="${COMPOSE:-podman-compose}"
ENGINE="${ENGINE:-podman}"
ENV_FILE="${SCRIPT_DIR}/../.env"
PORT="${METASKILLS_PORT:-8095}"
DYNAMODB_PORT="${DYNAMODB_PORT:-8000}"

compose() {
  # --in-pod false: podman-compose 1.6.0 defaults to wrapping every service in a pod, which
  # conflicts outright with userns_mode: keep-id in docker-compose.yaml ("--userns and --pod
  # cannot be set together") — discovered the hard way verifying this script. keep-id is what
  # makes the approve action's git writes land owned by YOU instead of a mapped stranger uid,
  # so this flag isn't optional.
  (cd "$SCRIPT_DIR" && "$COMPOSE" --in-pod false -p "$PROJECT" -f "$COMPOSE_FILE" "$@")
}

db_compose() {
  (cd "$SCRIPT_DIR" && "$COMPOSE" --in-pod false -p "$DB_PROJECT" -f "$DB_COMPOSE_FILE" "$@")
}

cmd_doctor() {
  echo "engine: $ENGINE"
  command -v "$ENGINE" >/dev/null 2>&1 && echo "  ✓ $ENGINE found" || echo "  ✗ $ENGINE not found on PATH"
  command -v "$COMPOSE" >/dev/null 2>&1 && echo "  ✓ $COMPOSE found" || echo "  ✗ $COMPOSE not found on PATH"

  if [[ -f "$ENV_FILE" ]]; then
    echo "  ✓ ${ENV_FILE} exists"
  else
    echo "  ⚠ ${ENV_FILE} missing — cp ../.env.example ../.env (authoring/delivery stay disabled without it)"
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
