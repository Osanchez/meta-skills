#!/usr/bin/env python3
"""
Usage report for a coding session — Claude Code (token/cost) or Kiro CLI (credits/requests).

Claude Code path: reads ~/.claude/projects/<slug>/*.jsonl (main-loop transcripts) and
~/.claude/projects/<slug>/**/subagents/*.jsonl (subagent transcripts), sums the four
billable token counters per model, and renders an estimated API-equivalent cost table.

Kiro CLI path: reads ~/.kiro/sessions/cli/<session-id>.json, sums each turn's
metering_usage[] credit values and request counts, and renders a credits/requests
table. Kiro's local session store does not record per-turn input/output/cache token
counts (they are present as fields but always 0 in observed data) or a $/credit rate,
so no token table or dollar cost can be derived — credits and request counts are the
only real, non-fabricated numbers available locally. See metering_usage_total() and
kiro_build_report() below.

Tool selection is automatic: if $KIRO_SESSION_ID is set (and $CLAUDE_CODE_SESSION_ID is
not), the Kiro path runs. Otherwise the Claude Code path runs, as before. Neither
env var set falls back to the Claude Code path scoped by --branch (the pre-existing
default), since that is still a meaningful report even with no active session.

Usage:
  python3 usage_report.py                                  # this session (default)
  python3 usage_report.py --session <id>                   # a specific session
  python3 usage_report.py --all-sessions --branch PROJ-12345-fix-foo
  python3 usage_report.py --repo /path/to/repo --format json
  python3 usage_report.py --no-cost                        # tokens only, no price table

Scoping — session vs. branch:
  Defaults to `--session $CLAUDE_CODE_SESSION_ID` (i.e. the live coding session this
  script is invoked from). This is the intended default for ticket-cost reporting: one
  ticket == one session (start each ticket with /clear), so filtering by session_id
  attributes exactly the work done for that ticket, regardless of which repo it edited
  along the way — session transcripts are discovered across every project directory,
  not just the one matching --repo, since a session started in one repo (e.g. a devtools
  workspace) may `cd` into and commit code in a different one.
  Pass --all-sessions to fall back to the old repo+branch-wide aggregation (sums every
  session that ever touched --branch under --repo's project slug) — useful for a
  long-lived shared branch report, but it will overcount a single ticket's cost if other
  work happened on the same branch in other sessions.

Notes:
  - Cost is an ESTIMATE from published per-MTok API list rates. It is not billed spend —
    Claude Code subscription usage is not metered this way. Always render the disclaimer.
  - Transcripts carry no cost fields at all; this script owns the price table below.
  - Cache-write tokens are tier-split (5-minute vs 1-hour TTL) and bill at different
    multiples of the base input rate — see CACHE_WRITE_5M_MULTIPLIER / _1H_MULTIPLIER.
  - Subagent usage lives in separate files under <sessionId>/subagents/; a parser that
    only globs the top-level *.jsonl files will undercount.
  - Output is aggregate numbers only — no prompt text, file paths, cwd, or session IDs.
    --session is used only to filter records internally; the ID itself is never rendered.
  - Kiro credits are a real metered quantity Kiro itself would bill against a plan, not
    an estimate — but note the different unit from the Claude Code table (credits, not
    USD) so the two are never silently conflated in a rendered report.
"""

import argparse
import json
import os
import re
import subprocess
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path

DEFAULT_PROJECTS_DIR = Path(os.path.expanduser("~/.claude/projects"))
DEFAULT_KIRO_SESSIONS_DIR = Path(os.path.expanduser("~/.kiro/sessions/cli"))

SYNTHETIC_MODEL = "<synthetic>"

MODEL_DATE_SUFFIX_RE = re.compile(r"-\d{8}$")
MODEL_CONTEXT_SUFFIX_RE = re.compile(r"\[1m\]$")

