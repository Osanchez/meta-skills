# Meta-Skills Command Center — container image.
#
# The image holds the runtime only. The application code arrives through a bind mount at run time
# (see docker-compose.yaml), so editing code needs a container restart, never a rebuild.
#
# git: approving a skill creates a branch, commits and pushes in the library repo.
# Python + requests: the integrations/ clients that open the PR and read Jira/GitHub.
# Node 24: node:sqlite, the default session store. Installed from the official nodejs.org tarball
#   (exact pin, SHASUMS256 verified, no third-party apt repo or key).
# Claude Code CLI: Tier-3 only. Method: `npm install -g @anthropic-ai/claude-code@<version>`, the
#   npm install documented at https://code.claude.com/docs/en/setup ("Install with npm"). Chosen
#   over the native installer because it takes an exact version, is a plain registry install, and
#   with the /usr/local prefix puts `claude` on PATH at /usr/local/bin for any runtime uid (the
#   native installer writes under the installing user's $HOME, which a non-root uid cannot read).
#   2.1.332 is the registry "stable" dist-tag as of 2026-12-11.
FROM ubuntu:24.04

ARG NODE_VERSION=24.24.0
ARG CLAUDE_CODE_VERSION=2.1.332

RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-requests ca-certificates curl xz-utils bash \
 && rm -rf /var/lib/apt/lists/*

# Node 24 LTS (Krypton): download the tarball and SHASUMS256.txt, verify, extract to /usr/local.
RUN set -eux; \
    base="https://nodejs.org/dist/v${NODE_VERSION}"; \
    tarball="node-v${NODE_VERSION}-linux-x64.tar.xz"; \
    cd /tmp; \
    curl -fsSLO "${base}/${tarball}"; \
    curl -fsSLO "${base}/SHASUMS256.txt"; \
    grep " ${tarball}\$" SHASUMS256.txt | sha256sum -c -; \
    tar -xJf "${tarball}" -C /usr/local --strip-components=1 --no-same-owner; \
    rm -f "${tarball}" SHASUMS256.txt; \
    node --version

RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && claude --version

# Working directory comes from compose (working_dir: ${METASKILLS_APP_DIR}), so the entrypoint is relative.
EXPOSE 8095

ENTRYPOINT ["node", "cli.mjs", "serve"]
