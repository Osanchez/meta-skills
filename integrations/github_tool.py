#!/usr/bin/env python3
"""
GitHub PR CLI tool for development.
Quick commands for pull request management via the GitHub REST API.

Usage:
  python3 github_tool.py create <source> -d <base> -t "Title"
  python3 github_tool.py list
  python3 github_tool.py get <pr_number> [--json]
  python3 github_tool.py search <text> [--limit N] [--json]
  python3 github_tool.py comment <pr_number> "Message"
  python3 github_tool.py get-comments <pr_number>
  python3 github_tool.py request-reviewers <pr_number> user1 user2
  python3 github_tool.py merge <pr_number> [--method squash|rebase|merge]
  python3 github_tool.py diff <pr_number>
  python3 github_tool.py update <pr_number> [-t "Title"] [-m "Body" | -f file]
  python3 github_tool.py set-draft <pr_number> draft|ready

Global flags:
  --repo org/repo   Override auto-detected repo (e.g. example-org/web-app)
"""

import argparse
import json
import sys

try:
    from github_client import get_client
except ImportError:
    import os
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from github_client import get_client


# ── Output formatting ─────────────────────────────────────────────────────────

def format_pr(pr: dict) -> str:
    state = pr["state"].upper()
    if pr.get("merged"):
        state = "MERGED"
    elif pr.get("draft"):
        state = f"{state} (DRAFT)"

    lines = [
        f"PR #{pr['number']}: {pr['title']}",
        f"Status:  {state}",
        f"Branch:  {pr['head']['ref']} → {pr['base']['ref']}",
        f"Author:  {pr['user']['login']}",
        f"Created: {pr['created_at']}",
        f"URL:     {pr['html_url']}",
    ]
    if pr.get("body"):
        preview = pr["body"][:200]
        lines.append(
            f"\nDescription:\n{preview}"
            f"{'...' if len(pr['body']) > 200 else ''}"
        )
    return "\n".join(lines)


# ── Commands ──────────────────────────────────────────────────────────────────

def cmd_create(args):
    client = get_client(args.repo_override)

    body = args.description or ""
    if args.description_file:
        with open(args.description_file) as f:
            body = f.read()

    title = args.title or args.source.replace("-", " ").title()

    if not args.json:
        print(f"Creating PR: {args.source} → {args.destination}")
        print(f"Title: {title}")

    pr = client.create_pull_request(
        title=title,
        head=args.source,
        base=args.destination,
        body=body,
        draft=args.draft,
    )

    if args.json:
        print(json.dumps(pr, indent=2))
        return pr
    print(f"\n✓ Pull request created successfully!")
    print(f"\n{format_pr(pr)}")
    return pr


def cmd_get(args):
    client = get_client(args.repo_override)
    pr = client.get_pull_request(args.pr_number)
    # JSON only, so a program can parse the output; the summary is for people.
    if args.json:
        print(json.dumps(pr, indent=2))
        return
    print(format_pr(pr))


def cmd_search(args):
    client = get_client(args.repo_override)
    prs = client.search_pull_requests(args.query, limit=args.limit)
    if args.json:
        print(json.dumps(prs, indent=2))
        return
    if not prs:
        print(f"No pull requests match '{args.query}'.")
        return
    for pr in prs:
        state = "MERGED" if pr["merged"] else (pr["state"] or "").upper()
        print(f"  {pr['repository']}#{pr['number']}  [{state:6}]  {pr['title']}")


def cmd_list(args):
    client = get_client(args.repo_override)
    prs = client.list_pull_requests(
        state=args.state.lower(),
        head=args.source,
        base=args.destination,
    )
    if not prs:
        print(f"No {args.state} pull requests found.")
        return
    for pr in prs:
        state = pr["state"].upper()
        if pr.get("draft"):
            state += " (DRAFT)"
        print(
            f"  #{pr['number']:5}  [{state:15}]  "
            f"{pr['head']['ref']} → {pr['base']['ref']}  —  {pr['title']}"
        )


def cmd_comment(args):
    client = get_client(args.repo_override)
    comment = client.create_comment(args.pr_number, args.message)
    print(f"✓ Comment posted: {comment['html_url']}")


def cmd_get_comments(args):
    client = get_client(args.repo_override)
    comments = client.get_comments(args.pr_number)
    if not comments:
        print("No comments found.")
        return
    for c in comments:
        print(f"── {c['user']['login']}  {c['created_at']} ──")
        print(c["body"])
        print()


def cmd_request_reviewers(args):
    client = get_client(args.repo_override)
    result = client.request_reviewers(args.pr_number, args.reviewers)
    assigned = [r["login"] for r in result.get("requested_reviewers", [])]
    print(f"✓ Reviewers requested: {', '.join(assigned) if assigned else '(none returned — may already be assigned)'}")


def cmd_merge(args):
    client = get_client(args.repo_override)
    pr = client.get_pull_request(args.pr_number)
    print(f"Merging PR #{args.pr_number}: {pr['title']}")
    result = client.merge_pull_request(args.pr_number, merge_method=args.method)
    print(f"✓ {result.get('message', 'Merged successfully.')}")