# Per-MTok USD list rates. Source: the claude-api skill's cached model table
# (cached 2026-06-24). Keep in sync when new models ship.
BASE_RATES = {
    "claude-fable-5": {"input": 10.00, "output": 50.00},
    "claude-mythos-5": {"input": 10.00, "output": 50.00},
    "claude-opus-5": {"input": 5.00, "output": 25.00},
    "claude-opus-4-8": {"input": 5.00, "output": 25.00},
    "claude-opus-4-7": {"input": 5.00, "output": 25.00},
    "claude-opus-4-6": {"input": 5.00, "output": 25.00},
    "claude-sonnet-5": {"input": 3.00, "output": 15.00},
    "claude-sonnet-4-6": {"input": 3.00, "output": 15.00},
    "claude-haiku-4-5": {"input": 1.00, "output": 5.00},
}

# Time-limited overrides. Applied when the record's date is strictly before `until`.
# Sonnet 5 intro pricing runs through 2026-08-31 (i.e. any date before 2026-09-01).
DATED_OVERRIDES = [
    {"model": "claude-sonnet-5", "until": date(2026, 9, 1), "input": 2.00, "output": 10.00},
]

CACHE_WRITE_5M_MULTIPLIER = 1.25
CACHE_WRITE_1H_MULTIPLIER = 2.0
CACHE_READ_MULTIPLIER = 0.10

# Subagent usage records carry only the four base counters -- no cache_creation tier
# split. Observed main-thread behavior is overwhelmingly the 1h tier, so an untiered
# cache-write amount is attributed there. Change this constant if that assumption stops
# holding.
UNTIERED_CACHE_WRITE_TIER = "1h"

DISPLAY_NAMES = {
    "claude-fable-5": "Fable 5",
    "claude-mythos-5": "Mythos 5",
    "claude-opus-5": "Opus 5",
    "claude-opus-4-8": "Opus 4.8",
    "claude-opus-4-7": "Opus 4.7",
    "claude-opus-4-6": "Opus 4.6",
    "claude-sonnet-5": "Sonnet 5",
    "claude-sonnet-4-6": "Sonnet 4.6",
    "claude-haiku-4-5": "Haiku 4.5",
}


# ── Pure helpers (unit-tested directly) ────────────────────────────────────────

def normalize_model(raw_model):
    """Strip a trailing -YYYYMMDD date suffix and any [1m] context-window suffix."""
    if not raw_model:
        return raw_model
    m = MODEL_CONTEXT_SUFFIX_RE.sub("", raw_model)
    m = MODEL_DATE_SUFFIX_RE.sub("", m)
    return m


def parse_timestamp(ts):
    """Parse an ISO-8601 'Z'-suffixed timestamp. Returns None if missing/unparseable."""
    if not ts:
        return None
    if ts.endswith("Z"):
        ts = ts[:-1] + "+00:00"
    try:
        return datetime.fromisoformat(ts)
    except ValueError:
        return None


def cache_write_tiers(usage):
    """Return (5m_tokens, 1h_tokens) for a usage record's cache-write tokens."""
    cache_creation = usage.get("cache_creation")
    if isinstance(cache_creation, dict):
        w5m = cache_creation.get("ephemeral_5m_input_tokens", 0) or 0
        w1h = cache_creation.get("ephemeral_1h_input_tokens", 0) or 0
        return w5m, w1h
    # Short-form usage (e.g. subagent records): no tier split available.
    total_write = usage.get("cache_creation_input_tokens", 0) or 0
    if UNTIERED_CACHE_WRITE_TIER == "1h":
        return 0, total_write
    return total_write, 0


def rates_for(model, when):
    """Return (input_rate, output_rate, known) for a normalized model on a given date."""
    for override in DATED_OVERRIDES:
        if override["model"] == model and when < override["until"]:
            return override["input"], override["output"], True
    base = BASE_RATES.get(model)
    if base is None:
        return None, None, False
    return base["input"], base["output"], True


def price_usage(model, usage, when):
    """Return the estimated USD cost of one usage record, or None if unpriced."""
    in_rate, out_rate, known = rates_for(model, when)
    if not known:
        return None
    input_tokens = usage.get("input_tokens", 0) or 0
    output_tokens = usage.get("output_tokens", 0) or 0
    cache_read = usage.get("cache_read_input_tokens", 0) or 0
    w5m, w1h = cache_write_tiers(usage)
    return (
        input_tokens / 1_000_000 * in_rate
        + output_tokens / 1_000_000 * out_rate
        + cache_read / 1_000_000 * in_rate * CACHE_READ_MULTIPLIER
        + w5m / 1_000_000 * in_rate * CACHE_WRITE_5M_MULTIPLIER
        + w1h / 1_000_000 * in_rate * CACHE_WRITE_1H_MULTIPLIER
    )


