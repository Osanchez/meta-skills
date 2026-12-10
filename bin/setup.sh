#!/usr/bin/env bash
# setup.sh — one-time setup for a fresh checkout. Safe to re-run: every step skips what is done.
#
#   1. node dependencies (server) and the web UI's dependencies, then a UI build
#   2. an empty skill library at ./library, as its own git repo (skipped if it exists)
#   3. a python venv for the GitHub/Jira/Confluence clients in integrations/ (skipped without python3)
#   4. .env from .env.example (skipped if it exists)
#
# It does NOT install the Claude Code capture hooks. Those apply to every project on the machine,
# so they are a separate, deliberate step: npm run ms:capture:install
set -euo pipefail

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP"

if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null; then
  echo "setup: Node 22.13 or newer is required (node:sqlite). Found: $(node -v 2>/dev/null || echo none)" >&2
  exit 1
fi

echo "== node dependencies"
npm install --no-fund --no-audit
npm --prefix web/app install --no-fund --no-audit
npm --prefix web/app run build

echo "== skill library"
bash bin/init-library.sh

echo "== python venv for integrations/"
if command -v python3 >/dev/null 2>&1; then
  if [ ! -x .venv/bin/python ]; then python3 -m venv .venv; fi
  .venv/bin/python -m pip install -q -r integrations/requirements.txt || echo "setup: pip install failed; the GitHub/Jira clients will not work until it succeeds" >&2
else
  echo "setup: python3 not found, skipping. Only needed for PR delivery and Jira/GitHub context." >&2
fi

echo "== .env"
if [ ! -f .env ]; then cp .env.example .env; echo "setup: wrote .env (all values blank)"; fi
mkdir -p personal state

cat <<MSG

Done. Next:
  npm start                    # the hub at http://127.0.0.1:8095/
  npm run ms:capture:install   # start recording Claude Code sessions (user-level hooks)

Point the hub at a different skill library or repos in Settings, or set
METASKILLS_LIBRARY_ROOT in .env.
MSG
