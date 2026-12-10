#!/usr/bin/env python3
"""
Kiro workflow `watch` handler that polls a Jira ticket for the review-jira-ticket gates.

Kiro runs this once per poll with a JSON object on stdin and reads one JSON object from stdout:
    {"outcome": "idle" | "new-activity" | "terminal-state", "cursor": "<id>", "payload": "<json>"}

- terminal-state: a comment carries the approval token and `OPTION: <n>` together. Checked over
  every comment on every poll, so an approval that already exists ends the gate on the first poll.
- new-activity: human comments newer than the cursor (answers to spec questions, scope notes).
  Comments the workflow itself posts (the spec, the closeout) are not activity.
- idle: nothing new. The first poll only records the cursor: comments that exist before the gate
  opened were already read by the step that drafted the spec.

The ticket comes from the watch config, as `ticket` or as `ticketFile` (a workspace JSON file with
a top-level `key`). Exit 2 tells Kiro the input is invalid; any other failure exits 1, which Kiro
counts as an idle poll and retries.

Recipe config:
    {"command": ".ai-shared/personal/venv/bin/python .ai-shared/integrations/kiro_jira_watch.py",
     "ticketFile": ".kiro/workflow-output/review-jira-ticket/ticket.json"}
"""

import json
import os
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

APPROVE_RE = re.compile(r"(?<![A-Za-z])(?:\*\*)?APPROVE(?:\*\*)?(?![A-Za-z])")
OPTION_RE = re.compile(r"\bOPTION:\s*(\d+)\b")
# Comments the workflow posts itself, identified by their leading headers.
OWN_HEADERS = ("# 🛠️ Technical Specification Sheet", "# ✅ Implementation Complete")
BODY_LIMIT = 2000


class InvalidInput(Exception):
    """The watch was configured wrongly; Kiro should fail the node rather than retry."""


def _comment_id(comment: Dict[str, Any]) -> int:
    try:
        return int(comment.get("id") or 0)
    except (TypeError, ValueError):
        return 0


def find_approval(comments: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The newest comment holding both the approval token and an option number, if any."""
    for comment in sorted(comments, key=_comment_id, reverse=True):
        body = comment.get("body") or ""
        if body.lstrip().startswith(OWN_HEADERS):
            continue
        option = OPTION_RE.search(body)
        if option and APPROVE_RE.search(body):
            return {
                "status": "approved",
                "option": int(option.group(1)),
                "commentId": str(comment.get("id")),
                "author": comment.get("author"),
                "created": comment.get("created"),
            }
    return None


def evaluate(comments: List[Dict[str, Any]], cursor: Optional[str]) -> Tuple[str, str, Optional[str]]:
    """Decide one poll: returns (outcome, new cursor, payload or None)."""
    newest = max((_comment_id(c) for c in comments), default=0)
    seen = int(cursor) if cursor and str(cursor).isdigit() else None
    next_cursor = str(max(newest, seen or 0))

    approval = find_approval(comments)
    if approval:
        return "terminal-state", next_cursor, json.dumps(approval)

    if seen is None:
        return "idle", next_cursor, None

    fresh = [
        {
            "id": str(c.get("id")),
            "author": c.get("author"),
            "created": c.get("created"),
            "body": (c.get("body") or "")[:BODY_LIMIT],
        }
        for c in sorted(comments, key=_comment_id)
        if _comment_id(c) > seen and not (c.get("body") or "").lstrip().startswith(OWN_HEADERS)
    ]
    if fresh:
        return "new-activity", next_cursor, json.dumps({"status": "new-comments", "comments": fresh})
    return "idle", next_cursor, None


def resolve_ticket(request: Dict[str, Any], workspace: str) -> str:
    """The ticket key from the watch config, given inline or through a workspace file."""
    config = request.get("config") if isinstance(request.get("config"), dict) else request
    key = config.get("ticket")
    ticket_file = config.get("ticketFile")
    if not key and ticket_file:
        root = os.path.realpath(workspace)
        path = os.path.realpath(os.path.join(root, ticket_file))
        if os.path.commonpath([root, path]) != root:
            raise InvalidInput(f"ticketFile escapes the workspace: {ticket_file}")
        try:
            with open(path, encoding="utf-8") as handle:
                key = json.load(handle).get("key")
        except (OSError, ValueError) as err:
            raise InvalidInput(f"cannot read ticketFile {ticket_file}: {err}") from err
    if not key or not re.fullmatch(r"[A-Z][A-Z0-9]+-\d+", str(key)):
        raise InvalidInput("watch config needs `ticket` or `ticketFile` naming a Jira key like PROJ-12345")
    return str(key)


def main() -> int:
    try:
        request = json.loads(sys.stdin.read() or "{}")
        if not isinstance(request, dict):
            raise InvalidInput("stdin must be a JSON object")
        key = resolve_ticket(request, os.getcwd())
    except (InvalidInput, ValueError) as err:
        print(f"kiro_jira_watch: {err}", file=sys.stderr)
        return 2

    try:
        from jira_client import JiraClient

        comments = JiraClient().get_comments(key, max_results=500)
    except Exception as err:  # Any fetch failure is an idle poll; Kiro tries again.
        print(f"kiro_jira_watch: could not read {key}: {err}", file=sys.stderr)
        return 1

    outcome, cursor, payload = evaluate(comments, request.get("cursor"))
    result: Dict[str, Any] = {"outcome": outcome, "cursor": cursor}
    if payload is not None:
        result["payload"] = payload
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