def slugify(path):
    """Claude Code's project-directory slug: every '/' and '.' in the path becomes '-'."""
    return re.sub(r"[/.]", "-", str(path))


def get_current_branch(repo_path):
    """Return the current git branch, or '' if detached/not-a-repo/no git."""
    try:
        out = subprocess.run(
            ["git", "branch", "--show-current"],
            cwd=repo_path,
            capture_output=True,
            text=True,
            check=True,
        )
        return out.stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return ""


def format_tokens(n):
    n = int(n)
    if abs(n) >= 1_000_000_000:
        return f"{n / 1_000_000_000:.2f}B"
    if abs(n) >= 1_000_000:
        return f"{n / 1_000_000:.2f}M"
    if abs(n) >= 1_000:
        return f"{n / 1_000:.1f}K"
    return str(n)


def format_usd(x):
    if x is None:
        return "n/a"
    return f"${x:,.2f}"


# ── Transcript discovery & parsing ─────────────────────────────────────────────

def iter_transcript_files(projects_dir, repo_slug):
    """Yield (Path, scope) for every transcript belonging to repo_slug.

    scope is "main" for top-level session transcripts and "subagent" for anything
    under a subagents/ directory at any depth (handles nested spawnDepth > 1).
    Matches the repo's own slug directory plus any slug that is it or a subdirectory
    of it (e.g. a session started in a nested working directory).
    """
    projects_dir = Path(projects_dir)
    if not projects_dir.is_dir():
        return
    prefix = repo_slug + "-"
    for entry in sorted(projects_dir.iterdir()):
        if not entry.is_dir():
            continue
        name = entry.name
        if name != repo_slug and not name.startswith(prefix):
            continue
        for jsonl in sorted(entry.glob("*.jsonl")):
            yield jsonl, "main"
        for jsonl in sorted(entry.glob("**/subagents/*.jsonl")):
            yield jsonl, "subagent"


def iter_all_transcript_files(projects_dir):
    """Yield (Path, scope) for every transcript under every project directory.

    Used for --session filtering: a session's own transcript is filed under the
    project-directory slug of wherever it was *launched*, which is not necessarily the
    --repo being reported on (e.g. a devtools session that cd's into a different repo
    to do the actual ticket work). session_id is a globally unique UUID, so there's no
    need to scope discovery to one repo_slug when filtering by it.
    """
    projects_dir = Path(projects_dir)
    if not projects_dir.is_dir():
        return
    for entry in sorted(projects_dir.iterdir()):
        if not entry.is_dir():
            continue
        for jsonl in sorted(entry.glob("*.jsonl")):
            yield jsonl, "main"
        for jsonl in sorted(entry.glob("**/subagents/*.jsonl")):
            yield jsonl, "subagent"


def load_usage_records(paths_with_scope):
    """Parse transcript files into a flat list of usage records, deduped by requestId."""
    records = []
    seen = set()
    for path, scope in paths_with_scope:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                raw = json.loads(line)
            except ValueError:
                continue
            if raw.get("type") != "assistant":
                continue
            message = raw.get("message") or {}
            usage = message.get("usage")
            if not usage:
                continue
            model = message.get("model")
            if not model or model == SYNTHETIC_MODEL:
                continue
            request_id = raw.get("requestId") or message.get("id")
            dedupe_key = request_id or (raw.get("sessionId"), raw.get("timestamp"), id(raw))
            if dedupe_key in seen:
                continue
            seen.add(dedupe_key)
            records.append({
                "raw_model": model,
                "model": normalize_model(model),
                "scope": "subagent" if (scope == "subagent" or raw.get("isSidechain")) else "main",
                "branch": raw.get("gitBranch") or None,
                "session_id": raw.get("sessionId"),
                "timestamp": raw.get("timestamp"),
                "usage": usage,
            })
    return records


def resolve_branches(records):
    """Fill in missing gitBranch on a record from another record in the same session."""
    fallback = {}
    for r in records:
        if r["branch"] and r["session_id"] not in fallback:
            fallback[r["session_id"]] = r["branch"]
    for r in records:
        if not r["branch"]:
            r["branch"] = fallback.get(r["session_id"])
    return records


