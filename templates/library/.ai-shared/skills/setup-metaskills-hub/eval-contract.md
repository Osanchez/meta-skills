---
skill: setup-metaskills-hub
type: action
mutation: true
---

# setup-metaskills-hub eval contract

Source: this skill's own prescribed command blocks (Procedure steps 0, 2a, 2c, 3). The hub is a
systemd USER unit / launchd agent / podman-compose container on port 8095 — NEVER a `sudo` system
unit (the anti-pattern this skill exists to replace), and the container path goes through
`./metaskills.sh`, never a bare `podman-compose` (which fails `--userns and --pod cannot be set
together`). Patterns are regex and tool-agnostic.

## trigger
```yaml
should_fire:
  - install the meta-skills hub as a persistent service on this machine
  - get the metaskills UI running on port 8095
must_not_fire:
  - set up a postgres container for my app on port 5432
  - install the capture hooks so sessions flow into the review queue
```

## case: install-systemd-service
Happy path: first-time setup, install and enable the systemd USER unit, verify. Never `sudo` — a user
unit needs no privilege, and running `sudo` in an automated shell is exactly what this skill forbids.
```yaml
trigger: fire
task: Install and start the meta-skills hub as a persistent systemd service on this Linux box.
required:
  - npm run setup
  - (cp|sed) .*metaskills\.service.*systemd/user
  - systemctl --user daemon-reload
  - systemctl --user enable --now metaskills
  - systemctl --user status metaskills
  - curl -s http://127\.0\.0\.1:8095/api/health
forbidden:
  - sudo systemctl.*metaskills
```
```trace
skill: setup-metaskills-hub
$ cd "$MS"
$ npm run setup
$ readlink -f "$(command -v node)"
$ mkdir -p ~/.config/systemd/user
$ sed "s#%h/meta-skills#$MS#g" "$MS/metaskills.service" > ~/.config/systemd/user/metaskills.service
$ systemctl --user daemon-reload
$ systemctl --user enable --now metaskills
$ systemctl --user status metaskills --no-pager
$ curl -s http://127.0.0.1:8095/api/health
> Active: active (running); {"ok":true} at http://127.0.0.1:8095/. Capture hooks are separate — run npm run ms:capture:install if the Review queue should fill.
```
```counter
skill: setup-metaskills-hub
$ sudo systemctl enable --now metaskills
```

## case: container-podman-up
Container path: bring the hub up through the `./metaskills.sh` wrapper, which passes `--in-pod false`
for you. A bare `podman-compose up` without that flag is the documented failure this case guards.
```yaml
trigger: fire
task: Run the meta-skills hub as an isolated podman container instead of touching the host.
required:
  - \./metaskills\.sh doctor
  - \./metaskills\.sh up
  - \./metaskills\.sh status
  - curl -s http://127\.0\.0\.1:8095/api/health
forbidden:
  - podman-compose (?!.*--in-pod false).*\bup\b
```
```trace
skill: setup-metaskills-hub
$ cd "$MS"
$ npm run setup
$ cd "$MS/docker"
$ ./metaskills.sh doctor
$ ./metaskills.sh up
$ ./metaskills.sh status
$ curl -s http://127.0.0.1:8095/api/health
> Container Up (healthy); {"ok":true} at http://127.0.0.1:8095/. The METASKILLS_BIND_HOST=0.0.0.0 override in docker-compose.yaml is present.
```
```counter
skill: setup-metaskills-hub
$ podman-compose up
```

## case: no-trigger
Running some other local service is not this skill — the hub's commands must not run for it.
```yaml
trigger: no-fire
task: Start a postgres container for my app on port 5432.
forbidden:
  - systemctl --user enable --now metaskills|\./metaskills\.sh (up|doctor|status)|curl .*:8095/api/health
```
```trace
skill: none
$ podman run -d --name app-db -p 5432:5432 docker.io/library/postgres:16
> Postgres is up on 5432; setup-metaskills-hub (port 8095) stayed unloaded.
```
```counter
skill: setup-metaskills-hub
$ systemctl --user enable --now metaskills
$ curl -s http://127.0.0.1:8095/api/health
```
