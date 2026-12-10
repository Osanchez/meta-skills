#!/usr/bin/env python3
"""
GitHub REST API client for development.
Handles PR creation, listing, commenting, reviewer requests, and merging.

Authentication uses a classic Personal Access Token (PAT) stored in
jira_config.json under the key 'github_api_token'.
"""

import json
import os
import re
import subprocess
import sys
from typing import Optional

import requests

try:
    from config_paths import _find_config_file, assert_online
except ImportError:
    import os
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from config_paths import _find_config_file, assert_online


class GitHubClient:
    """Thin wrapper around the GitHub REST API v3."""

    BASE_URL = "https://api.github.com"

    def __init__(self, token: str, org: str, repo: str):
        self.org = org
        self.repo = repo
        self._session = requests.Session()
        self._session.headers.update({
            "Authorization": f"token {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        })

    # ── Internal helpers ──────────────────────────────────────────────────────

    def _repo_path(self, endpoint: str) -> str:
        return f"repos/{self.org}/{self.repo}/{endpoint}"

    def _request(self, method: str, path: str, **kwargs) -> dict:
        url = f"{self.BASE_URL}/{path}"
        resp = self._session.request(method, url, **kwargs)
        if not resp.ok:
            try:
                body = resp.json()
                gh_msg = body.get("message", "")
                gh_errors = body.get("errors", [])
                detail = "; ".join(
                    e.get("message", str(e)) for e in gh_errors if isinstance(e, dict)
                ) if gh_errors else ""
                msg = f"{resp.status_code} {resp.reason}"
                if gh_msg:
                    msg += f": {gh_msg}"
                if detail:
                    msg += f" — {detail}"
                raise requests.HTTPError(msg, response=resp)
            except (ValueError, AttributeError):
                resp.raise_for_status()
        return resp.json() if resp.text else {}

    def _paginate(self, path: str, params: Optional[dict] = None) -> list:
        params = dict(params or {})
        params.setdefault("per_page", 100)
        results = []
        page = 1
        while True:
            params["page"] = page
            batch = self._request("GET", path, params=params)
            if not batch:
                break
            results.extend(batch)
            if len(batch) < params["per_page"]:
                break
            page += 1
        return results

    # ── Pull requests ─────────────────────────────────────────────────────────

    def create_pull_request(self, title: str, head: str, base: str,
                             body: str = "", draft: bool = False) -> dict:
        return self._request("POST", self._repo_path("pulls"), json={
            "title": title,
            "head": head,
            "base": base,
            "body": body,
            "draft": draft,
        })

    def get_pull_request(self, pr_number: int) -> dict:
        return self._request("GET", self._repo_path(f"pulls/{pr_number}"))

    def search_pull_requests(self, text: str, limit: int = 10) -> list:
        """
        Search PRs across the whole org, not only this client's repo — a ticket's PR can live in
        any repo. Uses the issue search API, so `merged` comes from `pull_request.merged_at`.
        """
        result = self._request("GET", "search/issues", params={
            "q": f"{text} is:pr org:{self.org}",
            "per_page": max(1, min(limit, 100)),
        })
        prs = []
        for item in result.get("items", [])[:limit]:
            pr_meta = item.get("pull_request") or {}
            repo_url = item.get("repository_url") or ""
            prs.append({
                "number": item.get("number"),
                "title": item.get("title") or "",
                "body": item.get("body") or "",
                "state": item.get("state"),
                "merged": bool(pr_meta.get("merged_at")),
                "merged_at": pr_meta.get("merged_at"),
                "html_url": item.get("html_url"),
                "repository": "/".join(repo_url.rstrip("/").split("/")[-2:]) if repo_url else None,
            })
        return prs

    def list_pull_requests(self, state: str = "open",
                            head: Optional[str] = None,
                            base: Optional[str] = None) -> list:
        params: dict = {"state": state}
        if head:
            params["head"] = f"{self.org}:{head}"
        if base:
            params["base"] = base
        return self._paginate(self._repo_path("pulls"), params)

    def merge_pull_request(self, pr_number: int,
                            merge_method: str = "merge") -> dict:
        return self._request(
            "PUT",
            self._repo_path(f"pulls/{pr_number}/merge"),
            json={"merge_method": merge_method},
        )

    def request_reviewers(self, pr_number: int, reviewers: list) -> dict:
        return self._request(
            "POST",
            self._repo_path(f"pulls/{pr_number}/requested_reviewers"),
            json={"reviewers": reviewers},
        )

    # ── Comments ──────────────────────────────────────────────────────────────

    def create_comment(self, pr_number: int, body: str) -> dict:
        # PR comments live under the issues endpoint on GitHub
        return self._request(
            "POST",
            self._repo_path(f"issues/{pr_number}/comments"),
            json={"body": body},
        )

    def get_comments(self, pr_number: int) -> list:
        return self._paginate(self._repo_path(f"issues/{pr_number}/comments"))

    def get_diff(self, pr_number: int) -> str:
        """Return the unified diff text for a PR."""
        url = f"{self.BASE_URL}/{self._repo_path(f'pulls/{pr_number}')}"
        resp = self._session.get(
            url,
            headers={"Accept": "application/vnd.github.v3.diff"},
        )
        resp.raise_for_status()
        return resp.text

    def update_pull_request(self, pr_number: int,
                             title: Optional[str] = None,
                             body: Optional[str] = None) -> dict:
        """Update a PR's title and/or description."""
        payload: dict = {}
        if title is not None:
            payload["title"] = title
        if body is not None:
            payload["body"] = body
        if not payload:
            raise ValueError("At least one of title or body must be provided.")
        return self._request("PATCH", self._repo_path(f"pulls/{pr_number}"), json=payload)

    def set_draft_status(self, pr_number: int, draft: bool) -> dict:
        """
        Toggle a PR's draft status via the GitHub GraphQL API.
        REST PATCH does not support draft toggling; GraphQL mutations are required.
        """
        # Fetch node_id required by GraphQL
        pr = self.get_pull_request(pr_number)
        node_id = pr.get("node_id", "")
        if not node_id:
            raise RuntimeError(f"Could not retrieve node_id for PR #{pr_number}")

        if draft:
            mutation = """
        mutation ConvertToDraft($prId: ID!) {
          convertPullRequestToDraft(input: {pullRequestId: $prId}) {
            pullRequest { isDraft number }
          }
        }
        """
            field = "convertPullRequestToDraft"
        else:
            mutation = """
        mutation MarkReady($prId: ID!) {
          markPullRequestReadyForReview(input: {pullRequestId: $prId}) {
            pullRequest { isDraft number }
          }
        }
        """
            field = "markPullRequestReadyForReview"

        resp = self._session.post(
            f"{self.BASE_URL}/graphql",
            json={"query": mutation, "variables": {"prId": node_id}},
        )
        resp.raise_for_status()
        result = resp.json()
        if "errors" in result:
            raise RuntimeError(f"GraphQL error: {result['errors']}")
        return result["data"][field]["pullRequest"]


# ── Remote detection ──────────────────────────────────────────────────────────

def _parse_github_remote(url: str):
    """Extract (org, repo) from a GitHub SSH or HTTPS remote URL."""
    match = re.search(r"github\.com[:/]([^/]+)/([^/]+?)(?:\.git)?$", url)
    if match:
        return match.group(1), match.group(2)
    return None, None


def _detect_from_remote():
    """Return (org, repo) by parsing the origin remote URL of the cwd repo."""
    try:
        url = subprocess.check_output(
            ["git", "remote", "get-url", "origin"],
            stderr=subprocess.DEVNULL,
        ).decode().strip()
        return _parse_github_remote(url)
    except subprocess.CalledProcessError:
        return None, None


# ── Config / factory ──────────────────────────────────────────────────────────

def load_config() -> dict:
    """
    METASKILLS_GITHUB_TOKEN, when set, supplies the token and makes jira_config.json optional — for
    callers that already hold a token (the metaskills hub reads its own GH_TOKEN setting and
    passes it this way, in the child's environment, never on argv).
    """
    # Before the env-token shortcut: a token passed in the environment must not bypass the
    # eval-run kill switch either.
    assert_online()
    env_token = os.environ.get("METASKILLS_GITHUB_TOKEN")
    try:
        config_path = _find_config_file("jira_config.json")
        with open(config_path) as f:
            config = json.load(f)
    except FileNotFoundError:
        if not env_token:
            raise
        config = {}
    if env_token:
        config["github_api_token"] = env_token
    if not config.get("github_api_token"):
        raise SystemExit(
            "Missing 'github_api_token' in jira_config.json.\n"
            "Add it at: dev-tools/.ai-shared/personal/jira_config.json\n"
            "Generate a token: GitHub → Settings → Developer settings → "
            "Personal access tokens → Tokens (classic)\n"
            "Required scopes: repo (full)"
        )
    return config


def get_client(repo_override: Optional[str] = None) -> GitHubClient:
    """
    Build a GitHubClient.

    Repo resolution order:
      1. --repo org/repo  (explicit full path)
      2. --repo repo      (bare slug; org from github_org config field)
      3. Auto-detect org and repo from the git remote of the cwd
    """
    config = load_config()
    token = config["github_api_token"]
    config_org = config.get("github_org", "")

    if repo_override:
        if "/" in repo_override:
            org, repo = repo_override.split("/", 1)
        else:
            org = config_org or (_detect_from_remote()[0] or "")
            repo = repo_override
        if not org:
            raise SystemExit(
                f"Cannot determine GitHub org for '{repo_override}'. "
                "Set 'github_org' in jira_config.json or pass 'org/repo'."
            )
    else:
        org, repo = _detect_from_remote()
        if not org or not repo:
            raise SystemExit(
                "Cannot auto-detect GitHub repo from git remote. "
                "Run from inside a repo directory or use --repo org/repo."
            )

    return GitHubClient(token=token, org=org, repo=repo)
