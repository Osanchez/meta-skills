#!/usr/bin/env python3
"""
JIRA + GitHub Workflow Integration
Cross-reference tickets with PRs and sync statuses
"""

import argparse
import re
import sys
from typing import Dict, List, Optional, Tuple

try:
    from jira_client import get_client as get_jira_client
    from github_client import get_client as get_github_client
except ImportError:
    # Handle running from different directory
    import os
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from jira_client import get_client as get_jira_client
    from github_client import get_client as get_github_client


def extract_ticket_id(text: str) -> Optional[str]:
    """Extract PROJ-XXXXX ticket ID from text"""
    match = re.search(r'PROJ-\d+', text, re.IGNORECASE)
    return match.group(0).upper() if match else None


def _get_effective_state(pr: dict) -> str:
    """Normalize a GitHub PR dict to a canonical state string."""
    if pr.get("state") == "open":
        return "OPEN"
    if pr.get("merged_at"):
        return "MERGED"
    return "CLOSED"  # closed but not merged (i.e. Bitbucket DECLINED equivalent)


def match_ticket_to_prs(ticket_id: str, prs: List[Dict]) -> List[Dict]:
    """
    Find PRs that match a JIRA ticket ID

    Matches by:
    - Branch name contains ticket ID
    - PR title contains ticket ID

    Args:
        ticket_id: JIRA ticket ID (e.g., PROJ-12345)
        prs: List of PR dictionaries

    Returns:
        List of matching PRs
    """
    matches = []
    ticket_pattern = ticket_id.upper()
    for pr in prs:
        branch_name = pr.get('head', {}).get('ref', '').upper()
        pr_title = pr.get('title', '').upper()
        if ticket_pattern in branch_name or ticket_pattern in pr_title:
            matches.append(pr)
    return matches


def get_pr_state_for_ticket_status(ticket_status: str) -> Optional[str]:
    """
    Determine which PR state to search based on JIRA ticket status

    Logic:
    - "In Review" -> search open first (PR likely still open), then closed if not found
    - "Fixed" -> search closed/merged (PR was likely merged)
    - "Unresolved" -> search closed/merged (came back after merge, check if PR was merged)
    - Otherwise -> search open (default)

    Args:
        ticket_status: JIRA ticket status (e.g., "In Review", "Fixed")

    Returns:
        PR state to search first, or None if no specific state recommended
    """
    status_upper = ticket_status.upper()

    if "IN REVIEW" in status_upper or "CODE REVIEW" in status_upper:
        return "open"  # PR likely still open, check closed as fallback
    elif "FIXED" in status_upper:
        return "closed"  # PR was likely merged
    elif "UNRESOLVED" in status_upper:
        return "closed"  # Came back after merge, check if PR was merged
    else:
        return "open"  # Default: search open PRs


def match_pr_to_ticket(pr: Dict) -> Optional[str]:
    """
    Extract ticket ID from PR branch name or title

    Args:
        pr: PR dictionary

    Returns:
        Ticket ID if found, None otherwise
    """
    branch_name = pr.get('head', {}).get('ref', '')
    ticket_id = extract_ticket_id(branch_name)
    if ticket_id:
        return ticket_id
    return extract_ticket_id(pr.get('title', ''))


