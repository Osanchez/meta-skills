# Meta-Skills Command Center — container image.
#
# The image is Node + git + Python only. The application code arrives through a bind mount at run
# time (see docker-compose.yaml), so editing code needs a container restart, never a rebuild.
#
# git: approving a skill creates a branch, commits and pushes in the library repo.
# Python + requests: the integrations/ clients that open the PR and read Jira/GitHub.
# Node 24: node:sqlite, the default session store.
FROM docker.io/library/node:24-alpine

RUN apk add --no-cache git python3 py3-requests ca-certificates bash

WORKDIR /app
EXPOSE 8095

ENTRYPOINT ["node", "/app/cli.mjs", "serve"]
