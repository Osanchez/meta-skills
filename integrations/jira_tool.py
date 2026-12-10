#!/usr/bin/env python3
"""
JIRA CLI Tool

Usage:
    jira_tool.py create --project PROJ --summary "Title" [--description "..." --type Story]
    jira_tool.py get <ticket-id>
    jira_tool.py status <ticket-id> <new-status> [--comment COMMENT] [--branch BRANCH]
    jira_tool.py comment <ticket-id> <message>
    jira_tool.py edit-comment <ticket-id> <comment-id> <message>
    jira_tool.py get-comments <ticket-id> [--limit N]
    jira_tool.py attach <ticket-id> <file-path> [<file-path> ...]
    jira_tool.py set-field <ticket-id> <field-id> <value>
    jira_tool.py search <jql-query>
    jira_tool.py transitions <ticket-id>
    jira_tool.py mine [--limit N]
    jira_tool.py board <board-id>
    jira_tool.py board-config <board-id>
    jira_tool.py board-filter <board-id>
    jira_tool.py board-issues <board-id> [--limit N]
    jira_tool.py board-quickfilters <board-id>
    jira_tool.py review-queue [--board ID] [--limit N]

Examples:
    jira_tool.py create --project PROJ --summary "Add integration tools" --description "Description here"
    jira_tool.py get PROJ-12345
    jira_tool.py status PROJ-12345 "In Progress"
    jira_tool.py status PROJ-12345 "PR Created" --comment "PR created" --branch "integration"
    jira_tool.py comment PROJ-12345 "Updated API endpoints"
    jira_tool.py edit-comment PROJ-12345 12345 "Updated comment body"
    jira_tool.py set-field PROJ-12345 customfield_00001 "integration" --array
    jira_tool.py search "project=PROJ AND status='To Do'"
    jira_tool.py transitions PROJ-12345
    jira_tool.py link PROJ-12345 PROJ-12346 --type Relates
    jira_tool.py mine --limit 10
    jira_tool.py board 1
    jira_tool.py board-config 1
    jira_tool.py board-filter 1
    jira_tool.py board-issues 1 --limit 20
    jira_tool.py board-quickfilters 1
    jira_tool.py review-queue --limit 30
    jira_tool.py review-queue --board 0
"""

import sys
import os
import argparse
from datetime import datetime

# Add the integrations directory to the path to import jira_client
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from jira_client import JiraClient
from markdown_to_adf import markdown_to_adf


def format_datetime(dt_string: str) -> str:
    """Format ISO datetime string to readable format"""
    if not dt_string:
        return "N/A"
    try:
        dt = datetime.fromisoformat(dt_string.replace('Z', '+00:00'))
        return dt.strftime('%Y-%m-%d %H:%M')
    except:
        return dt_string