# ── Aggregation ─────────────────────────────────────────────────────────────────

def aggregate(records, include_cost=True):
    """Sum token counters and (optionally) cost per (model, scope)."""
    counters = defaultdict(lambda: defaultdict(int))
    cost = defaultdict(float)
    unknown = set()
    raw_model_by_norm = {}
    session_ids = set()
    timestamps = []

    for r in records:
        key = (r["model"], r["scope"])
        usage = r["usage"]
        c = counters[key]
        c["input_tokens"] += usage.get("input_tokens", 0) or 0
        c["output_tokens"] += usage.get("output_tokens", 0) or 0
        c["cache_read"] += usage.get("cache_read_input_tokens", 0) or 0
        w5m, w1h = cache_write_tiers(usage)
        c["cache_write_5m"] += w5m
        c["cache_write_1h"] += w1h

        raw_model_by_norm.setdefault(r["model"], r["raw_model"])
        if r["session_id"]:
            session_ids.add(r["session_id"])
        dt = parse_timestamp(r["timestamp"])
        if dt:
            timestamps.append(dt)

        if include_cost:
            when = dt.date() if dt else date.max
            record_cost = price_usage(r["model"], usage, when)
            if record_cost is None:
                unknown.add(key)
            else:
                cost[key] += record_cost

    return {
        "counters": counters,
        "cost": cost,
        "unknown": unknown,
        "raw_model_by_norm": raw_model_by_norm,
        "session_ids": session_ids,
        "timestamps": timestamps,
    }


def summarize(agg, branch, include_cost=True):
    """Turn aggregate() output into the plain-dict report consumed by every renderer."""
    models = sorted({model for (model, _scope) in agg["counters"]})
    rows = []
    total = defaultdict(int)
    total_cost = 0.0
    main_cost = 0.0
    sub_cost = 0.0
    unknown_models = []

    for model in models:
        combined = defaultdict(int)
        model_cost = 0.0
        model_known = True
        for scope in ("main", "subagent"):
            key = (model, scope)
            c = agg["counters"].get(key)
            if not c:
                continue
            for k, v in c.items():
                combined[k] += v
                total[k] += v
            if include_cost:
                if key in agg["unknown"]:
                    model_known = False
                else:
                    scope_cost = agg["cost"].get(key, 0.0)
                    model_cost += scope_cost
                    if scope == "main":
                        main_cost += scope_cost
                    else:
                        sub_cost += scope_cost

        row_cost = None
        if include_cost:
            if model_known:
                total_cost += model_cost
                row_cost = model_cost
            else:
                unknown_models.append(agg["raw_model_by_norm"].get(model, model))

        rows.append({
            "model": model,
            "display": DISPLAY_NAMES.get(model, model),
            "input_tokens": combined["input_tokens"],
            "output_tokens": combined["output_tokens"],
            "cache_write_tokens": combined["cache_write_5m"] + combined["cache_write_1h"],
            "cache_read_tokens": combined["cache_read"],
            "cost": row_cost,
        })

    total_input_equiv = (
        total["input_tokens"] + total["cache_write_5m"] + total["cache_write_1h"] + total["cache_read"]
    )
    cache_efficiency_pct = (
        (total["cache_read"] / total_input_equiv * 100.0) if total_input_equiv else None
    )

    timestamps = agg["timestamps"]
    first_seen = min(timestamps).isoformat() if timestamps else None
    last_seen = max(timestamps).isoformat() if timestamps else None

    return {
        "branch": branch,
        "rows": rows,
        "totals": {
            "input_tokens": total["input_tokens"],
            "output_tokens": total["output_tokens"],
            "cache_write_tokens": total["cache_write_5m"] + total["cache_write_1h"],
            "cache_read_tokens": total["cache_read"],
            "cost": total_cost if include_cost else None,
        },
        "main_cost": main_cost if include_cost else None,
        "subagent_cost": sub_cost if include_cost else None,
        "cache_efficiency_pct": cache_efficiency_pct,
        "session_count": len(agg["session_ids"]),
        "first_seen": first_seen,
        "last_seen": last_seen,
        "unknown_models": unknown_models,
    }


