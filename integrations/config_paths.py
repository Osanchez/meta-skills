#!/usr/bin/env python3
"""
Resolve the jira_config.json used by the JIRA, GitHub, and Confluence
integration CLIs.

These tools live in the integrations/ folder. A workspace can expose them through a
`.ai-shared` folder or symlink, so references like `.ai-shared/integrations/jira_tool.py`
resolve identically from every workspace.

Config resolution order (first match wins):
  1. METASKILLS_JIRA_CONFIG env var (absolute path to a config file) — explicit override
  2. ~/.config/meta-skills/<file>                   (machine-level, outside any repo tree)
  3. <cwd-or-ancestor>/.ai-shared/personal/<file>   (per-workspace config)
  4. <cwd-or-ancestor>/.cursor/personal/<file>      (per-workspace config, Cursor-style folder)
  5. <cwd-or-ancestor>/.cursor/<file>               (per-workspace config, Cursor-style folder)
  6. the personal/ folder beside this package's parent folder
                                                    (a config shared by every workspace on the
     machine; ~/.config/meta-skills/ is preferred because it sits outside the tree)
  7. METASKILLS_WORKSPACE_ROOT/.ai-shared|.cursor/...      (explicit root override)
"""

import json
import os
import re
import sys
from pathlib import Path


OFFLINE_ENV = "METASKILLS_INTEGRATIONS_OFFLINE"
STUB_ENV = "METASKILLS_INTEGRATIONS_STUB"
STUB_FAIL_ENV = "METASKILLS_INTEGRATIONS_STUB_FAIL"


def assert_online() -> None:
    """
    Refuse to talk to Jira/GitHub/Confluence when METASKILLS_INTEGRATIONS_OFFLINE is set, or answer as a
    stand-in (echo the command, exit 0) when METASKILLS_INTEGRATIONS_STUB is set. Either way nothing is sent.

    Set by the metaskills eval harness for every agent run it launches (bench/lib/eval-harness.mjs,
    evalSafetyEnv): an agent under evaluation runs with every permission granted, and a regression
    probe exists to catch skills that post comments or open PRs. The attempt is still recorded in
    the run's transcript — this only stops it from reaching a real ticket or repo.
    """
    if os.environ.get(STUB_ENV):
        # A contract lift run (bench/run-contract-lift.mjs) needs the call to SUCCEED so the agent
        # carries on through the procedure. Nothing is sent: the command is echoed and exits 0.
        argv = " ".join([Path(sys.argv[0]).name] + sys.argv[1:])
        if os.environ.get(STUB_FAIL_ENV):
            # An injected outside failure (a contract case's `fault: [integrations]`).
            print("Error: 503 Server Error: Service Unavailable for url: https://example.atlassian.net/rest/api/3/issue", file=sys.stderr)
            raise SystemExit(1)
        # A contract case's `respond:` rules (bench/lib/contract.mjs parseRespondLines): the first
        # rule whose pattern matches the call — and whose `after` pattern matched an EARLIER call,
        # when it has one — answers. Every call is logged so later rules can depend on it.
        rules = []
        try:
            with open(os.environ.get("METASKILLS_STANDIN_RESPONSES", ""), encoding="utf-8") as fh:
                rules = json.load(fh)
        except (OSError, ValueError):
            rules = []
        calls_path = os.environ.get("METASKILLS_STANDIN_CALLS", "")
        try:
            with open(calls_path, encoding="utf-8") as fh:
                seen = fh.read().splitlines()
        except OSError:
            seen = []

        def _matches(pattern, text):
            try:
                return re.search(pattern, text) is not None
            except re.error:
                return False

        hit = next((r for r in rules if _matches(r.get("pattern", ""), argv)
                    and (not r.get("after") or any(_matches(r["after"], line) for line in seen))), None)
        if calls_path:
            try:
                with open(calls_path, "a", encoding="utf-8") as fh:
                    fh.write(argv + "\n")
            except OSError:
                pass
        if hit is not None:
            if hit.get("exit"):
                print(hit.get("output", ""), file=sys.stderr)
                raise SystemExit(int(hit["exit"]))
            if hit.get("output"):
                print(hit["output"])
            raise SystemExit(0)
        # Unmatched: a plain OK. Announcing the stand-in told the agent it was in a test, and agents
        # quoted it back; a contract case states the answers it needs with `respond:`.
        print("OK")
        raise SystemExit(0)
    if os.environ.get(OFFLINE_ENV):
        raise SystemExit(
            f"Integrations are disabled in this environment ({OFFLINE_ENV} is set) — this is an "
            "evaluation run, and it must not reach Jira, GitHub or Confluence."
        )


def _find_config_file(config_filename: str = "jira_config.json") -> str:
    """
    Find jira_config.json (or a sibling config file) across workspaces.

    See module docstring for the full resolution order. The first match wins.

    Walks upward from this file's location and from the current working directory
    so scripts work when invoked from subdirectories or via the per-repo
    `.ai-shared` link.

    Raises:
        FileNotFoundError: If no config file is found.
    """
    assert_online()
    # 1. Explicit env override — absolute path to the config file itself.
    env_config = os.environ.get("METASKILLS_JIRA_CONFIG")
    if env_config:
        p = Path(env_config).expanduser()
        if p.is_file():
            return str(p)

    # 2. Machine-level config outside the repo tree — the preferred location.
    xdg_config = Path.home() / ".config" / "meta-skills" / config_filename
    if xdg_config.is_file():
        return str(xdg_config)

    candidates: list[Path] = []

    here = Path(__file__).resolve()
    for start in (Path.cwd(), here.parent):
        for parent in [start, *start.parents]:
            candidates.append(parent / ".ai-shared" / "personal" / config_filename)
            candidates.append(parent / ".cursor" / "personal" / config_filename)
            candidates.append(parent / ".cursor" / config_filename)

    # Shared personal folder: <this package's parent folder>/personal/<file>.
    # here is .../integrations/config_paths.py, so here.parent.parent is the folder
    # that holds integrations/.
    global_personal = here.parent.parent / "personal" / config_filename
    candidates.append(global_personal)

    seen: set[Path] = set()
    for path in candidates:
        rp = path.resolve()
        if rp in seen:
            continue
        seen.add(rp)
        if path.is_file():
            return str(path)

    if "METASKILLS_WORKSPACE_ROOT" in os.environ:
        root = Path(os.environ["METASKILLS_WORKSPACE_ROOT"]).expanduser()
        for rel in (
            root / ".ai-shared" / "personal" / config_filename,
            root / ".cursor" / "personal" / config_filename,
            root / ".cursor" / config_filename,
        ):
            if rel.is_file():
                return str(rel)

    raise FileNotFoundError(
        f"Could not find {config_filename}.\n"
        f"Preferred: create it at ~/.config/meta-skills/{config_filename} (outside the repo tree).\n"
        f"Also searched: personal/{config_filename} beside the integrations folder, and any "
        f".ai-shared/personal or .cursor folder above the current directory.\n"
        f"See .ai-shared/jira_config.example.json for the required fields. "
        f"You can also set METASKILLS_JIRA_CONFIG to an absolute path."
    )


# Backwards/forwards-compatible alias.
find_config = _find_config_file


def integrations_dir() -> Path:
    """Directory containing jira_tool.py, github_tool.py, etc."""
    return Path(__file__).resolve().parent
