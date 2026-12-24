# Meta-Skills Command Center — container image.
#
# The image holds the runtime only. The application code arrives through a bind mount at run time
# (see docker-compose.yaml), so editing code needs a container restart, never a rebuild.
#
# git: approving a skill creates a branch, commits and pushes in the library repo.
# Python + requests: the integrations/ clients that open the PR and read Jira/GitHub.
# Node 24: node:sqlite, the default session store. Installed from the official nodejs.org tarball
#   (exact pin, SHASUMS256 verified, no third-party apt repo or key).
# util-linux: setpriv, used to run Tier-3 agent commands as an unprivileged user when the uid sandbox is on.
FROM ubuntu:24.04

ARG NODE_VERSION=24.24.0
# Set by BuildKit to the platform being built (amd64, arm64); other builders fall back to dpkg below.
ARG TARGETARCH

RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-requests ca-certificates curl xz-utils bash util-linux \
 && rm -rf /var/lib/apt/lists/*

# Node 24 LTS (Krypton): download the tarball and SHASUMS256.txt, verify, extract to /usr/local.
RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) node_arch=x64 ;; \
      arm64) node_arch=arm64 ;; \
      *) echo "unsupported architecture: $arch (amd64 or arm64 only)" >&2; exit 1 ;; \
    esac; \
    base="https://nodejs.org/dist/v${NODE_VERSION}"; \
    tarball="node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
    cd /tmp; \
    curl -fsSLO "${base}/${tarball}"; \
    curl -fsSLO "${base}/SHASUMS256.txt"; \
    grep " ${tarball}\$" SHASUMS256.txt | sha256sum -c -; \
    tar -xJf "${tarball}" -C /usr/local --strip-components=1 --no-same-owner; \
    rm -f "${tarball}" SHASUMS256.txt; \
    node --version

# The entrypoint is copied INTO the image (root-owned, not writable by the app uid) rather than read from
# the bind-mounted checkout: it runs as root, and a script in a mount the app uid can edit would be a
# way back to root. Changing it needs one rebuild; the application code still needs only a restart.
# It drops to METASKILLS_UID with setpriv (numeric ids need no passwd entry, so no user is created; the
# Tier-3 agent uid 2000 is also numeric only), then runs `node cli.mjs serve` relative to working_dir.
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/metaskills-entrypoint

EXPOSE 8095

ENTRYPOINT ["/usr/local/bin/metaskills-entrypoint"]