def build_report(repo_path, branch, projects_dir=DEFAULT_PROJECTS_DIR, include_cost=True,
                  session_id=None):
    """End-to-end: discover transcripts, filter to session_id (preferred) or branch, summarize.

    When session_id is given, discovery searches every project directory (not just
    repo_path's slug) and matched records are exactly this one session — see
    iter_all_transcript_files. Otherwise falls back to the original repo+branch-wide
    behavior: every session ever recorded under repo_path's project slug on `branch`.
    """
    if session_id:
        files = list(iter_all_transcript_files(projects_dir))
        records = resolve_branches(load_usage_records(files))
        matched = [r for r in records if r["session_id"] == session_id]
        resolved_branch = matched[0]["branch"] if matched else branch
    else:
        repo_slug = slugify(repo_path)
        files = list(iter_transcript_files(projects_dir, repo_slug))
        records = resolve_branches(load_usage_records(files))
        matched = [r for r in records if branch and r["branch"] == branch]
        resolved_branch = branch

    agg = aggregate(matched, include_cost=include_cost)
    summary = summarize(agg, resolved_branch, include_cost=include_cost)
    summary["repo"] = str(repo_path)
    return summary


# ── Rendering ────────────────────────────────────────────────────────────────────

def render_markdown(result):
    lines = ["## Token & Cost Usage", ""]
    branch_label = result.get("branch") or "(detached HEAD)"
    if not result["rows"]:
        lines.append(f"No Claude Code usage found for branch `{branch_label}` in this repo.")
        return "\n".join(lines) + "\n"

    lines.append("| Model | Input | Output | Cache write | Cache read | Est. cost |")
    lines.append("|---|--:|--:|--:|--:|--:|")
    for row in result["rows"]:
        lines.append(
            f"| {row['display']} "
            f"| {format_tokens(row['input_tokens'])} "
            f"| {format_tokens(row['output_tokens'])} "
            f"| {format_tokens(row['cache_write_tokens'])} "
            f"| {format_tokens(row['cache_read_tokens'])} "
            f"| {format_usd(row['cost'])} |"
        )
    totals = result["totals"]
    lines.append(
        f"| **Total** "
        f"| **{format_tokens(totals['input_tokens'])}** "
        f"| **{format_tokens(totals['output_tokens'])}** "
        f"| **{format_tokens(totals['cache_write_tokens'])}** "
        f"| **{format_tokens(totals['cache_read_tokens'])}** "
        f"| **{format_usd(totals['cost'])}** |"
    )
    lines.append("")

    if result.get("main_cost") is not None and result.get("subagent_cost") is not None:
        lines.append(
            f"- Main loop {format_usd(result['main_cost'])} · "
            f"subagents {format_usd(result['subagent_cost'])}"
        )
    if result.get("cache_efficiency_pct") is not None:
        lines.append(
            f"- Cache efficiency: {result['cache_efficiency_pct']:.1f}% "
            f"of input tokens served from cache"
        )
    span = ""
    if result.get("first_seen") and result.get("last_seen"):
        span = f", {result['first_seen'][:10]} → {result['last_seen'][:10]}"
    plural = "" if result["session_count"] == 1 else "s"
    lines.append(f"- {result['session_count']} session{plural} on `{branch_label}`{span}")
    if result.get("unknown_models"):
        names = ", ".join(sorted(set(result["unknown_models"])))
        lines.append(f"- Cost n/a for unrecognized model(s): {names}")
    lines.append("")
    lines.append(
        "<sub>Estimated API-equivalent cost from published per-MTok rates; "
        "not actual billed spend.</sub>"
    )
    return "\n".join(lines) + "\n"


def render_console(result):
    branch_label = result.get("branch") or "(detached HEAD)"
    out = [f"Token & Cost Usage — branch: {branch_label}"]
    if not result["rows"]:
        out.append("  No usage found.")
        return "\n".join(out)
    for row in result["rows"]:
        out.append(
            f"  {row['display']:<12} "
            f"in={format_tokens(row['input_tokens']):>8}  "
            f"out={format_tokens(row['output_tokens']):>8}  "
            f"cache_w={format_tokens(row['cache_write_tokens']):>8}  "
            f"cache_r={format_tokens(row['cache_read_tokens']):>8}  "
            f"cost={format_usd(row['cost'])}"
        )
    totals = result["totals"]
    out.append(f"  {'TOTAL':<12} cost={format_usd(totals['cost'])}")
    if result.get("cache_efficiency_pct") is not None:
        out.append(f"  cache efficiency: {result['cache_efficiency_pct']:.1f}%")
    out.append(f"  sessions: {result['session_count']}")
    return "\n".join(out)


