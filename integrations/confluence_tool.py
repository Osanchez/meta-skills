#!/usr/bin/env python3
"""
Confluence CLI Tool for Documentation
Quick commands for reading and searching Confluence pages
"""

import argparse
import json
import sys
from typing import Optional

try:
    from confluence_client import get_client
except ImportError:
    # Handle running from different directory
    import os
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from confluence_client import get_client


def cmd_get_page(args):
    """Get a page by ID or title"""
    instance = 'cloud' if args.cloud else 'server'
    client = get_client(instance=instance)
    
    if args.page_id:
        page = client.get_page_by_id(
            args.page_id,
            expand=['body.storage', 'body.view', 'version', 'space']
        )
    elif args.title and args.space:
        page = client.get_page_by_title(
            args.space,
            args.title,
            expand=['body.storage', 'body.view', 'version', 'space']
        )
        if not page:
            print(f"Page not found: '{args.title}' in space {args.space}")
            return
    else:
        print("Error: Must provide either --id or both --title and --space")
        return
    
    print(f"Page: {page['title']}")
    print(f"Space: {page['space']['name']} ({page['space']['key']})")
    print(f"Version: {page['version']['number']}")
    print(f"URL: {client.base_url}{page['_links']['webui']}")
    print()
    
    if args.content:
        content_type = 'view' if args.html else 'storage'
        content = page.get('body', {}).get(content_type, {}).get('value', '')
        print("Content:")
        print("=" * 70)
        print(content)
    
    if args.json:
        print("\nFull JSON:")
        print(json.dumps(page, indent=2))


def cmd_search(args):
    """Search Confluence"""
    instance = 'cloud' if args.cloud else 'server'
    client = get_client(instance=instance)
    
    if args.cql:
        # Use raw CQL
        results = client.search(args.cql, limit=args.limit)
    else:
        # Text search
        results = client.search_text(args.query, space_key=args.space, limit=args.limit)
    
    if not results:
        print("No results found")
        return
    
    print(f"\n{len(results)} Result(s):\n")
    for page in results:
        print(f"  {page['title']}")
        print(f"    Space: {page['space']['key']}")
        print(f"    URL: {client.base_url}{page['_links']['webui']}")
        if 'excerpt' in page:
            excerpt = page['excerpt'].replace('<span class="highlight">', '').replace('</span>', '')
            print(f"    {excerpt[:100]}...")
        print()


def cmd_list_space(args):
    """List pages in a space"""
    instance = 'cloud' if args.cloud else 'server'
    client = get_client(instance=instance)
    
    print(f"Fetching pages from space {args.space}...")
    pages = client.list_pages_in_space(args.space, limit=args.limit)
    
    if not pages:
        print("No pages found")
        return
    
    print(f"\n{len(pages)} Page(s) in {args.space}:\n")
    for page in pages:
        print(f"  {page['title']}")
        print(f"    ID: {page['id']}")
        print(f"    URL: {client.base_url}{page['_links']['webui']}")
        print()


def cmd_get_content(args):
    """Get page content"""
    instance = 'cloud' if args.cloud else 'server'
    client = get_client(instance=instance)
    
    content = client.get_page_content(
        args.page_id,
        representation='view' if args.html else 'storage'
    )
    
    print(content)


def cmd_space_info(args):
    """Get space information"""
    instance = 'cloud' if args.cloud else 'server'
    client = get_client(instance=instance)
    
    space = client.get_space_info(args.space)
    
    print(f"Space: {space['name']}")
    print(f"Key: {space['key']}")
    print(f"Type: {space['type']}")
    if 'description' in space:
        print(f"Description: {space['description'].get('plain', {}).get('value', 'N/A')}")
    print(f"URL: {client.base_url}{space['_links']['webui']}")


def main():
    parser = argparse.ArgumentParser(
        description="Confluence CLI Tool for Documentation",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  # Get page by ID
  %(prog)s get --id 123456
  
  # Get page by title and space
  %(prog)s get --space DOCS --title "Deployment steps for the web service"
  
  # Get page with content
  %(prog)s get --id 123456 --content
  
  # Search for text
  %(prog)s search "deployment steps"
  
  # Search in specific space
  %(prog)s search "deployment" --space DOCS
  
  # Search with CQL
  %(prog)s search --cql 'type=page AND space=DOCS AND title~"deployment"'
  
  # List pages in space
  %(prog)s list-space DOCS
  
  # Get space info
  %(prog)s space-info DOCS
  
  # Get page content only
  %(prog)s content 123456
        """
    )
    
    subparsers = parser.add_subparsers(dest='command', help='Command to execute')
    
    # Get page
    get_parser = subparsers.add_parser('get', help='Get a page by ID or title')
    get_parser.add_argument('--id', dest='page_id', help='Page ID')
    get_parser.add_argument('--title', help='Page title')
    get_parser.add_argument('--space', help='Space key (required with --title)')
    get_parser.add_argument('--content', action='store_true', help='Show page content')
    get_parser.add_argument('--html', action='store_true', help='Show HTML content (default: storage format)')
    get_parser.add_argument('--json', action='store_true', help='Show full JSON response')
    get_parser.add_argument('--cloud', action='store_true', help='Use Confluence Cloud (default: Server)')
    get_parser.set_defaults(func=cmd_get_page)
    
    # Search
    search_parser = subparsers.add_parser('search', help='Search Confluence')
    search_parser.add_argument('query', nargs='?', help='Search query text')
    search_parser.add_argument('--cql', help='Use CQL query instead of text search')
    search_parser.add_argument('--space', help='Limit search to specific space')
    search_parser.add_argument('--limit', type=int, default=25, help='Maximum results (default: 25)')
    search_parser.add_argument('--cloud', action='store_true', help='Use Confluence Cloud (default: Server)')
    search_parser.set_defaults(func=cmd_search)
    
    # List space
    list_parser = subparsers.add_parser('list-space', help='List pages in a space')
    list_parser.add_argument('space', help='Space key')
    list_parser.add_argument('--limit', type=int, default=50, help='Maximum results (default: 50)')
    list_parser.add_argument('--cloud', action='store_true', help='Use Confluence Cloud (default: Server)')
    list_parser.set_defaults(func=cmd_list_space)
    
    # Get content
    content_parser = subparsers.add_parser('content', help='Get page content only')
    content_parser.add_argument('page_id', help='Page ID')
    content_parser.add_argument('--html', action='store_true', help='Get HTML content (default: storage format)')
    content_parser.add_argument('--cloud', action='store_true', help='Use Confluence Cloud (default: Server)')
    content_parser.set_defaults(func=cmd_get_content)
    
    # Space info
    space_parser = subparsers.add_parser('space-info', help='Get space information')
    space_parser.add_argument('space', help='Space key')
    space_parser.add_argument('--cloud', action='store_true', help='Use Confluence Cloud (default: Server)')
    space_parser.set_defaults(func=cmd_space_info)
    
    args = parser.parse_args()
    
    if not args.command:
        parser.print_help()
        sys.exit(1)
    
    try:
        args.func(args)
    except Exception as e:
        print(f"\n✗ Error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()