def get_ticket_pr_status(ticket_id: str, jira_client=None, gh_client=None) -> Dict:
    """
    Get comprehensive status of ticket and its PRs

    Args:
        ticket_id: JIRA ticket ID
        jira_client: JIRA client (optional, will create if not provided)
        gh_client: GitHub client (optional, will create if not provided)

    Returns:
        Dictionary with ticket and PR status information
    """
    if not jira_client:
        jira_client = get_jira_client()
    if not gh_client:
        gh_client = get_github_client()

    # Get ticket details
    try:
        ticket = jira_client.get_ticket(ticket_id)
    except Exception as e:
        return {
            "ticket_id": ticket_id,
            "error": f"Failed to fetch ticket: {e}",
            "ticket_exists": False
        }

    # Get all PRs
    open_prs = gh_client.list_pull_requests(state="open")
    closed_prs = gh_client.list_pull_requests(state="closed")
    all_prs = open_prs + closed_prs

    # Find matching PRs
    matching_prs = match_ticket_to_prs(ticket_id, all_prs)

    # Categorize PRs
    open_matches = [pr for pr in matching_prs if _get_effective_state(pr) == 'OPEN']
    merged_matches = [pr for pr in matching_prs if _get_effective_state(pr) == 'MERGED']

    return {
        "ticket_id": ticket_id,
        "ticket_exists": True,
        "ticket_status": ticket['status'],
        "ticket_summary": ticket['summary'],
        "ticket_assignee": ticket['assignee'] if ticket.get('assignee') else "Unassigned",
        "ticket_flagged": ticket.get('flagged', False),
        "has_pr": len(matching_prs) > 0,
        "pr_count": len(matching_prs),
        "open_prs": open_matches,
        "merged_prs": merged_matches,
        "open_pr_count": len(open_matches),
        "merged_pr_count": len(merged_matches)
    }


def find_tickets_without_prs(tickets: List[Dict], prs: List[Dict]) -> List[str]:
    """
    Find tickets that don't have any PRs

    Args:
        tickets: List of JIRA ticket dictionaries
        prs: List of PR dictionaries

    Returns:
        List of ticket IDs without PRs
    """
    tickets_without_prs = []

    for ticket in tickets:
        ticket_id = ticket['key']
        matches = match_ticket_to_prs(ticket_id, prs)

        if not matches:
            tickets_without_prs.append(ticket_id)

    return tickets_without_prs


def find_prs_without_tickets(prs: List[Dict]) -> List[Dict]:
    """
    Find PRs that don't have ticket IDs

    Args:
        prs: List of PR dictionaries

    Returns:
        List of PRs without ticket IDs
    """
    prs_without_tickets = []

    for pr in prs:
        ticket_id = match_pr_to_ticket(pr)

        if not ticket_id:
            prs_without_tickets.append(pr)

    return prs_without_tickets


def suggest_jira_status_from_pr(pr_state: str) -> str:
    """
    Suggest JIRA status based on PR state

    Args:
        pr_state: Canonical PR state (OPEN, MERGED, CLOSED). CLOSED means closed without merge.

    Returns:
        Suggested JIRA status
    """
    mapping = {
        "OPEN": "In Review",
        "MERGED": "Ready for QA",
        "CLOSED": "In Progress",   # closed without merge = back to In Progress
    }
    return mapping.get(pr_state, "In Progress")


def _pr_href(pr: Dict) -> str:
    return pr.get("html_url", "")


def _pr_branch_line(pr: Dict) -> str:
    try:
        src = pr.get("head", {}).get("ref", "?")
        dst = pr.get("base", {}).get("ref", "?")
        return f"{src} → {dst}"
    except Exception:
        return "?"


