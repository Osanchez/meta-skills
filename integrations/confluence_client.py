#!/usr/bin/env python3
"""
Confluence API Client for Documentation Access
Read-only client for searching and reading Confluence pages
"""

import json
import os
import sys
from base64 import b64encode
from typing import Dict, List, Optional, Any

try:
    import requests
except ImportError:
    print("Error: requests library not installed")
    print("Please run: pip install requests")
    sys.exit(1)

from config_paths import _find_config_file


class ConfluenceClient:
    """Client for interacting with Confluence Cloud or Server REST API (read-only)"""
    
    def __init__(self, base_url: str, email: str, api_token: str, is_cloud: bool = False):
        """
        Initialize Confluence client
        
        Args:
            base_url: Confluence base URL
            email: Your email address (for Cloud Basic auth)
            api_token: API token (Cloud) or Personal Access Token (Server)
            is_cloud: True for Confluence Cloud, False for Server/self-hosted
        """
        self.base_url = base_url.rstrip('/')
        self.email = email
        self.api_token = api_token
        self.is_cloud = is_cloud
        
        # Set authentication based on instance type
        if is_cloud:
            # Confluence Cloud uses Basic auth with email:token
            auth_string = f"{email}:{api_token}"
            auth_bytes = auth_string.encode('ascii')
            auth_b64 = b64encode(auth_bytes).decode('ascii')
            self.headers = {
                "Authorization": f"Basic {auth_b64}",
                "Accept": "application/json"
            }
        else:
            # Confluence Server/self-hosted uses Bearer token
            self.headers = {
                "Authorization": f"Bearer {api_token}",
                "Accept": "application/json"
            }
    
    def _make_request(self, method: str, endpoint: str, params: Optional[Dict] = None) -> Dict:
        """Make HTTP request to Confluence API"""
        url = f"{self.base_url}{endpoint}"
        
        try:
            if method == "GET":
                response = requests.get(url, headers=self.headers, params=params)
            else:
                raise ValueError(f"Unsupported HTTP method: {method} (read-only client)")
            
            response.raise_for_status()
            
            # Check if response is JSON (API might return HTML for auth errors)
            content_type = response.headers.get('Content-Type', '')
            if 'application/json' not in content_type:
                raise ValueError(f"Expected JSON response but got {content_type}. Check authentication.")
            
            return response.json()
        except requests.exceptions.HTTPError as e:
            print(f"HTTP Error: {e}")
            if hasattr(e.response, 'text'):
                print(f"Response: {e.response.text[:500]}")
            raise
        except requests.exceptions.RequestException as e:
            print(f"Request Error: {e}")
            raise
    
    def get_page_by_id(self, page_id: str, expand: Optional[List[str]] = None) -> Dict:
        """
        Get a page by its ID
        
        Args:
            page_id: Page ID
            expand: List of properties to expand (e.g., ['body.storage', 'version', 'space'])
        
        Returns:
            Page details dictionary
        """
        endpoint = f"/rest/api/content/{page_id}"
        params = {}
        
        if expand:
            params['expand'] = ','.join(expand)
        
        return self._make_request("GET", endpoint, params=params)
    
    def get_page_by_title(self, space_key: str, title: str, expand: Optional[List[str]] = None) -> Optional[Dict]:
        """
        Get a page by space key and title
        
        Args:
            space_key: Space key (e.g., 'DOCS')
            title: Page title
            expand: List of properties to expand
        
        Returns:
            Page details dictionary or None if not found
        """
        endpoint = "/rest/api/content"
        params = {
            'type': 'page',
            'spaceKey': space_key,
            'title': title
        }
        
        if expand:
            params['expand'] = ','.join(expand)
        
        response = self._make_request("GET", endpoint, params=params)
        results = response.get('results', [])
        
        return results[0] if results else None
    
    def search(self, cql: str, limit: int = 25, expand: Optional[List[str]] = None) -> List[Dict]:
        """
        Search Confluence using CQL (Confluence Query Language)
        
        Args:
            cql: CQL search query (e.g., 'type=page AND space=DOCS AND title~"deployment"')
            limit: Maximum results to return
            expand: List of properties to expand
        
        Returns:
            List of matching content
        """
        endpoint = "/rest/api/content/search"
        params = {
            'cql': cql,
            'limit': limit
        }
        
        if expand:
            params['expand'] = ','.join(expand)
        
        response = self._make_request("GET", endpoint, params=params)
        return response.get('results', [])
    
    def search_text(self, text: str, space_key: Optional[str] = None, limit: int = 25) -> List[Dict]:
        """
        Search for pages containing specific text
        
        Args:
            text: Text to search for
            space_key: Optional space key to limit search
            limit: Maximum results to return
        
        Returns:
            List of matching pages
        """
        cql = f'type=page AND text~"{text}"'
        if space_key:
            cql += f' AND space={space_key}'
        
        return self.search(cql, limit=limit, expand=['body.view', 'space', 'version'])
    
    def list_pages_in_space(self, space_key: str, limit: int = 50) -> List[Dict]:
        """
        List all pages in a space
        
        Args:
            space_key: Space key (e.g., 'DOCS')
            limit: Maximum results to return
        
        Returns:
            List of pages
        """
        endpoint = "/rest/api/content"
        params = {
            'type': 'page',
            'spaceKey': space_key,
            'limit': limit
        }
        
        all_pages = []
        
        # Handle pagination
        while True:
            response = self._make_request("GET", endpoint, params=params)
            all_pages.extend(response.get('results', []))
            
            # Check for next page
            next_link = response.get('_links', {}).get('next')
            if next_link:
                endpoint = next_link
                params = {}  # URL already has params
            else:
                break
        
        return all_pages
    
    def get_page_content(self, page_id: str, representation: str = 'storage') -> str:
        """
        Get page content in specified format
        
        Args:
            page_id: Page ID
            representation: 'storage' (wiki markup), 'view' (HTML), or 'export_view'
        
        Returns:
            Page content as string
        """
        page = self.get_page_by_id(page_id, expand=[f'body.{representation}'])
        return page.get('body', {}).get(representation, {}).get('value', '')
    
    def get_space_info(self, space_key: str) -> Dict:
        """
        Get information about a space
        
        Args:
            space_key: Space key (e.g., 'DOCS')
        
        Returns:
            Space details dictionary
        """
        endpoint = f"/rest/api/space/{space_key}"
        return self._make_request("GET", endpoint)