def cmd_diff(args):
    client = get_client(args.repo_override)
    diff = client.get_diff(args.pr_number)
    print(diff, end="")


def cmd_update(args):
    client = get_client(args.repo_override)
    body = None
    if args.description_file:
        with open(args.description_file) as f:
            body = f.read()
    elif args.description:
        body = args.description
    pr = client.update_pull_request(args.pr_number, title=args.title, body=body)
    print(f"✓ PR #{pr['number']} updated.")
    print(format_pr(pr))


def cmd_set_draft(args):
    client = get_client(args.repo_override)
    draft = args.status == "draft"
    result = client.set_draft_status(args.pr_number, draft)
    state_label = "draft" if result.get("isDraft") else "ready for review"
    print(f"✓ PR #{result['number']} is now {state_label}.")


# ── CLI wiring ────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        prog="github_tool.py",
        description="GitHub PR management CLI",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument(
        "--repo", "-R", dest="repo_override",
        help="GitHub repo slug: 'org/repo' or bare 'repo' "
             "(default: auto-detected from git remote). "
             "E.g. example-org/web-app",
    )

    sub = parser.add_subparsers(dest="command", help="Command to run")

    # create
    p = sub.add_parser("create", help="Open a new pull request")
    p.add_argument("source", help="Source (head) branch")
    p.add_argument("-d", "--destination", default="integration",
                   help="Destination (base) branch (default: integration)")
    p.add_argument("-t", "--title", help="PR title (derived from branch name if omitted)")
    p.add_argument("-m", "--description", help="PR body text")
    p.add_argument("-f", "--description-file",
                   help="Read PR body from a file")
    p.add_argument("--draft", action="store_true", help="Create as a draft PR")
    p.add_argument("--json", action="store_true", help="Print only the created PR as JSON")
    p.set_defaults(func=cmd_create)

    # get
    p = sub.add_parser("get", help="Fetch a pull request by number")
    p.add_argument("pr_number", type=int, help="PR number")
    p.add_argument("--json", action="store_true", help="Print only the full JSON response")
    p.set_defaults(func=cmd_get)

    # search
    p = sub.add_parser("search", help="Search pull requests across the org")
    p.add_argument("query", help="Search text, e.g. a ticket key (PROJ-12345)")
    p.add_argument("--limit", type=int, default=10, help="Maximum results (default: 10)")
    p.add_argument("--json", action="store_true", help="Print results as JSON")
    p.set_defaults(func=cmd_search)

    # list
    p = sub.add_parser("list", help="List pull requests")
    p.add_argument("-s", "--state", default="open",
                   choices=["open", "closed", "all"],
                   help="Filter by state (default: open)")
    p.add_argument("--source", help="Filter by source (head) branch")
    p.add_argument("--destination", help="Filter by destination (base) branch")
    p.set_defaults(func=cmd_list)

    # comment
    p = sub.add_parser("comment", help="Post a comment on a PR")
    p.add_argument("pr_number", type=int, help="PR number")
    p.add_argument("message", help="Comment text")
    p.set_defaults(func=cmd_comment)

    # get-comments
    p = sub.add_parser("get-comments", help="List all comments on a PR")
    p.add_argument("pr_number", type=int, help="PR number")
    p.set_defaults(func=cmd_get_comments)

    # request-reviewers
    p = sub.add_parser("request-reviewers", help="Request reviewers on a PR")
    p.add_argument("pr_number", type=int, help="PR number")
    p.add_argument("reviewers", nargs="+", help="GitHub usernames to request")
    p.set_defaults(func=cmd_request_reviewers)

    # merge
    p = sub.add_parser("merge", help="Merge a pull request")
    p.add_argument("pr_number", type=int, help="PR number")
    p.add_argument("--method", default="merge",
                   choices=["merge", "squash", "rebase"],
                   help="Merge strategy (default: merge)")
    p.set_defaults(func=cmd_merge)

    # diff
    p = sub.add_parser("diff", help="Show the unified diff for a PR")
    p.add_argument("pr_number", type=int, help="PR number")
    p.set_defaults(func=cmd_diff)

    # update
    p = sub.add_parser("update", help="Update a PR's title or description")
    p.add_argument("pr_number", type=int, help="PR number")
    p.add_argument("-t", "--title", help="New PR title")
    p.add_argument("-m", "--description", help="New PR body text")
    p.add_argument("-f", "--description-file",
                   help="Read new PR body from a file")
    p.set_defaults(func=cmd_update)

    # set-draft
    p = sub.add_parser("set-draft", help="Toggle a PR's draft status")
    p.add_argument("pr_number", type=int, help="PR number")
    p.add_argument("status", choices=["draft", "ready"],
                   help="'draft' to convert to draft; 'ready' to mark ready for review")
    p.set_defaults(func=cmd_set_draft)

    args = parser.parse_args()
    if not args.command:
        parser.print_help()
        sys.exit(1)

    try:
        args.func(args)
    except SystemExit:
        raise
    except Exception as e:
        print(f"\n✗ Error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