def cmd_status(args):
    """Check status of a ticket and its PRs"""
    jira_client = get_jira_client()
    gh_client = get_github_client()

    status = get_ticket_pr_status(args.ticket_id, jira_client, gh_client)

    if not status['ticket_exists']:
        print(f"✗ {status['error']}")
        return

    print(f"\n{'='*70}")
    flagged_indicator = " 🚩 BLOCKER" if status.get('ticket_flagged') else ""
    print(f"Ticket: {status['ticket_id']}{flagged_indicator}")
    print(f"{'='*70}")
    print(f"Summary: {status['ticket_summary']}")
    print(f"Status: {status['ticket_status']}")
    print(f"Assignee: {status['ticket_assignee']}")
    if status.get('ticket_flagged'):
        print(f"⚠️  FLAGGED AS BLOCKER - HIGH PRIORITY")
    print()

    if status['has_pr']:
        print(f"✓ Has {status['pr_count']} PR(s):")
        print()

        if status['open_prs']:
            print(f"  Open PRs ({status['open_pr_count']}):")
            for pr in status['open_prs']:
                print(f"    #{pr['number']}: {pr['title']}")
                print(f"      {pr['head']['ref']} → {pr['base']['ref']}")
                print(f"      {pr['html_url']}")
                print()

        if status['merged_prs']:
            print(f"  Merged PRs ({status['merged_pr_count']}):")
            for pr in status['merged_prs']:
                print(f"    #{pr['number']}: {pr['title']}")
                print(f"      {pr['head']['ref']} → {pr['base']['ref']}")
                print(f"      {pr['html_url']}")
                print()
    else:
        print(f"✗ No PRs found for this ticket")
        print()

        # Suggest creating PR if ticket is in progress
        if status['ticket_status'] in ['In Progress', 'Dev Ready']:
            print(f"💡 Tip: Create a PR with:")
            print(f"   .ai-shared/integrations/github_tool.py create {status['ticket_id']}-branch-name")


def cmd_review_queue_prs(args):
    """
    List JIRA review-queue tickets and matching GitHub PRs (OPEN first, then CLOSED without merge).
    Fetches OPEN PRs once; loads CLOSED only if some tickets have no OPEN match.
    """
    jira_client = get_jira_client()
    gh_client = get_github_client()

    print("Fetching JIRA review queue...")
    tickets = jira_client.get_review_queue_tickets(args.board, max_results=args.limit)
    if not tickets:
        print("No tickets in review queue for this scope.")
        return

    print("Fetching OPEN pull requests...")
    open_prs = gh_client.list_pull_requests(state="open")

    results = []
    need_closed_keys = []

    for ticket in tickets:
        ticket_id = ticket["key"]
        open_matches = match_ticket_to_prs(ticket_id, open_prs)
        if open_matches:
            for pr in open_matches:
                results.append(
                    {
                        "ticket_id": ticket_id,
                        "summary": ticket.get("summary", ""),
                        "assignee": ticket.get("assignee"),
                        "state": "OPEN",
                        "pr": pr,
                    }
                )
        else:
            need_closed_keys.append((ticket_id, ticket))

    closed_prs = []
    if need_closed_keys and not args.open_only:
        print("Fetching CLOSED pull requests (no OPEN match for some tickets)...")
        all_closed = gh_client.list_pull_requests(state="closed")
        closed_prs = [pr for pr in all_closed if not pr.get("merged_at")]

    for ticket_id, ticket in need_closed_keys:
        closed_matches = match_ticket_to_prs(ticket_id, closed_prs) if closed_prs else []
        if closed_matches:
            for pr in closed_matches:
                results.append(
                    {
                        "ticket_id": ticket_id,
                        "summary": ticket.get("summary", ""),
                        "assignee": ticket.get("assignee"),
                        "state": "CLOSED",
                        "pr": pr,
                    }
                )
        else:
            results.append(
                {
                    "ticket_id": ticket_id,
                    "summary": ticket.get("summary", ""),
                    "assignee": ticket.get("assignee"),
                    "state": None,
                    "pr": None,
                }
            )

    if getattr(args, "json", False):
        import json

        out = []
        for row in results:
            if row["pr"] is None:
                out.append(
                    {
                        "ticket_id": row["ticket_id"],
                        "summary": row["summary"],
                        "assignee": row["assignee"],
                        "pr_number": None,
                        "pr_state": None,
                        "branch_line": None,
                        "url": None,
                    }
                )
            else:
                pr = row["pr"]
                out.append(
                    {
                        "ticket_id": row["ticket_id"],
                        "summary": row["summary"],
                        "assignee": row["assignee"],
                        "pr_number": pr.get("number"),
                        "pr_state": row["state"] or _get_effective_state(pr),
                        "branch_line": _pr_branch_line(pr),
                        "url": _pr_href(pr),
                    }
                )
        print(json.dumps(out, indent=2))
        return

    print(f"\n{'='*100}")
    print(f"Review queue + GitHub PRs ({len(tickets)} ticket(s), {len(open_prs)} OPEN PR(s) loaded)")
    print(f"{'='*100}\n")
    print(f"{'Ticket':<14} {'PR':<8} {'State':<10} {'Branch':<42} {'URL'}")
    print(f"{'-'*14} {'-'*8} {'-'*10} {'-'*42} {'-'*30}")

    seen = set()
    for row in results:
        tid = row["ticket_id"]
        if row["pr"] is None:
            summ = (row.get("summary") or "")[:40]
            print(f"{tid:<14} {'—':<8} {'—':<10} {'(no PR matched by branch/title)':<42} {summ}")
            continue
        pr = row["pr"]
        pr_number = pr.get("number")
        key = (tid, pr_number)
        if key in seen:
            continue
        seen.add(key)
        st = row["state"] or _get_effective_state(pr)
        branch = _pr_branch_line(pr)
        if len(branch) > 42:
            branch = branch[:39] + "..."
        url = _pr_href(pr)
        print(f"{tid:<14} #{str(pr_number):<7} {st:<10} {branch:<42} {url}")

    print()
    if need_closed_keys and args.open_only:
        print("💡 Some tickets had no OPEN PR; re-run without --open-only to check CLOSED.\n")


