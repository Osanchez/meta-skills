# Integration Tools

This directory contains integration tools for working with JIRA, GitHub, and Confluence from the meta-skills workspace.

## Overview

The integration tools provide command-line interfaces and Python clients for:
- **JIRA**: Ticket management, status updates, searches, and board operations
- **GitHub**: Pull request creation, management, comments, and merging
- **Confluence**: Documentation search and page access
- **Workflow**: Cross-platform integration between JIRA and GitHub

## Setup

### Prerequisites

1. **Python 3.6+** with `requests` library installed
2. **Configuration file** at `~/.config/meta-skills/jira_config.json` (or `.ai-shared/personal/jira_config.json` in your workspace)

### Configuration

Create or update `~/.config/meta-skills/jira_config.json` with your credentials (a workspace-level `.ai-shared/personal/jira_config.json` is also read, after the machine-level file; see `config_paths.py` for the full order):

```json
{
  "jira_url": "https://example.atlassian.net",
  "email": "your.email@company.com",
  "api_token": "YOUR_JIRA_API_TOKEN",
  "github_org": "example-org",
  "github_api_token": "YOUR_GITHUB_PAT",
  "confluence_server_url": "https://confluence.example.com",
  "confluence_server_token": "YOUR_CONFLUENCE_SERVER_TOKEN",
  "confluence_cloud_url": "https://example.atlassian.net/wiki"
}
```

Optional Jira keys (all can be omitted):

| Key | Meaning | Default |
|---|---|---|
| `fields.branch` | custom field id that holds the branch name (needed for `status ... --branch`) | none |
| `fields.project_team` | custom field id for the Project Team object (needed for `create --team`) | none |
| `fields.acceptance_criteria` | custom field id for Acceptance Criteria (needed for `create --acceptance-criteria`) | none |
| `review_board_id` | board whose saved filter scopes `review-queue` and `review-queue-prs`; `0` means "the project below" | `0` |
| `project_key` | project used for the review queue when the board is `0` | `PROJ` |

```json
{
  "fields": {
    "branch": "customfield_00001",
    "project_team": "customfield_00002",
    "acceptance_criteria": "customfield_00003"
  },
  "review_board_id": 1,
  "project_key": "PROJ"
}
```

A call that needs a custom field which is not configured stops with a `ValueError` naming the
missing key (for example `Jira custom field 'branch' is not configured`) before it sends anything.
The CLI `--board` option defaults to the configured `review_board_id`.

### Getting API Tokens

- **JIRA API Token**: https://id.atlassian.com/manage-profile/security/api-tokens
- **GitHub Personal Access Token (PAT)**: https://github.com/settings/tokens
  - Permissions needed: `repo` (full), `pull_requests` (read/write)
- **Confluence Server Token**: Personal Access Token from Confluence Server admin

## Tools

### JIRA Tools

#### `jira_tool.py` - JIRA CLI

**Get your open tickets:**
```bash
.ai-shared/integrations/jira_tool.py mine
```

**Get ticket details:**
```bash
.ai-shared/integrations/jira_tool.py get PROJ-12345
```

**Update ticket status:**
```bash
.ai-shared/integrations/jira_tool.py status PROJ-12345 "In Progress"
.ai-shared/integrations/jira_tool.py status PROJ-12345 "PR Created" \
  --comment "PR created" --branch "integration"
```

**Add comment:**
```bash
.ai-shared/integrations/jira_tool.py comment PROJ-12345 "Fixed the bug"
```

**Search tickets:**
```bash
.ai-shared/integrations/jira_tool.py search "project=PROJ AND status='To Do'"
```

**Set field value:**
```bash
.ai-shared/integrations/jira_tool.py set-field PROJ-12345 customfield_00001 "integration" --array
```

**Board operations:**
```bash
.ai-shared/integrations/jira_tool.py board 1
.ai-shared/integrations/jira_tool.py board-issues 1 --limit 20
.ai-shared/integrations/jira_tool.py board-quickfilters 1
.ai-shared/integrations/jira_tool.py review-queue [--board ID] [--limit 50]
```

