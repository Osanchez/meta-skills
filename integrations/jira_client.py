#!/usr/bin/env python3
"""
JIRA API Client
Provides functions to interact with JIRA tickets via REST API
"""

import json
import os
import re
import sys
import requests
from typing import Dict, List, Optional, Any

from config_paths import _find_config_file
from markdown_to_adf import markdown_to_adf


def _strip_order_by_from_jql(jql: str) -> str:
    """Remove trailing ORDER BY ... clause from JQL (case-insensitive)."""
    if not jql:
        return jql
    match = re.search(r"\s+ORDER\s+BY\s", jql, re.IGNORECASE)
    if match:
        return jql[: match.start()].strip()
    return jql.strip()


class JiraClient:
    """Client for interacting with JIRA REST API"""
    
    def __init__(self, config_path: Optional[str] = None):
        """
        Initialize JIRA client with configuration
        
        Args:
            config_path: Path to jira_config.json (defaults to the file found by config_paths)
        """
        if config_path is None:
            config_path = _find_config_file('jira_config.json')
        
        self.config_path = config_path
        self.config = self._load_config()
        self.base_url = self.config['jira_url'].rstrip('/')
        self.email = self.config['email']
        self.api_token = self.config['api_token']
        self.auth = (self.email, self.api_token)
        self.headers = {
            'Accept': 'application/json',
            'Content-Type': 'application/json'
        }
    
    def _load_config(self) -> Dict[str, str]:
        """Load JIRA configuration from JSON file"""
        if not os.path.exists(self.config_path):
            raise FileNotFoundError(
                f"JIRA config file not found at: {self.config_path}\n"
                f"Please create it with your JIRA credentials."
            )
        
        with open(self.config_path, 'r') as f:
            config = json.load(f)
        
        required_keys = ['jira_url', 'email', 'api_token']
        missing_keys = [key for key in required_keys if key not in config]
        if missing_keys:
            raise ValueError(f"Missing required config keys: {', '.join(missing_keys)}")
        
        return config
    
    def _field_id(self, key: str) -> str:
        """
        Custom field id for a logical field name, from the optional "fields" object in
        jira_config.json (keys: branch, project_team, acceptance_criteria).

        Raises:
            ValueError: naming the missing key when it is not configured
        """
        fields = self.config.get('fields') or {}
        field_id = fields.get(key) if isinstance(fields, dict) else None
        if not field_id:
            raise ValueError(
                f"Jira custom field '{key}' is not configured: add it under \"fields\" "
                f"in {self.config_path} (e.g. \"fields\": {{\"{key}\": \"customfield_00001\"}})"
            )
        return field_id

    @property
    def review_board_id(self) -> int:
        """Review board id from config ("review_board_id"), default 0 (project scope)."""
        return int(self.config.get('review_board_id', 0))

    @property
    def project_key(self) -> str:
        """Project used when the review board is 0 ("project_key"), default PROJ."""
        return self.config.get('project_key') or 'PROJ'

    def _make_request(self, method: str, endpoint: str, **kwargs) -> requests.Response:
        """
        Make authenticated request to JIRA API
        
        Args:
            method: HTTP method (GET, POST, PUT, etc.)
            endpoint: API endpoint (without base URL)
            **kwargs: Additional arguments to pass to requests
        
        Returns:
            Response object
        
        Raises:
            requests.exceptions.RequestException: On API errors
        """
        url = f"{self.base_url}{endpoint}"
        kwargs['auth'] = self.auth
        kwargs.setdefault('headers', {}).update(self.headers)
        
        try:
            response = requests.request(method, url, **kwargs)
            response.raise_for_status()
            return response
        except requests.exceptions.HTTPError as e:
            error_msg = f"JIRA API Error: {e}"
            try:
                error_detail = response.json()
                if 'errorMessages' in error_detail:
                    error_msg += f"\n{', '.join(error_detail['errorMessages'])}"
                if 'errors' in error_detail:
                    error_msg += f"\n{json.dumps(error_detail['errors'], indent=2)}"
            except:
                pass
            raise Exception(error_msg)
    
    def get_ticket(self, ticket_id: str) -> Dict[str, Any]:
        """
        Get detailed information about a JIRA ticket
        
        Args:
            ticket_id: JIRA ticket ID (e.g., 'PROJ-12345')
        
        Returns:
            Dictionary with ticket information
        """
        endpoint = f"/rest/api/3/issue/{ticket_id}"
        response = self._make_request('GET', endpoint)
        data = response.json()
        
        # Extract and format key information
        fields = data.get('fields', {})
        
        # Check if ticket is flagged (blocker)
        # Flagged field can be in different places depending on JIRA config
        flagged = False
        if 'customfield_10021' in fields:  # Common flagged field
            flagged = bool(fields.get('customfield_10021'))
        elif 'flagged' in fields:
            flagged = bool(fields.get('flagged'))
        
        return {
            'key': data.get('key'),
            'id': data.get('id'),
            'summary': fields.get('summary'),
            'description': fields.get('description'),
            'status': fields.get('status', {}).get('name'),
            'assignee': fields.get('assignee', {}).get('displayName') if fields.get('assignee') else None,
            'reporter': (fields.get('reporter') or {}).get('displayName'),
            'priority': (fields.get('priority') or {}).get('name'),
            'issue_type': fields.get('issuetype', {}).get('name'),
            'created': fields.get('created'),
            'updated': fields.get('updated'),
            'labels': fields.get('labels', []),
            'components': [c.get('name') for c in fields.get('components', [])],
            'fix_versions': [v.get('name') for v in fields.get('fixVersions', [])],
            'flagged': flagged,  # Whether ticket is flagged as blocker
            'raw': data  # Include full raw data for advanced use
        }
    
    def get_transitions(self, ticket_id: str) -> List[Dict[str, Any]]:
        """
        Get available status transitions for a ticket
        
        Args:
            ticket_id: JIRA ticket ID
        
        Returns:
            List of available transitions with id and name
        """
        endpoint = f"/rest/api/3/issue/{ticket_id}/transitions"
        response = self._make_request('GET', endpoint)
        data = response.json()
        
        transitions = []
        for transition in data.get('transitions', []):
            transitions.append({
                'id': transition.get('id'),
                'name': transition.get('name'),
                'to_status': transition.get('to', {}).get('name')
            })
        
        return transitions
    
    def update_status(self, ticket_id: str, status_name: str, comment: Optional[str] = None, branch: Optional[str] = None) -> bool:
        """
        Update ticket status (transition to new status)
        
        Args:
            ticket_id: JIRA ticket ID
            status_name: Target status name (e.g., 'In Progress', 'Done')
            comment: Optional comment to add with the transition
            branch: Optional branch name (required for some transitions like PR Created)
        
        Returns:
            True if successful
        
        Raises:
            Exception: If status transition is not available or fails
        """
        # Resolve the branch field first so a missing config key fails before any request
        branch_field = self._field_id('branch') if branch else None

        # Get available transitions
        transitions = self.get_transitions(ticket_id)
        
        # Find matching transition
        matching_transition = None
        for transition in transitions:
            if transition['name'].lower() == status_name.lower() or \
               transition['to_status'].lower() == status_name.lower():
                matching_transition = transition
                break
        
        if not matching_transition:
            available = [f"{t['name']} -> {t['to_status']}" for t in transitions]
            raise ValueError(
                f"Status '{status_name}' is not available for {ticket_id}.\n"
                f"Available transitions:\n  " + "\n  ".join(available)
            )
        
        # Execute transition
        endpoint = f"/rest/api/3/issue/{ticket_id}/transitions"
        payload = {
            'transition': {
                'id': matching_transition['id']
            }
        }
        
        # Add comment if provided (required for some transitions)
        if comment:
            if 'update' not in payload:
                payload['update'] = {}
            payload['update']['comment'] = [
                {
                    'add': {
                        'body': {
                            'type': 'doc',
                            'version': 1,
                            'content': [
                                {
                                    'type': 'paragraph',
                                    'content': [
                                        {
                                            'type': 'text',
                                            'text': comment
                                        }
                                    ]
                                }
                            ]
                        }
                    }
                }
            ]
        
        # Add branch field if provided (required for some transitions)
        if branch:
            if 'fields' not in payload:
                payload['fields'] = {}
            payload['fields'][branch_field] = [branch]  # Branch field ID (array of strings)
        
        self._make_request('POST', endpoint, json=payload)
        return True
    
    def add_comment(self, ticket_id: str, comment: str) -> Dict[str, Any]:
        """
        Add a comment to a JIRA ticket.

        The comment text is treated as Markdown and converted to Atlassian
        Document Format (ADF) before posting. Headings, lists, code blocks,
        bold, italic, links, and other common Markdown structures are rendered
        properly in Jira.
        
        Args:
            ticket_id: JIRA ticket ID
            comment: Comment text (Markdown supported)
        
        Returns:
            Comment data including ID and timestamp
        """
        endpoint = f"/rest/api/3/issue/{ticket_id}/comment"
        payload = {
            'body': markdown_to_adf(comment)
        }
        
        response = self._make_request('POST', endpoint, json=payload)
        data = response.json()
        
        return {
            'id': data.get('id'),
            'created': data.get('created'),
            'author': data.get('author', {}).get('displayName'),
            'body': comment
        }

    def edit_comment(self, ticket_id: str, comment_id: str, new_body: str) -> Dict[str, Any]:
        """
        Edit an existing comment on a JIRA ticket (update in-place).

        The new body text is treated as Markdown and converted to Atlassian
        Document Format (ADF) before posting.

        Args:
            ticket_id: JIRA ticket ID (e.g., 'PROJ-12345')
            comment_id: The numeric ID of the comment to edit
            new_body: New comment text (Markdown supported)

        Returns:
            Updated comment data including ID and timestamp
        """
        endpoint = f"/rest/api/3/issue/{ticket_id}/comment/{comment_id}"
        payload = {
            'body': markdown_to_adf(new_body)
        }

        response = self._make_request('PUT', endpoint, json=payload)
        data = response.json()

        return {
            'id': data.get('id'),
            'updated': data.get('updated'),
            'author': data.get('author', {}).get('displayName'),
            'body': new_body
        }

    @staticmethod
    def _adf_body_to_plain(body: Any) -> str:
        """Best-effort plain text from JIRA comment body (ADF or legacy string)."""
        if body is None:
            return ""
        if isinstance(body, str):
            return body

        def extract_text(node: Any) -> str:
            if isinstance(node, dict):
                if node.get("type") == "text":
                    return node.get("text", "") or ""
                if "content" in node:
                    return "".join(extract_text(child) for child in node["content"])
            return ""

        return extract_text(body).strip()

    def get_comments(
        self, ticket_id: str, max_results: int = 50
    ) -> List[Dict[str, Any]]:
        """
        List comments on an issue (newest pagination: fetch pages until max_results total).

        Args:
            ticket_id: JIRA issue key
            max_results: Maximum comments to return (default 50)

        Returns:
            List of dicts with id, author, created, body (plain text)
        """
        endpoint = f"/rest/api/3/issue/{ticket_id}/comment"
        out: List[Dict[str, Any]] = []
        start_at = 0
        page_size = min(100, max(1, max_results))

        while len(out) < max_results:
            params = {"startAt": start_at, "maxResults": page_size}
            response = self._make_request("GET", endpoint, params=params)
            data = response.json()
            batch = data.get("comments") or []
            if not batch:
                break
            for c in batch:
                if len(out) >= max_results:
                    break
                author = (c.get("author") or {}).get("displayName") or "Unknown"
                out.append(
                    {
                        "id": c.get("id"),
                        "author": author,
                        "created": c.get("created"),
                        "body": self._adf_body_to_plain(c.get("body")),
                    }
                )
            total = data.get("total")
            start_at += len(batch)
            if total is not None and start_at >= total:
                break
            if len(batch) < page_size:
                break

        return out

    def update_field(self, ticket_id: str, field_id: str, value: Any, is_array: bool = False) -> bool:
        """
        Update a specific field on a JIRA ticket
        
        Args:
            ticket_id: JIRA ticket ID (e.g., 'PROJ-12345')
            field_id: Field ID (e.g., 'customfield_00001' for branch)
            value: Value to set for the field (string or array)
            is_array: If True, wraps single values in an array (e.g., for branch field)
        
        Returns:
            True if successful
        
        Raises:
            Exception: If update fails
        """
        endpoint = f"/rest/api/3/issue/{ticket_id}"
        
        # If is_array is True and value is not already a list, wrap it
        if is_array and not isinstance(value, list):
            value = [value]
        
        payload = {
            'fields': {
                field_id: value
            }
        }
        
        self._make_request('PUT', endpoint, json=payload)
        return True
    
    def update_fields(self, ticket_id: str, fields: Dict[str, Any]) -> bool:
        """
        Update several fields on a JIRA ticket in one request.

        Args:
            ticket_id: JIRA ticket ID (e.g., 'PROJ-12345')
            fields: Field id -> value, as the REST API expects them (e.g. {'summary': 'x',
                    'issuetype': {'name': 'Bug-Subtask'}, 'assignee': None}). A None assignee
                    unassigns the ticket.

        Returns:
            True if successful
        """
        self._make_request('PUT', f"/rest/api/3/issue/{ticket_id}", json={'fields': fields})
        return True

    def search_tickets(self, jql: str, max_results: int = 50) -> List[Dict[str, Any]]:
        """
        Search for tickets using JQL (JIRA Query Language)
        
        Args:
            jql: JQL query string
            max_results: Maximum number of results to return
        
        Returns:
            List of matching tickets with key information
        """
        endpoint = "/rest/api/3/search/jql"
        params = {
            'jql': jql,
            'maxResults': max_results,
            'fields': 'summary,status,assignee,priority,updated,customfield_10021,flagged,issuetype'
        }
        
        response = self._make_request('GET', endpoint, params=params)
        data = response.json()
        
        tickets = []
        for issue in data.get('issues', []):
            fields = issue.get('fields', {})
            
            # Check if ticket is flagged (blocker)
            flagged = False
            if 'customfield_10021' in fields:  # Common flagged field
                flagged = bool(fields.get('customfield_10021'))
            elif 'flagged' in fields:
                flagged = bool(fields.get('flagged'))
            
            tickets.append({
                'key': issue.get('key'),
                'summary': fields.get('summary'),
                'status': fields.get('status', {}).get('name'),
                'assignee': fields.get('assignee', {}).get('displayName') if fields.get('assignee') else None,
                'priority': (fields.get('priority') or {}).get('name'),
                'issue_type': fields.get('issuetype', {}).get('name'),
                'updated': fields.get('updated'),
                'flagged': flagged
            })
        
        return tickets
    
    def get_my_open_tickets(self, max_results: int = 20) -> List[Dict[str, Any]]:
        """
        Get open tickets assigned to the authenticated user
        
        Args:
            max_results: Maximum number of results
        
        Returns:
            List of open tickets
        """
        jql = "assignee = currentUser() AND status != Done AND status != Closed AND status != Rejected ORDER BY updated DESC"
        return self.search_tickets(jql, max_results)
    
    def get_ticket_by_branch(self, branch_name: str) -> Optional[Dict[str, Any]]:
        """
        Extract ticket ID from branch name and fetch ticket details
        
        Args:
            branch_name: Git branch name (e.g., 'PROJ-12345-feature-name')
        
        Returns:
            Ticket information or None if no ticket ID found
        """
        import re
        match = re.search(r'(PROJ-\d+)', branch_name, re.IGNORECASE)
        if match:
            ticket_id = match.group(1).upper()
            try:
                return self.get_ticket(ticket_id)
            except Exception:
                return None
        return None
    
    def get_board(self, board_id: int) -> Dict[str, Any]:
        """
        Get board details and metadata
        
        Args:
            board_id: JIRA board ID (e.g., 1)
        
        Returns:
            Dictionary with board information including name, type, and location
        """
        endpoint = f"/rest/agile/1.0/board/{board_id}"
        response = self._make_request('GET', endpoint)
        data = response.json()
        
        return {
            'id': data.get('id'),
            'name': data.get('name'),
            'type': data.get('type'),
            'self': data.get('self'),
            'location': data.get('location', {}),
            'raw': data
        }
    
    def get_board_configuration(self, board_id: int) -> Dict[str, Any]:
        """
        Get board configuration including columns, swimlanes, and filters
        
        Args:
            board_id: JIRA board ID
        
        Returns:
            Dictionary with board configuration details
        """
        endpoint = f"/rest/agile/1.0/board/{board_id}/configuration"
        response = self._make_request('GET', endpoint)
        data = response.json()
        
        # Extract column information
        columns = []
        for col in data.get('columnConfig', {}).get('columns', []):
            # Status objects from the API only have id and self, need to fetch names separately
            # For now, just collect the IDs
            status_ids = [s.get('id') for s in col.get('statuses', [])]
            
            # Optionally fetch status names (requires additional API calls)
            # For efficiency, we'll just store IDs and let users query full status info if needed
            columns.append({
                'name': col.get('name'),
                'status_ids': status_ids,
                'status_count': len(status_ids)
            })
        
        return {
            'id': data.get('id'),
            'name': data.get('name'),
            'type': data.get('type'),
            'columns': columns,
            'estimation': data.get('estimation', {}),
            'ranking': data.get('ranking', {}),
            'filter': data.get('filter', {}),
            'sub_query': data.get('subQuery', {}),
            'raw': data
        }
    
    def get_board_filter(self, board_id: int) -> Dict[str, Any]:
        """
        Get the JQL filter that defines which issues appear on the board
        
        Args:
            board_id: JIRA board ID
        
        Returns:
            Dictionary with filter details including JQL query
        """
        # First get board config to find filter ID
        config = self.get_board_configuration(board_id)
        filter_info = config.get('filter', {})
        
        if not filter_info or 'id' not in filter_info:
            return {
                'board_id': board_id,
                'filter_id': None,
                'jql': None,
                'error': 'No filter found for this board'
            }
        
        # Get the filter details
        filter_id = filter_info['id']
        endpoint = f"/rest/api/3/filter/{filter_id}"
        response = self._make_request('GET', endpoint)
        data = response.json()
        
        return {
            'board_id': board_id,
            'filter_id': filter_id,
            'filter_name': data.get('name'),
            'jql': data.get('jql'),
            'description': data.get('description'),
            'owner': data.get('owner', {}).get('displayName'),
            'raw': data
        }
    
    def get_review_queue_tickets(self, board_id: Optional[int] = None, max_results: int = 50) -> List[Dict[str, Any]]:
        """
        Tickets in In Review assigned to others (not current user).

        When board_id is None, the configured "review_board_id" is used (default 0). When it is 0,
        scope is the configured "project_key" (default PROJ) only. Otherwise the board's saved
        filter JQL is combined with status and assignee constraints; any ORDER BY
        in the board filter is stripped before combining.
        """
        if board_id is None:
            board_id = self.review_board_id
        if board_id == 0:
            base_jql = f"project = {self.project_key}"
        else:
            fd = self.get_board_filter(board_id)
            jql = fd.get("jql")
            if not jql:
                raise ValueError(fd.get("error") or f"No JQL found for board {board_id}")
            base_jql = _strip_order_by_from_jql(jql)
        combined = (
            f'({base_jql}) AND status = "In Review" '
            f"AND assignee != currentUser() ORDER BY updated DESC"
        )
        return self.search_tickets(combined, max_results=max_results)
    
    def get_board_issues(self, board_id: int, max_results: int = 50) -> List[Dict[str, Any]]:
        """
        Get all issues on a board
        
        Args:
            board_id: JIRA board ID
            max_results: Maximum number of results to return
        
        Returns:
            List of issues on the board
        """
        endpoint = f"/rest/agile/1.0/board/{board_id}/issue"
        params = {
            'maxResults': max_results,
            'fields': 'summary,status,assignee,priority,updated,issuetype,customfield_10021,flagged'
        }
        
        response = self._make_request('GET', endpoint, params=params)
        data = response.json()
        
        issues = []
        for issue in data.get('issues', []):
            fields = issue.get('fields', {})
            
            # Check if ticket is flagged (blocker)
            flagged = False
            if 'customfield_10021' in fields:
                flagged = bool(fields.get('customfield_10021'))
            elif 'flagged' in fields:
                flagged = bool(fields.get('flagged'))
            
            issues.append({
                'key': issue.get('key'),
                'summary': fields.get('summary'),
                'status': fields.get('status', {}).get('name'),
                'assignee': fields.get('assignee', {}).get('displayName') if fields.get('assignee') else None,
                'priority': (fields.get('priority') or {}).get('name'),
                'issue_type': fields.get('issuetype', {}).get('name'),
                'updated': issue.get('updated'),
                'flagged': flagged
            })
        
        return issues
    
    def get_board_quick_filters(self, board_id: int) -> List[Dict[str, Any]]:
        """
        Get quick filters configured for a board
        
        Args:
            board_id: JIRA board ID
        
        Returns:
            List of quick filters with id, name, jql, and description
        """
        endpoint = f"/rest/agile/1.0/board/{board_id}/quickfilter"
        response = self._make_request('GET', endpoint)
        data = response.json()
        
        quick_filters = []
        for qf in data.get('values', []):
            quick_filters.append({
                'id': qf.get('id'),
                'board_id': qf.get('boardId'),
                'name': qf.get('name'),
                'jql': qf.get('jql'),
                'description': qf.get('description', ''),
                'position': qf.get('position')
            })
        
        return quick_filters
    
    def create_ticket(self, project_key: str, summary: str, issue_type: str = 'Story',
                     description: Optional[str] = None, assignee_account_id: Optional[str] = None,
                     project_team_id: Optional[str] = None,
                     affects_version_ids: Optional[List[str]] = None,
                     acceptance_criteria: Optional[str] = None,
                     parent_key: Optional[str] = None) -> Dict[str, Any]:
        """
        Create a new JIRA ticket

        Args:
            project_key: Project key (e.g., 'PROJ')
            summary: Ticket summary/title
            issue_type: Issue type name (default: 'Story')
            description: Optional description text (plain text or ADF format)
            assignee_account_id: Optional assignee account ID
            project_team_id: Optional Project Team field value ID (e.g., '10000')
                            Note: the Project Team field (config "fields"."project_team") must be a
                            single object, not an array: {'id': '10000'}
            affects_version_ids: Optional list of Affects Version id(s), e.g. ['10000'] for
                            '1.2.3'. A project's create screen can require this for some
                            issue types (Bug) even though /createmeta reports it as not required —
                            look up ids via GET /rest/api/3/project/PROJ/versions.
            acceptance_criteria: Optional text for the Acceptance Criteria field
                            (config "fields"."acceptance_criteria"). Pass Markdown text; it is converted to ADF here,
                            because the API rejects a plain string for this field. Ticket filters that
                            require Acceptance Criteria to be present check this field, not the
                            description, so acceptance criteria belongs here and not embedded in
                            the description body.
            parent_key: Optional parent ticket key (e.g. 'PROJ-12345'). Required when issue_type
                            is a sub-task type, which Jira refuses to create without a parent.

        Returns:
            Dictionary with ticket key and ID

        Raises:
            Exception: If ticket creation fails
        """
        endpoint = "/rest/api/3/issue"
        
        # Build description in ADF format if provided as plain text
        description_content = None
        if description:
            if isinstance(description, dict):
                # Already in ADF format
                description_content = description
            else:
                # Convert plain text to ADF format
                description_content = {
                    'type': 'doc',
                    'version': 1,
                    'content': [
                        {
                            'type': 'paragraph',
                            'content': [
                                {
                                    'type': 'text',
                                    'text': description
                                }
                            ]
                        }
                    ]
                }
        
        payload = {
            'fields': {
                'project': {'key': project_key},
                'summary': summary,
                'issuetype': {'name': issue_type}
            }
        }
        
        if description_content:
            payload['fields']['description'] = description_content
        
        if assignee_account_id:
            payload['fields']['assignee'] = {'accountId': assignee_account_id}
        
        # Project Team field (config "fields"."project_team") - must be a single object, not array
        # This is different from the branch field, which is an array
        if project_team_id:
            payload['fields'][self._field_id('project_team')] = {'id': project_team_id}

        if affects_version_ids:
            payload['fields']['versions'] = [{'id': v} for v in affects_version_ids]

        if acceptance_criteria:
            payload['fields'][self._field_id('acceptance_criteria')] = markdown_to_adf(acceptance_criteria)

        if parent_key:
            payload['fields']['parent'] = {'key': parent_key}

        response = self._make_request('POST', endpoint, json=payload)
        data = response.json()

        return {
            'key': data.get('key'),
            'id': data.get('id'),
            'self': data.get('self')
        }

    def link_issues(self, inward_key: str, outward_key: str, link_type: str = 'Relates') -> bool:
        """
        Link two JIRA tickets.

        Args:
            inward_key: Ticket on the inward side of the link (e.g. the one that "is blocked by")
            outward_key: Ticket on the outward side of the link (e.g. the one that "blocks")
            link_type: Link type name as configured in Jira (default: 'Relates')

        Returns:
            True when Jira accepts the link
        """
        payload = {
            'type': {'name': link_type},
            'inwardIssue': {'key': inward_key},
            'outwardIssue': {'key': outward_key},
        }
        self._make_request('POST', '/rest/api/3/issueLink', json=payload)
        return True

    def add_attachment(self, ticket_id: str, file_path: str) -> Dict[str, Any]:
        """
        Attach a file (e.g. a screenshot) to a JIRA ticket.

        Uses a direct request rather than _make_request: the attachment endpoint needs
        multipart/form-data (requests sets the boundary itself when given `files=`) and the
        'X-Atlassian-Token: no-check' header, which conflicts with _make_request's default
        'Content-Type: application/json' header.

        Args:
            ticket_id: JIRA ticket ID
            file_path: Absolute path to the file to attach

        Returns:
            Dictionary with the attachment's id, filename, and size

        Raises:
            FileNotFoundError: If file_path does not exist
            Exception: If the upload fails
        """
        if not os.path.isfile(file_path):
            raise FileNotFoundError(f"Attachment file not found: {file_path}")

        endpoint = f"/rest/api/3/issue/{ticket_id}/attachments"
        url = f"{self.base_url}{endpoint}"

        with open(file_path, 'rb') as fh:
            files = {'file': (os.path.basename(file_path), fh)}
            response = requests.post(
                url,
                auth=self.auth,
                headers={'Accept': 'application/json', 'X-Atlassian-Token': 'no-check'},
                files=files,
            )

        try:
            response.raise_for_status()
        except requests.exceptions.HTTPError as e:
            error_msg = f"JIRA attachment upload failed: {e}"
            try:
                error_msg += f"\n{response.text}"
            except Exception:
                pass
            raise Exception(error_msg)

        data = response.json()
        # Jira returns a list (one entry per uploaded file); we upload one at a time.
        entry = data[0] if isinstance(data, list) and data else {}
        return {
            'id': entry.get('id'),
            'filename': entry.get('filename'),
            'size': entry.get('size'),
        }


def main():
    """Simple test/demo of the JIRA client"""
    try:
        client = JiraClient()
        print("✓ JIRA client initialized successfully")
        print(f"  Connected to: {client.base_url}")
        print(f"  Authenticated as: {client.email}")
        
        # Try to get user's open tickets
        print("\nFetching your open tickets...")
        tickets = client.get_my_open_tickets(max_results=5)
        if tickets:
            print(f"\nFound {len(tickets)} open tickets:")
            for ticket in tickets:
                print(f"  • {ticket['key']}: {ticket['summary']}")
                print(f"    Status: {ticket['status']}, Priority: {ticket['priority']}")
        else:
            print("  No open tickets found.")
        
    except Exception as e:
        print(f"✗ Error: {e}", file=sys.stderr)
        return 1
    
    return 0


def get_client() -> JiraClient:
    """
    Get a configured JIRA client instance
    
    Returns:
        JiraClient instance
    """
    return JiraClient()


if __name__ == '__main__':
    sys.exit(main())