def cmd_my_work(args):
    """Show your tickets and their PR status"""
    jira_client = get_jira_client()
    gh_client = get_github_client()

    # Get your tickets
    print("Fetching your tickets...")
    tickets = jira_client.search_tickets('assignee = currentUser() AND status != Closed AND status != Done AND status != Rejected')

    if not tickets:
        print("No open tickets assigned to you")
        return

    # Get all PRs
    print("Fetching PRs...")
    open_prs = gh_client.list_pull_requests(state="open")
    closed_prs = gh_client.list_pull_requests(state="closed")
    merged_prs = [pr for pr in closed_prs if pr.get("merged_at")]
    all_prs = open_prs + merged_prs

    print(f"\n{'='*70}")
    print(f"Your Work Summary ({len(tickets)} tickets)")
    print(f"{'='*70}\n")

    tickets_with_pr = []
    tickets_without_pr = []

    for ticket in tickets:
        ticket_id = ticket['key']
        status = ticket['status']
        summary = ticket['summary']
        flagged = ticket.get('flagged', False)

        # Find matching PRs
        matches = match_ticket_to_prs(ticket_id, all_prs)
        open_matches = [pr for pr in matches if _get_effective_state(pr) == 'OPEN']
        merged_matches = [pr for pr in matches if _get_effective_state(pr) == 'MERGED']

        ticket_info = {
            'id': ticket_id,
            'status': status,
            'summary': summary,
            'flagged': flagged,
            'prs': matches,
            'open_prs': open_matches,
            'merged_prs': merged_matches
        }

        if matches:
            tickets_with_pr.append(ticket_info)
        else:
            tickets_without_pr.append(ticket_info)

    # Sort tickets: flagged (blockers) first, then by status
    def sort_key(t):
        return (not t['flagged'], t['status'])  # False comes before True, so flagged first

    tickets_with_pr.sort(key=sort_key)
    tickets_without_pr.sort(key=sort_key)

    # Show tickets with PRs
    if tickets_with_pr:
        print(f"✓ Tickets with PRs ({len(tickets_with_pr)}):\n")
        for ticket in tickets_with_pr:
            pr_info = []
            if ticket['open_prs']:
                pr_info.append(f"{len(ticket['open_prs'])} open")
            if ticket['merged_prs']:
                pr_info.append(f"{len(ticket['merged_prs'])} merged")

            flagged_indicator = " 🚩 BLOCKER" if ticket['flagged'] else ""
            print(f"  {ticket['id']}{flagged_indicator}: {ticket['summary'][:50]}")
            print(f"    Status: {ticket['status']} | PRs: {', '.join(pr_info)}")
            for pr in ticket['open_prs']:
                print(f"      → Open: #{pr['number']} - {pr['html_url']}")
            print()

    # Show tickets without PRs
    if tickets_without_pr:
        print(f"\n✗ Tickets without PRs ({len(tickets_without_pr)}):\n")
        for ticket in tickets_without_pr:
            flagged_indicator = " 🚩 BLOCKER" if ticket['flagged'] else ""
            print(f"  {ticket['id']}{flagged_indicator}: {ticket['summary'][:50]}")
            print(f"    Status: {ticket['status']}")

            # Suggest action based on status or flagged
            if ticket['flagged']:
                print(f"    ⚠️  HIGH PRIORITY - Needs PR urgently!")
            elif ticket['status'] in ['In Progress', 'Dev Ready']:
                print(f"    💡 Ready to create PR?")
            print()