#### `jira_client.py` - Python Client

```python
from jira_client import JiraClient

client = JiraClient()
ticket = client.get_ticket('PROJ-12345')
tickets = client.get_my_open_tickets(max_results=10)
client.update_status('PROJ-12345', 'In Progress', comment='Starting work')
```

### GitHub Tools

#### `github_tool.py` - GitHub CLI

**Create pull request:**
```bash
.ai-shared/integrations/github_tool.py create PROJ-12345-fix-bug \
  --title "PROJ-12345: Fix API bug" \
  --description "Fixes PROJ-12345. Implements Option 1."
```

**Create draft PR:**
```bash
.ai-shared/integrations/github_tool.py create PROJ-12345-feature --draft
```

**List PRs:**
```bash
.ai-shared/integrations/github_tool.py list
.ai-shared/integrations/github_tool.py list --state closed
```

**Get PR details:**
```bash
.ai-shared/integrations/github_tool.py get 123
```

**Add comment:**
```bash
.ai-shared/integrations/github_tool.py comment 123 "LGTM! Approved"
```

**Get comments:**
```bash
.ai-shared/integrations/github_tool.py get-comments 123
```

**Request reviewers:**
```bash
.ai-shared/integrations/github_tool.py request-reviewers 123 username1 username2
```

**Merge PR:**
```bash
.ai-shared/integrations/github_tool.py merge 123 --method squash
```

**Set draft status:**
```bash
.ai-shared/integrations/github_tool.py set-draft 123 ready
```

**Update PR:**
```bash
.ai-shared/integrations/github_tool.py update 123 --title "PROJ-12345: Updated title"
```

**Show diff:**
```bash
.ai-shared/integrations/github_tool.py diff 123
```

**Target a specific repo:**
```bash
.ai-shared/integrations/github_tool.py --repo example-org/go-services list
```

Note: Reviewer assignment is handled automatically via each repo's CODEOWNERS file — no manual `request-reviewers` step is needed after PR creation.

#### `github_client.py` - Python Client

```python
from github_client import get_client

client = get_client()
pr = client.create_pull_request(title="PROJ-12345 Fix", head="PROJ-12345", base="integration")
client.add_comment(pr['number'], "Ready for review")
```

### Confluence Tools

#### `confluence_tool.py` - Confluence CLI

**Get page by ID:**
```bash
.ai-shared/integrations/confluence_tool.py get --id 123456 --content
```

**Get page by title:**
```bash
.ai-shared/integrations/confluence_tool.py get \
  --space DOCS \
  --title "Deployment steps for the web service"
```

**Search pages:**
```bash
.ai-shared/integrations/confluence_tool.py search "deployment" --space DOCS
```

**List pages in space:**
```bash
.ai-shared/integrations/confluence_tool.py list-space DOCS
```

**Get space info:**
```bash
.ai-shared/integrations/confluence_tool.py space-info DOCS
```

**Use Confluence Cloud:**
```bash
.ai-shared/integrations/confluence_tool.py get --id 123456 --cloud
```

#### `confluence_client.py` - Python Client

```python
from confluence_client import get_client

# Server instance (default)
client = get_client(instance='server')
page = client.get_page_by_title('DOCS', 'Deployment Guide')

# Cloud instance
client = get_client(instance='cloud')
results = client.search_text('onboarding', space_key='DEV')
```

### Workflow Integration

#### `jira_github_workflow.py` - Cross-platform Integration

**Check ticket and PR status:**
```bash
.ai-shared/integrations/jira_github_workflow.py status PROJ-12345
```

**Show your work summary:**
```bash
.ai-shared/integrations/jira_github_workflow.py my-work
```

**Review queue (JIRA) + matching open PRs:**
```bash
.ai-shared/integrations/jira_github_workflow.py review-queue-prs [--board ID] [--limit 50]
.ai-shared/integrations/jira_github_workflow.py review-queue-prs --json
```

**Find orphaned PRs and tickets:**
```bash
.ai-shared/integrations/jira_github_workflow.py find-orphans
```

