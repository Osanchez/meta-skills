#!/bin/sh
# Container entrypoint. Runs as root ONLY to drop privileges, then becomes the app (exec: the node
# process is PID 1 and runs as METASKILLS_UID, so a different uid, such as the Tier-3 agent uid, cannot
# read its /proc/<pid>/environ or /maps).
#
# Compose (docker override) starts us as root with every capability dropped except SETUID, SETGID and
# SETPCAP. setpriv keeps SETUID/SETGID in the app process (inheritable + ambient + bounding) and nothing
# else: the app needs them only to start agent commands as another uid (bench/agent/sandbox.mjs). The
# agent's own commands get no capabilities at all (--inh-caps=-all --ambient-caps=-all --no-new-privs).
#
# Without root (podman keep-id, or a plain `docker run --user`), there is nothing to drop: just start the app.
umask 077

if [ "$(id -u)" != "0" ]; then
  exec node cli.mjs serve "$@"
fi

uid="${METASKILLS_UID:-1000}"
gid="${METASKILLS_GID:-1000}"

# HOME must be writable by the app uid. The entrypoint has no CAP_CHOWN (and, without CAP_DAC_OVERRIDE,
# cannot write inside the uid-owned checkout), so the directory is made by the dropped process itself:
# compose points HOME at <checkout>/state/home, which the app uid owns. Mode 0700.
# shellcheck disable=SC2016
exec setpriv --reuid="$uid" --regid="$gid" --clear-groups \
  --inh-caps=-all,+setuid,+setgid --ambient-caps=+setuid,+setgid --bounding-set=-all,+setuid,+setgid \
  sh -c 'umask 077; [ -n "$HOME" ] && mkdir -p -m 700 "$HOME" 2>/dev/null; exec node cli.mjs serve "$@"' sh "$@"
