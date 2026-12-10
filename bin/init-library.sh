#!/usr/bin/env bash
# init-library.sh — create an empty skill library at <meta-skills>/library (or at $1) and make it a
# git repo, since approving a skill commits it there. Refuses to touch a folder that already exists.
set -euo pipefail

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${1:-$APP/library}"

if [ -e "$DEST" ]; then
  echo "init-library: $DEST already exists, leaving it alone." >&2
  exit 0
fi

mkdir -p "$DEST"
cp -R "$APP/templates/library/." "$DEST/"
git -C "$DEST" init -q -b main
git -C "$DEST" add -A
git -C "$DEST" -c user.name="${GIT_AUTHOR_NAME:-meta-skills}" -c user.email="${GIT_AUTHOR_EMAIL:-meta-skills@localhost}" \
  commit -q -m "Empty skill library"
echo "init-library: created $DEST"