**Sync JIRA status based on PR state:**
```bash
.ai-shared/integrations/jira_github_workflow.py sync-status
.ai-shared/integrations/jira_github_workflow.py sync-status --auto-update
```

Note: GitHub PR states are `open` and `closed` (lowercase). A closed PR with a `merged_at` timestamp is considered merged.

## Usage from a Workspace

When working in a workspace that exposes these tools as `.ai-shared/integrations`, you can use them directly:

```bash
# From the workspace root
.ai-shared/integrations/jira_tool.py mine
.ai-shared/integrations/github_tool.py list
```

Or add to your PATH:
```bash
export PATH="$PATH:$(pwd)/.ai-shared/integrations"
```

## Python Integration

All tools can be imported as Python modules:

```python
import sys
import os

# From the workspace root (or use Path(__file__) to resolve .ai-shared/integrations):
sys.path.insert(0, os.path.abspath('.ai-shared/integrations'))

from jira_client import get_client as get_jira_client
from github_client import get_client as get_github_client
from confluence_client import get_client as get_confluence_client

jira = get_jira_client()
github = get_github_client()
confluence = get_confluence_client()
```

## Common Workflows

### Creating a PR and Updating JIRA

```bash
# 1. Create PR (CODEOWNERS handles reviewer requests automatically)
PR_URL=$(.ai-shared/integrations/github_tool.py create PROJ-12345-fix \
  --title "PROJ-12345: Fix API bug" \
  --description "Fixes [PROJ-12345](https://example.atlassian.net/browse/PROJ-12345). Implements Option 1." \
  | grep -oP 'https://github\.com/example-org/[^/]+/pull/\d+')

# 2. Update JIRA status
.ai-shared/integrations/jira_tool.py status PROJ-12345 "PR Created" \
  --comment "PR created: $PR_URL" --branch "integration"
```

### Checking Work Status

```bash
# See all your tickets and their PR status
.ai-shared/integrations/jira_github_workflow.py my-work

# Check specific ticket
.ai-shared/integrations/jira_github_workflow.py status PROJ-12345
```

### Finding Work to Do

```bash
# Get your open tickets
.ai-shared/integrations/jira_tool.py mine

# Find tickets without PRs
.ai-shared/integrations/jira_github_workflow.py find-orphans
```

## Troubleshooting

### Config File Not Found

The tools search `~/.config/meta-skills/jira_config.json` and then the `.ai-shared/personal/` folder of the current workspace. If you get a "config file not found" error:

1. Ensure you're running from the correct location
2. Check that `~/.config/meta-skills/jira_config.json` (or `.ai-shared/personal/jira_config.json` in your workspace) exists
3. Set `METASKILLS_WORKSPACE_ROOT` environment variable to point to your workspace directory

### Import Errors

If you get import errors when using the Python clients:

1. Ensure `requests` library is installed: `pip install requests`
2. Check that the integrations directory is in your Python path
3. Verify the file structure matches the expected layout

### Authentication Errors

If authentication fails:

1. Verify your API tokens are correct in `jira_config.json`
2. Check token expiration dates
3. For GitHub: ensure your PAT has `repo` scope (required for private repos and pull request write access)
4. For GitHub: confirm your PAT has access to the `example-org` organization
5. Ensure tokens have the required permissions

## File Structure

```
integrations/
├── config_paths.py             # Shared resolver for .ai-shared/personal/jira_config.json
├── jira_client.py              # JIRA API client
├── jira_tool.py                # JIRA CLI tool
├── github_client.py            # GitHub API client
├── github_tool.py              # GitHub CLI tool
├── confluence_client.py        # Confluence API client
├── confluence_tool.py          # Confluence CLI tool
├── jira_github_workflow.py     # Workflow integration (JIRA + GitHub)
└── README.md                   # This file
```

## Contributing

When adding new integration tools:

1. Place them in this `integrations/` directory
2. Use `config_paths._find_config_file()` (or import from `config_paths`) for config resolution
3. Follow the existing patterns for error handling and CLI structure
4. Update this README with usage examples