# ── Kiro CLI usage (credits/requests, separate data model from Claude Code) ──────

def find_kiro_session_file(session_id, sessions_dir=DEFAULT_KIRO_SESSIONS_DIR):
    """Return the Path to a Kiro CLI session's .json file, or None if not found.

    Kiro's session store uses one .json (not .jsonl) file per session, named by the
    session's UUID. Unlike Claude Code, there is no project-directory slug to search
    across — the file lives directly under sessions_dir regardless of which repo the
    session touched.
    """
    sessions_dir = Path(sessions_dir)
    path = sessions_dir / f"{session_id}.json"
    return path if path.is_file() else None


def load_kiro_turn_metadatas(session_path):
    """Parse a Kiro session .json file into its list of user_turn_metadatas, or [].

    Returns [] (rather than raising) on a missing/unreadable/malformed file so a
    caller can render a graceful empty-state report instead of crashing.
    """
    try:
        text = Path(session_path).read_text(encoding="utf-8", errors="replace")
        data = json.loads(text)
    except (OSError, ValueError):
        return []
    try:
        return data["session_state"]["conversation_metadata"]["user_turn_metadatas"] or []
    except (KeyError, TypeError):
        return []


def metering_usage_total(turn):
    """Sum a single turn's metering_usage[] credit values. Assumes unit == 'credit' —
    logs nothing and just sums by value, since that's the only unit observed so far;
    revisit if Kiro ever meters in a different unit within the same array."""
    return sum((m.get("value", 0) or 0) for m in (turn.get("metering_usage") or []))


def kiro_aggregate(turns):
    """Sum credits and request counts per model across a Kiro session's turns.

    total_request_count is documented per-turn (equal to len(metering_usage) in
    every observed sample), not cumulative across the session — summing it here is
    correct, not a double-count.
    """
    by_model = defaultdict(lambda: {"credits": 0.0, "requests": 0})
    for turn in turns:
        model = turn.get("model") or "unknown"
        by_model[model]["credits"] += metering_usage_total(turn)
        by_model[model]["requests"] += turn.get("total_request_count", 0) or 0
    return by_model


def kiro_build_report(session_id, sessions_dir=DEFAULT_KIRO_SESSIONS_DIR):
    """End-to-end: load a Kiro session file, aggregate credits/requests per model."""
    session_path = find_kiro_session_file(session_id, sessions_dir)
    turns = load_kiro_turn_metadatas(session_path) if session_path else []
    by_model = kiro_aggregate(turns)

    rows = [
        {
            "model": model,
            "display": DISPLAY_NAMES.get(normalize_model(model), model),
            "credits": v["credits"],
            "requests": v["requests"],
        }
        for model, v in sorted(by_model.items())
    ]
    total_credits = sum(r["credits"] for r in rows)
    total_requests = sum(r["requests"] for r in rows)

    return {
        "tool": "kiro",
        "rows": rows,
        "totals": {"credits": total_credits, "requests": total_requests},
        "turn_count": len(turns),
    }


def render_kiro_markdown(result):
    lines = ["## Kiro CLI Usage", ""]
    if not result["rows"]:
        lines.append("No Kiro CLI usage found for this session.")
        return "\n".join(lines) + "\n"

    lines.append("| Model | Requests | Credits |")
    lines.append("|---|--:|--:|")
    for row in result["rows"]:
        lines.append(f"| {row['display']} | {row['requests']} | {row['credits']:.2f} |")
    totals = result["totals"]
    lines.append(f"| **Total** | **{totals['requests']}** | **{totals['credits']:.2f}** |")
    lines.append("")
    lines.append(
        "<sub>Credits and request counts as metered locally by Kiro CLI for this "
        "session. Kiro does not record per-turn input/output/cache token counts or a "
        "$/credit rate locally, so no token breakdown or dollar cost can be derived — "
        "this is a real metered quantity, not an estimate, but in a different unit "
        "from the Claude Code token/cost table above.</sub>"
    )
    return "\n".join(lines) + "\n"