def cmd_get(client: JiraClient, args: argparse.Namespace) -> int:
    """Get and display ticket information"""
    try:
        ticket = client.get_ticket(args.ticket_id)
        
        print(f"\n{'='*80}")
        flagged_indicator = " 🚩 BLOCKER" if ticket.get('flagged') else ""
        print(f"  {ticket['key']}{flagged_indicator}: {ticket['summary']}")
        print(f"{'='*80}")
        print(f"Status:       {ticket['status']}")
        print(f"Type:         {ticket['issue_type']}")
        print(f"Priority:     {ticket['priority']}")
        print(f"Assignee:     {ticket['assignee'] or 'Unassigned'}")
        print(f"Reporter:     {ticket['reporter']}")
        print(f"Created:      {format_datetime(ticket['created'])}")
        print(f"Updated:      {format_datetime(ticket['updated'])}")
        if ticket.get('flagged'):
            print(f"⚠️  FLAGGED:    HIGH PRIORITY BLOCKER")
        
        if ticket['labels']:
            print(f"Labels:       {', '.join(ticket['labels'])}")
        
        if ticket['components']:
            print(f"Components:   {', '.join(ticket['components'])}")
        
        if ticket['fix_versions']:
            print(f"Fix Versions: {', '.join(ticket['fix_versions'])}")
        
        if ticket['description']:
            print(f"\nDescription:")
            print(f"{'-'*80}")
            # Handle description (could be plain text or ADF format)
            desc = ticket['description']
            if isinstance(desc, dict):
                # ADF format - try to extract text
                def extract_text(node):
                    if isinstance(node, dict):
                        if node.get('type') == 'text':
                            return node.get('text', '')
                        elif node.get('type') == 'hardBreak':
                            return '\n'
                        elif 'content' in node:
                            text = ''.join(extract_text(child) for child in node['content'])
                            if node.get('type') in ('paragraph', 'heading', 'listItem', 'codeBlock', 'tableRow'):
                                text += '\n'
                            return text
                    return ''
                desc = extract_text(desc)
            if getattr(args, 'full', False):
                print(desc)
            else:
                print(desc[:500] + ('...' if len(desc) > 500 else ''))
        
        print(f"{'='*80}\n")
        
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_status(client: JiraClient, args: argparse.Namespace) -> int:
    """Update ticket status"""
    try:
        print(f"Updating {args.ticket_id} status to '{args.new_status}'...")
        client.update_status(args.ticket_id, args.new_status, comment=args.comment, branch=args.branch)
        print(f"✓ Successfully updated {args.ticket_id} to '{args.new_status}'")
        if args.comment:
            print(f"✓ Comment added with transition")
        if args.branch:
            print(f"✓ Branch set to '{args.branch}'")
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_comment(client: JiraClient, args: argparse.Namespace) -> int:
    """Add comment to ticket"""
    try:
        print(f"Adding comment to {args.ticket_id}...")
        comment = client.add_comment(args.ticket_id, args.message)
        print(f"✓ Comment added successfully by {comment['author']} at {format_datetime(comment['created'])}")
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_attach(client: JiraClient, args: argparse.Namespace) -> int:
    """Attach one or more files to a ticket"""
    try:
        exit_code = 0
        for file_path in args.file_paths:
            print(f"Attaching {file_path} to {args.ticket_id}...")
            result = client.add_attachment(args.ticket_id, file_path)
            print(f"✓ Attached '{result['filename']}' ({result['size']} bytes, id={result['id']})")
        return exit_code
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_get_comments(client: JiraClient, args: argparse.Namespace) -> int:
    """List comments on a ticket"""
    try:
        comments = client.get_comments(args.ticket_id, max_results=args.limit)
        if not comments:
            print(f"No comments on {args.ticket_id}")
            return 0
        print(f"\n{len(comments)} comment(s) on {args.ticket_id}:\n")
        for c in comments:
            print(f"{'='*80}")
            print(f"ID: {c.get('id')}  |  {format_datetime(c.get('created') or '')}  |  {c.get('author')}")
            print(f"{'-'*80}")
            body = c.get("body") or ""
            print(body if body else "(empty body)")
            print()
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_edit_comment(client: JiraClient, args: argparse.Namespace) -> int:
    """Edit an existing comment on a ticket (update in-place)"""
    try:
        print(f"Editing comment {args.comment_id} on {args.ticket_id}...")
        result = client.edit_comment(args.ticket_id, args.comment_id, args.message)
        print(f"✓ Comment {args.comment_id} updated successfully at {format_datetime(result.get('updated', ''))}")
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_set_field(client: JiraClient, args: argparse.Namespace) -> int:
    """Set a field value on a ticket"""
    try:
        value_display = f"['{args.value}']" if args.array else f"'{args.value}'"
        print(f"Setting field '{args.field_id}' on {args.ticket_id} to {value_display}...")
        client.update_field(args.ticket_id, args.field_id, args.value, is_array=args.array)
        print(f"✓ Successfully updated field '{args.field_id}' on {args.ticket_id}")
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_edit(client: JiraClient, args: argparse.Namespace) -> int:
    """Edit a ticket's summary, description, issue type, priority or assignee"""
    fields = {}
    if args.summary:
        fields['summary'] = args.summary
    if args.description:
        fields['description'] = markdown_to_adf(args.description) if args.markdown else args.description
    if args.issue_type:
        fields['issuetype'] = {'name': args.issue_type}
    if args.priority:
        fields['priority'] = {'name': args.priority}
    if args.unassign:
        fields['assignee'] = None
    if not fields:
        print("Error: nothing to change", file=sys.stderr)
        return 1
    try:
        client.update_fields(args.ticket_id, fields)
        print(f"✓ Updated {', '.join(fields)} on {args.ticket_id}")
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_search(client: JiraClient, args: argparse.Namespace) -> int:
    """Search tickets using JQL"""
    try:
        print(f"Searching: {args.jql}")
        tickets = client.search_tickets(args.jql, max_results=args.limit)
        
        if not tickets:
            print("No tickets found.")
            return 0
        
        print(f"\nFound {len(tickets)} ticket(s):\n")
        print(f"{'Key':<15} {'Status':<15} {'Priority':<10} {'Summary':<50}")
        print(f"{'-'*15} {'-'*15} {'-'*10} {'-'*50}")
        
        for ticket in tickets:
            summary = ticket['summary'][:47] + '...' if len(ticket['summary']) > 50 else ticket['summary']
            print(f"{ticket['key']:<15} {ticket['status'] or '-':<15} {ticket['priority'] or '-':<10} {summary}")
        
        print()
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_transitions(client: JiraClient, args: argparse.Namespace) -> int:
    """Show available status transitions"""
    try:
        transitions = client.get_transitions(args.ticket_id)
        
        if not transitions:
            print(f"No transitions available for {args.ticket_id}")
            return 0
        
        print(f"\nAvailable transitions for {args.ticket_id}:")
        print(f"{'Transition Name':<30} {'To Status':<20}")
        print(f"{'-'*30} {'-'*20}")
        
        for transition in transitions:
            print(f"{transition['name']:<30} {transition['to_status']:<20}")
        
        print()
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_link(client: JiraClient, args: argparse.Namespace) -> int:
    """Link two JIRA tickets"""
    try:
        client.link_issues(args.inward_key, args.outward_key, args.link_type)
        print(f"✓ Linked {args.inward_key} and {args.outward_key} ({args.link_type})")
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_create(client: JiraClient, args: argparse.Namespace) -> int:
    """Create a new JIRA ticket"""
    try:
        print(f"Creating {args.issue_type} in {args.project}...")
        
        result = client.create_ticket(
            project_key=args.project,
            summary=args.summary,
            issue_type=args.issue_type,
            description=markdown_to_adf(args.description) if args.description and args.markdown else args.description,
            assignee_account_id=args.assignee if args.assignee else None,
            project_team_id=args.team if args.team else None,
            acceptance_criteria=getattr(args, 'acceptance_criteria', None) or None,
            parent_key=getattr(args, 'parent', None) or None,
        )
        
        print(f"✓ Created {result['key']}")
        print(f"URL: {client.base_url}/browse/{result['key']}")
        
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_mine(client: JiraClient, args: argparse.Namespace) -> int:
    """Show my open tickets"""
    try:
        print("Fetching your open tickets...")
        tickets = client.get_my_open_tickets(max_results=args.limit)
        
        if not tickets:
            print("No open tickets assigned to you.")
            return 0
        
        print(f"\nYou have {len(tickets)} open ticket(s):\n")
        print(f"{'Key':<15} {'Status':<15} {'Priority':<10} {'Summary':<50}")
        print(f"{'-'*15} {'-'*15} {'-'*10} {'-'*50}")
        
        for ticket in tickets:
            summary = ticket['summary'][:47] + '...' if len(ticket['summary']) > 50 else ticket['summary']
            priority = ticket['priority'] or 'None'
            status = ticket['status'] or 'Unknown'
            print(f"{ticket['key']:<15} {status:<15} {priority:<10} {summary}")
        
        print()
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_board(client: JiraClient, args: argparse.Namespace) -> int:
    """Get board information"""
    try:
        print(f"Fetching board {args.board_id}...")
        board = client.get_board(args.board_id)
        
        print(f"\n{'='*80}")
        print(f"  Board #{board['id']}: {board['name']}")
        print(f"{'='*80}")
        print(f"Type:         {board['type']}")
        
        location = board.get('location', {})
        if location:
            print(f"Project:      {location.get('projectName', 'N/A')}")
            print(f"Project Key:  {location.get('projectKey', 'N/A')}")
        
        print(f"{'='*80}\n")
        
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_board_config(client: JiraClient, args: argparse.Namespace) -> int:
    """Get board configuration"""
    try:
        print(f"Fetching configuration for board {args.board_id}...")
        config = client.get_board_configuration(args.board_id)
        
        print(f"\n{'='*80}")
        print(f"  Board Configuration: {config['name']}")
        print(f"{'='*80}")
        print(f"Board ID:     {config['id']}")
        print(f"Type:         {config['type']}")
        
        if config['columns']:
            print(f"\nColumns ({len(config['columns'])}):")
            print(f"{'-'*80}")
            for col in config['columns']:
                print(f"  • {col['name']}")
                print(f"    Status Count: {col['status_count']}")
                if col['status_ids']:
                    status_ids_str = ', '.join(col['status_ids'][:5])  # Show first 5 IDs
                    if len(col['status_ids']) > 5:
                        status_ids_str += f" ... and {len(col['status_ids']) - 5} more"
                    print(f"    Status IDs: {status_ids_str}")
        
        filter_info = config.get('filter', {})
        if filter_info:
            print(f"\nFilter:")
            print(f"  ID:   {filter_info.get('id')}")
            print(f"  Name: {filter_info.get('name')}")
        
        print(f"{'='*80}\n")
        
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_board_filter(client: JiraClient, args: argparse.Namespace) -> int:
    """Get board filter and JQL"""
    try:
        print(f"Fetching filter for board {args.board_id}...")
        filter_data = client.get_board_filter(args.board_id)
        
        if filter_data.get('error'):
            print(f"\nError: {filter_data['error']}")
            return 1
        
        print(f"\n{'='*80}")
        print(f"  Board Filter: {filter_data['filter_name']}")
        print(f"{'='*80}")
        print(f"Filter ID:    {filter_data['filter_id']}")
        print(f"Owner:        {filter_data['owner']}")
        
        if filter_data.get('description'):
            print(f"Description:  {filter_data['description']}")
        
        print(f"\nJQL Query:")
        print(f"{'-'*80}")
        print(f"{filter_data['jql']}")
        print(f"{'='*80}\n")
        
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_board_issues(client: JiraClient, args: argparse.Namespace) -> int:
    """Get issues on board"""
    try:
        print(f"Fetching issues from board {args.board_id}...")
        issues = client.get_board_issues(args.board_id, max_results=args.limit)
        
        if not issues:
            print("No issues found on this board.")
            return 0
        
        print(f"\nFound {len(issues)} issue(s):\n")
        print(f"{'Key':<15} {'Type':<12} {'Status':<15} {'Priority':<10} {'Assignee':<20} {'Summary':<30}")
        print(f"{'-'*15} {'-'*12} {'-'*15} {'-'*10} {'-'*20} {'-'*30}")
        
        for issue in issues:
            summary = issue['summary'][:27] + '...' if len(issue['summary']) > 30 else issue['summary']
            assignee = issue['assignee'][:17] + '...' if issue['assignee'] and len(issue['assignee']) > 20 else (issue['assignee'] or 'Unassigned')
            issue_type = issue['issue_type'][:9] + '...' if len(issue['issue_type']) > 12 else issue['issue_type']
            
            flag = ' 🚩' if issue.get('flagged') else ''
            print(f"{issue['key']:<15} {issue_type:<12} {issue['status']:<15} {issue['priority']:<10} {assignee:<20} {summary}{flag}")
        
        print()
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_review_queue(client: JiraClient, args: argparse.Namespace) -> int:
    """In Review tickets assigned to others (scoped by board filter or the configured project)."""
    try:
        board_id = args.board if args.board is not None else client.review_board_id
        label = f"project = {client.project_key}" if board_id == 0 else f"board {board_id} filter"
        print(f"Fetching review queue ({label})...")
        issues = client.get_review_queue_tickets(board_id, max_results=args.limit)

        if not issues:
            print("No tickets found in review queue for this scope.")
            return 0

        print(f"\n{len(issues)} ticket(s) with status In Review (not assigned to you):\n")
        print(f"{'Key':<15} {'Type':<12} {'Priority':<10} {'Assignee':<20} {'Summary':<30}")
        print(f"{'-'*15} {'-'*12} {'-'*10} {'-'*20} {'-'*30}")

        for issue in issues:
            summary = issue["summary"][:27] + "..." if issue.get("summary") and len(issue["summary"]) > 30 else (issue.get("summary") or "")
            assignee = issue.get("assignee") or "Unassigned"
            if len(assignee) > 20:
                assignee = assignee[:17] + "..."
            itype = issue.get("issue_type") or ""
            if len(itype) > 12:
                itype = itype[:9] + "..."
            pri = (issue.get("priority") or "")[:10]
            flag = " 🚩" if issue.get("flagged") else ""
            print(f"{issue['key']:<15} {itype:<12} {pri:<10} {assignee:<20} {summary}{flag}")

        print()
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def cmd_board_quickfilters(client: JiraClient, args: argparse.Namespace) -> int:
    """Get quick filters for board"""
    try:
        print(f"Fetching quick filters for board {args.board_id}...")
        filters = client.get_board_quick_filters(args.board_id)
        
        if not filters:
            print("No quick filters found for this board.")
            return 0
        
        print(f"\n{'='*80}")
        print(f"  Board Quick Filters ({len(filters)} filters)")
        print(f"{'='*80}\n")
        
        # Group filters by common patterns
        for qf in filters:
            name = qf['name']
            desc = qf['description']
            jql = qf['jql']
            
            print(f"{qf['position'] + 1:2}. {name}")
            if desc:
                print(f"    Description: {desc}")
            print(f"    JQL: {jql[:100]}{'...' if len(jql) > 100 else ''}")
            print()
        
        print(f"{'='*80}\n")
        
        return 0
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1