def cmd_find_orphans(args):
    """Find PRs without tickets and tickets without PRs"""
    jira_client = get_jira_client()
    gh_client = get_github_client()

    print("Fetching data...")

    # Get PRs
    open_prs = gh_client.list_pull_requests(state="open")

    # Get your tickets
    tickets = jira_client.search_tickets('assignee = currentUser() AND status != Closed AND status != Done AND status != Rejected')

    print(f"\n{'='*70}")
    print(f"Orphan Analysis")
    print(f"{'='*70}\n")

    # Find PRs without tickets
    prs_without_tickets = find_prs_without_tickets(open_prs)

    if prs_without_tickets:
        print(f"⚠ PRs without ticket IDs ({len(prs_without_tickets)}):\n")
        for pr in prs_without_tickets:
            print(f"  #{pr['number']}: {pr['title']}")
            print(f"    Branch: {pr['head']['ref']}")
            print(f"    {pr['html_url']}")
            print()

    # Find tickets without PRs
    tickets_without_prs = find_tickets_without_prs(tickets, open_prs)

    if tickets_without_prs:
        print(f"\n⚠ Your tickets without PRs ({len(tickets_without_prs)}):\n")
        for ticket_id in tickets_without_prs:
            ticket = jira_client.get_ticket(ticket_id)
            print(f"  {ticket_id}: {ticket['summary'][:50]}")
            print(f"    Status: {ticket['status']}")
            print()

    if not prs_without_tickets and not tickets_without_prs:
        print("✓ No orphans found! Everything is properly linked.")


def cmd_sync_status(args):
    """Suggest JIRA status updates based on PR states"""
    jira_client = get_jira_client()
    gh_client = get_github_client()

    # Get your tickets
    print("Fetching your tickets...")
    tickets = jira_client.search_tickets('assignee = currentUser() AND status != Closed AND status != Done AND status != Rejected')

    # Get all PRs
    print("Fetching PRs...")
    open_prs = gh_client.list_pull_requests(state="open")
    closed_prs = gh_client.list_pull_requests(state="closed")
    merged_prs = [pr for pr in closed_prs if pr.get("merged_at")]
    all_prs = open_prs + merged_prs

    print(f"\n{'='*70}")
    print(f"Status Sync Suggestions")
    print(f"{'='*70}\n")

    suggestions = []

    for ticket in tickets:
        ticket_id = ticket['key']
        current_status = ticket['status']

        # Find PRs
        matches = match_ticket_to_prs(ticket_id, all_prs)

        if not matches:
            continue

        # Check PR states
        for pr in matches:
            effective_state = _get_effective_state(pr)
            suggested_status = suggest_jira_status_from_pr(effective_state)

            if current_status != suggested_status:
                suggestions.append({
                    'ticket_id': ticket_id,
                    'current_status': current_status,
                    'suggested_status': suggested_status,
                    'pr': pr,
                    'reason': f"PR #{pr['number']} is {effective_state}"
                })

    if suggestions:
        print(f"Found {len(suggestions)} status update suggestion(s):\n")

        for s in suggestions:
            print(f"  {s['ticket_id']}: {s['current_status']} → {s['suggested_status']}")
            print(f"    Reason: {s['reason']}")
            print(f"    PR: {_pr_href(s['pr'])}")

            if args.auto_update:
                print(f"    Updating status...")
                try:
                    jira_client.transition_issue(s['ticket_id'], s['suggested_status'])
                    print(f"    ✓ Status updated!")
                except Exception as e:
                    print(f"    ✗ Failed to update: {e}")
            else:
                print(f"    Command: .ai-shared/integrations/jira_tool.py status {s['ticket_id']} \"{s['suggested_status']}\"")
            print()

        if not args.auto_update:
            print("💡 Run with --auto-update to apply these changes automatically")
    else:
        print("✓ All ticket statuses are in sync with PR states!")