def render_kiro_console(result):
    out = ["Kiro CLI Usage"]
    if not result["rows"]:
        out.append("  No usage found.")
        return "\n".join(out)
    for row in result["rows"]:
        out.append(f"  {row['display']:<16} requests={row['requests']:>5}  credits={row['credits']:.2f}")
    totals = result["totals"]
    out.append(f"  {'TOTAL':<16} requests={totals['requests']:>5}  credits={totals['credits']:.2f}")
    return "\n".join(out)


# ── CLI ──────────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        prog="usage_report.py",
        description="Usage report for a coding session — Claude Code (token/cost) or "
                     "Kiro CLI (credits/requests).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument("--repo", default=".", help="Repo path (default: current directory); "
                                                      "Claude Code path only")
    parser.add_argument("--branch", help="Branch to report on (default: current git branch); "
                                          "ignored unless --all-sessions is set; Claude Code "
                                          "path only")
    parser.add_argument(
        "--session", default=None,
        help="Session ID to scope the report to. Default depends on which tool is detected "
             "(see --tool): $CLAUDE_CODE_SESSION_ID for Claude Code, $KIRO_SESSION_ID for "
             "Kiro CLI. Takes precedence over --branch unless --all-sessions is set "
             "(Claude Code path only — Kiro has no branch-wide aggregation mode).",
    )
    parser.add_argument(
        "--tool", choices=["auto", "claude-code", "kiro"], default="auto",
        help="Which tool's usage data to report (default: auto-detect from "
             "$KIRO_SESSION_ID / $CLAUDE_CODE_SESSION_ID; falls back to claude-code if "
             "neither is set, since that path still produces a meaningful --branch report "
             "with no active session).",
    )
    parser.add_argument(
        "--all-sessions", action="store_true",
        help="Ignore session scoping; aggregate every session that ever touched --branch "
             "under --repo's project slug (old default behavior; Claude Code path only).",
    )
    parser.add_argument(
        "--format", choices=["markdown", "json", "console"], default="markdown",
        help="Output format (default: markdown)",
    )
    parser.add_argument("--no-cost", action="store_true", help="Omit cost estimates "
                                                                  "(Claude Code path only)")
    parser.add_argument("--projects-dir", default=str(DEFAULT_PROJECTS_DIR), help=argparse.SUPPRESS)
    parser.add_argument("--kiro-sessions-dir", default=str(DEFAULT_KIRO_SESSIONS_DIR),
                         help=argparse.SUPPRESS)
    args = parser.parse_args()

    if args.tool == "auto":
        if os.environ.get("KIRO_SESSION_ID") and not os.environ.get("CLAUDE_CODE_SESSION_ID"):
            tool = "kiro"
        else:
            tool = "claude-code"
    else:
        tool = args.tool

    if tool == "kiro":
        session_id = args.session or os.environ.get("KIRO_SESSION_ID")
        if not session_id:
            # No session to scope to at all -- render the same graceful empty state a
            # missing/unreadable session file produces, rather than raising.
            result = {"tool": "kiro", "rows": [], "totals": {"credits": 0.0, "requests": 0},
                      "turn_count": 0}
        else:
            result = kiro_build_report(session_id, sessions_dir=Path(args.kiro_sessions_dir))

        if args.format == "json":
            print(json.dumps(result, indent=2, sort_keys=True))
        elif args.format == "console":
            print(render_kiro_console(result))
        else:
            print(render_kiro_markdown(result))
        return

    repo_path = os.path.abspath(args.repo)
    branch = args.branch or get_current_branch(repo_path)
    session_id = None
    if not args.all_sessions:
        session_id = args.session or os.environ.get("CLAUDE_CODE_SESSION_ID") or None

    result = build_report(
        repo_path, branch, projects_dir=Path(args.projects_dir), include_cost=not args.no_cost,
        session_id=session_id,
    )

    if args.format == "json":
        print(json.dumps(result, indent=2, sort_keys=True))
    elif args.format == "console":
        print(render_console(result))
    else:
        print(render_markdown(result))


if __name__ == "__main__":
    main()