def load_config() -> Dict[str, Any]:
    """Load Confluence configuration from jira_config.json"""
    config_path = _find_config_file('jira_config.json')
    
    with open(config_path, 'r') as f:
        config = json.load(f)
    
    return config


def get_client(instance: str = 'server') -> ConfluenceClient:
    """
    Get configured Confluence client
    
    Args:
        instance: 'cloud' for Atlassian Cloud or 'server' for on-premises Server (default)
    
    Returns:
        Configured ConfluenceClient
    """
    config = load_config()
    email = config.get('email', '')
    
    if instance == 'cloud':
        # Confluence Cloud (example.atlassian.net)
        if 'confluence_cloud_url' not in config:
            raise ValueError("Confluence Cloud URL not configured in jira_config.json")
        
        return ConfluenceClient(
            base_url=config['confluence_cloud_url'],
            email=email,
            api_token=config['api_token'],  # Uses same token as JIRA
            is_cloud=True
        )
    else:
        # Confluence Server (confluence.example.com)
        if 'confluence_server_url' not in config or 'confluence_server_token' not in config:
            raise ValueError("Confluence Server credentials not configured in jira_config.json")
        
        return ConfluenceClient(
            base_url=config['confluence_server_url'],
            email=email,
            api_token=config['confluence_server_token'],
            is_cloud=False
        )


if __name__ == "__main__":
    # Simple test
    try:
        client = get_client()
        print(f"✓ Confluence client initialized for {client.base_url}")
    except Exception as e:
        print(f"✗ Error: {e}")
        sys.exit(1)