def main():
    parser = argparse.ArgumentParser(
        description="JIRA + GitHub Workflow Integration",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  # Check ticket and PR status
  %(prog)s status PROJ-12345

  # Show your work and PR status
  %(prog)s my-work

  # Find orphaned PRs and tickets
  %(prog)s find-orphans

  # Get status sync suggestions
  %(prog)s sync-status

  # Auto-update JIRA based on PR status
  %(prog)s sync-status --auto-update

  # Review queue (In Review, not you) + matching GitHub PRs
  %(prog)s review-queue-prs [--board ID] [--limit 50]
  %(prog)s review-queue-prs --json
        """
    )

    subparsers = parser.add_subparsers(dest='command', help='Command to execute')

    # Status command
    status_parser = subparsers.add_parser('status', help='Check ticket and PR status')
    status_parser.add_argument('ticket_id', help='JIRA ticket ID (e.g., PROJ-12345)')
    status_parser.set_defaults(func=cmd_status)

    # My work command
    my_work_parser = subparsers.add_parser('my-work', help='Show your tickets and PR status')
    my_work_parser.set_defaults(func=cmd_my_work)

    review_queue_prs_parser = subparsers.add_parser(
        'review-queue-prs',
        help='List review-queue JIRA tickets with matching OPEN PRs (CLOSED fallback if no OPEN)',
    )
    review_queue_prs_parser.add_argument(
        '--board',
        type=int,
        default=None,
        metavar='ID',
        help='JIRA board ID for review-queue scope (default: review_board_id from jira_config.json, else 0). Use 0 for the configured project only.',
    )
    review_queue_prs_parser.add_argument(
        '--limit',
        type=int,
        default=50,
        help='Max JIRA tickets from review-queue query (default: 50)',
    )
    review_queue_prs_parser.add_argument(
        '--open-only',
        action='store_true',
        help='Skip loading CLOSED PRs when a ticket has no OPEN match',
    )
    review_queue_prs_parser.add_argument(
        '--json',
        action='store_true',
        help='Print machine-readable JSON (ticket, pr_number, url, branch_line, state)',
    )
    review_queue_prs_parser.set_defaults(func=cmd_review_queue_prs)

    # Find orphans command
    orphans_parser = subparsers.add_parser('find-orphans', help='Find PRs without tickets and vice versa')
    orphans_parser.set_defaults(func=cmd_find_orphans)

    # Sync status command
    sync_parser = subparsers.add_parser('sync-status', help='Sync JIRA status based on PR state')
    sync_parser.add_argument('--auto-update', action='store_true', help='Automatically update JIRA statuses')
    sync_parser.set_defaults(func=cmd_sync_status)

    args = parser.parse_args()

    if not args.command:
        parser.print_help()
        sys.exit(1)

    try:
        args.func(args)
    except Exception as e:
        print(f"\n✗ Error: {e}", file=sys.stderr)
        import traceback
        if '--debug' in sys.argv:
            traceback.print_exc()
        sys.exit(1)


if __name__ == "__main__":
    main()