def main():
    """Main CLI entry point"""
    parser = argparse.ArgumentParser(
        description='JIRA CLI Tool',
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  %(prog)s get PROJ-12345
  %(prog)s status PROJ-12345 "In Progress"
  %(prog)s status PROJ-12345 "PR Created" --comment "PR created"
  %(prog)s set-field PROJ-12345 customfield_00001 "integration" --array
  %(prog)s comment PROJ-12345 "Updated API endpoints"
  %(prog)s get-comments PROJ-12345 --limit 20
  %(prog)s search "project=PROJ AND status='To Do'"
  %(prog)s transitions PROJ-12345
  %(prog)s link PROJ-12345 PROJ-12346 --type Relates
  %(prog)s mine --limit 10
  %(prog)s board 1
  %(prog)s board-config 1
  %(prog)s board-filter 1
  %(prog)s board-issues 1 --limit 20
  %(prog)s board-quickfilters 1
  %(prog)s review-queue --limit 30
  %(prog)s review-queue --board 0
        """
    )
    
    subparsers = parser.add_subparsers(dest='command', help='Command to execute')
    subparsers.required = True
    
    # Get command
    parser_get = subparsers.add_parser('get', help='Get ticket information')
    parser_get.add_argument('ticket_id', help='JIRA ticket ID (e.g., PROJ-12345)')
    parser_get.add_argument('--full', action='store_true', help='Print the whole description instead of the first 500 characters')
    parser_get.set_defaults(func=cmd_get)
    
    # Status command
    parser_status = subparsers.add_parser('status', help='Update ticket status')
    parser_status.add_argument('ticket_id', help='JIRA ticket ID')
    parser_status.add_argument('new_status', help='New status (e.g., "In Progress")')
    parser_status.add_argument('--comment', '-c', help='Optional comment to add with transition')
    parser_status.add_argument('--branch', '-b', help='Optional branch name (required for PR Created; needs "fields"."branch" in jira_config.json)')
    parser_status.set_defaults(func=cmd_status)
    
    # Comment command
    parser_comment = subparsers.add_parser('comment', help='Add comment to ticket')
    parser_comment.add_argument('ticket_id', help='JIRA ticket ID')
    parser_comment.add_argument('message', help='Comment text')
    parser_comment.set_defaults(func=cmd_comment)

    parser_get_comments = subparsers.add_parser('get-comments', help='List comments on ticket')
    parser_get_comments.add_argument('ticket_id', help='JIRA ticket ID')
    parser_get_comments.add_argument('--limit', type=int, default=50, help='Max comments (default: 50)')
    parser_get_comments.set_defaults(func=cmd_get_comments)

    # Attach command
    parser_attach = subparsers.add_parser('attach', help='Attach file(s) to a ticket')
    parser_attach.add_argument('ticket_id', help='JIRA ticket ID')
    parser_attach.add_argument('file_paths', nargs='+', help='One or more file paths to attach')
    parser_attach.set_defaults(func=cmd_attach)

    # Edit comment command
    parser_edit_comment = subparsers.add_parser('edit-comment', help='Edit an existing comment (update in-place)')
    parser_edit_comment.add_argument('ticket_id', help='JIRA ticket ID')
    parser_edit_comment.add_argument('comment_id', help='Comment ID to edit')
    parser_edit_comment.add_argument('message', help='New comment text')
    parser_edit_comment.set_defaults(func=cmd_edit_comment)
    
    # Set field command
    parser_set_field = subparsers.add_parser('set-field', help='Set a field value')
    parser_set_field.add_argument('ticket_id', help='JIRA ticket ID')
    parser_set_field.add_argument('field_id', help='Field ID (e.g., customfield_00001 for branch)')
    parser_set_field.add_argument('value', help='Value to set')
    parser_set_field.add_argument('--array', '-a', action='store_true', help='Wrap value in array (for multi-value fields)')
    parser_set_field.set_defaults(func=cmd_set_field)
    
    # Search command
    parser_search = subparsers.add_parser('search', help='Search tickets with JQL')
    parser_search.add_argument('jql', help='JQL query string')
    parser_search.add_argument('--limit', type=int, default=50, help='Max results (default: 50)')
    parser_search.set_defaults(func=cmd_search)
    
    # Transitions command
    parser_transitions = subparsers.add_parser('transitions', help='Show available transitions')
    parser_transitions.add_argument('ticket_id', help='JIRA ticket ID')
    parser_transitions.set_defaults(func=cmd_transitions)
    
    # Create command
    parser_create = subparsers.add_parser('create', help='Create a new ticket')
    parser_create.add_argument('--project', '-p', required=True, help='Project key (e.g., PROJ)')
    parser_create.add_argument('--summary', '-s', required=True, help='Ticket summary/title')
    parser_create.add_argument('--type', '-t', dest='issue_type', default='Story', help='Issue type (default: Story)')
    parser_create.add_argument('--description', '-d', help='Ticket description')
    parser_create.add_argument('--assignee', '-a', help='Assignee account ID')
    parser_create.add_argument('--team', help='Project Team ID (the value id for the Project Team field; needs "fields"."project_team" in jira_config.json)')
    parser_create.add_argument('--acceptance-criteria', dest='acceptance_criteria', help='Markdown for the Acceptance Criteria field (needs "fields"."acceptance_criteria" in jira_config.json), kept out of the description')
    parser_create.add_argument('--parent', help='Parent ticket key, needed for sub-tasks (e.g. --type Sub-task --parent PROJ-12345)')
    parser_create.add_argument('--markdown', action='store_true', help='Render the description as Markdown (headings, lists, tables) instead of one plain paragraph')
    parser_create.set_defaults(func=cmd_create)

    # Edit command
    parser_edit = subparsers.add_parser('edit', help='Edit summary, description, type, priority or assignee')
    parser_edit.add_argument('ticket_id', help='JIRA ticket ID')
    parser_edit.add_argument('--summary', '-s', help='New summary/title')
    parser_edit.add_argument('--description', '-d', help='New description (replaces the old one)')
    parser_edit.add_argument('--markdown', action='store_true', help='Render the description as Markdown')
    parser_edit.add_argument('--type', '-t', dest='issue_type', help='New issue type name (Jira only allows a change within the same level, e.g. Sub-task to Bug-Subtask)')
    parser_edit.add_argument('--priority', help='Priority name (e.g. "P4 - Low")')
    parser_edit.add_argument('--unassign', action='store_true', help='Remove the assignee')
    parser_edit.set_defaults(func=cmd_edit)

    # Link command
    parser_link = subparsers.add_parser('link', help='Link two tickets')
    parser_link.add_argument('inward_key', help='Inward ticket (e.g. the one that "is blocked by")')
    parser_link.add_argument('outward_key', help='Outward ticket (e.g. the one that "blocks")')
    parser_link.add_argument('--type', dest='link_type', default='Relates', help='Link type name (default: Relates)')
    parser_link.set_defaults(func=cmd_link)
    
    # Mine command
    parser_mine = subparsers.add_parser('mine', help='Show my open tickets')
    parser_mine.add_argument('--limit', type=int, default=20, help='Max results (default: 20)')
    parser_mine.set_defaults(func=cmd_mine)
    
    # Board command
    parser_board = subparsers.add_parser('board', help='Get board information')
    parser_board.add_argument('board_id', type=int, help='Board ID (e.g., 1)')
    parser_board.set_defaults(func=cmd_board)
    
    # Board config command
    parser_board_config = subparsers.add_parser('board-config', help='Get board configuration')
    parser_board_config.add_argument('board_id', type=int, help='Board ID')
    parser_board_config.set_defaults(func=cmd_board_config)
    
    # Board filter command
    parser_board_filter = subparsers.add_parser('board-filter', help='Get board filter and JQL')
    parser_board_filter.add_argument('board_id', type=int, help='Board ID')
    parser_board_filter.set_defaults(func=cmd_board_filter)
    
    # Board issues command
    parser_board_issues = subparsers.add_parser('board-issues', help='Get issues on board')
    parser_board_issues.add_argument('board_id', type=int, help='Board ID')
    parser_board_issues.add_argument('--limit', type=int, default=50, help='Max results (default: 50)')
    parser_board_issues.set_defaults(func=cmd_board_issues)
    
    # Board quick filters command
    parser_board_quickfilters = subparsers.add_parser('board-quickfilters', help='Get quick filters for board')
    parser_board_quickfilters.add_argument('board_id', type=int, help='Board ID')
    parser_board_quickfilters.set_defaults(func=cmd_board_quickfilters)
    
    parser_review_queue = subparsers.add_parser(
        'review-queue',
        help='In Review tickets for others (board filter + status; default board from jira_config.json)',
    )
    parser_review_queue.add_argument(
        '--board',
        type=int,
        default=None,
        metavar='ID',
        help='JIRA board ID whose saved filter scopes the query (default: review_board_id from jira_config.json, else 0). Use 0 for the configured project only.',
    )
    parser_review_queue.add_argument('--limit', type=int, default=50, help='Max results (default: 50)')
    parser_review_queue.set_defaults(func=cmd_review_queue)
    
    # Parse arguments
    args = parser.parse_args()
    
    # Initialize client and execute command
    try:
        client = JiraClient()
        return args.func(client, args)
    except Exception as e:
        print(f"Error initializing JIRA client: {e}", file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())

