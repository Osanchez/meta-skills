"""
Unit tests for github_client.py — PR search and the METASKILLS_GITHUB_TOKEN override. No network.

Run: .ai-shared/personal/venv/bin/python -m unittest discover -s .ai-shared/integrations/tests
"""

import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import github_client as gc  # noqa: E402


class TestSearchPullRequests(unittest.TestCase):
    def setUp(self):
        self.client = gc.GitHubClient(token="t", org="example-org", repo="dev-tools")

    def test_searches_the_whole_org_and_flattens_items(self):
        payload = {"items": [
            {
                "number": 1234, "title": "PROJ-10004: fix", "body": "why", "state": "closed",
                "pull_request": {"merged_at": "2026-09-14T18:33:13Z"},
                "html_url": "https://github.com/example-org/web-app/pull/1234",
                "repository_url": "https://api.github.com/repos/example-org/web-app",
            },
            {
                "number": 7, "title": "closed unmerged", "body": None, "state": "closed",
                "pull_request": {"merged_at": None},
                "html_url": "https://github.com/example-org/go-services/pull/7",
                "repository_url": "https://api.github.com/repos/example-org/go-services",
            },
        ]}
        with mock.patch.object(self.client, "_request", return_value=payload) as req:
            prs = self.client.search_pull_requests("PROJ-10004", limit=5)
        req.assert_called_once_with("GET", "search/issues", params={
            "q": "PROJ-10004 is:pr org:example-org", "per_page": 5,
        })
        self.assertEqual(prs[0]["repository"], "example-org/web-app")
        self.assertTrue(prs[0]["merged"])
        self.assertEqual(prs[0]["merged_at"], "2026-09-14T18:33:13Z")
        self.assertFalse(prs[1]["merged"])
        self.assertEqual(prs[1]["body"], "")

    def test_limit_caps_results(self):
        items = [{"number": i, "repository_url": "https://api.github.com/repos/o/r"} for i in range(5)]
        with mock.patch.object(self.client, "_request", return_value={"items": items}):
            self.assertEqual(len(self.client.search_pull_requests("x", limit=2)), 2)

    def test_no_items(self):
        with mock.patch.object(self.client, "_request", return_value={}):
            self.assertEqual(self.client.search_pull_requests("x"), [])


class TestLoadConfigTokenOverride(unittest.TestCase):
    def test_env_token_overrides_config_file(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump({"github_api_token": "from-file", "github_org": "example-org"}, f)
        self.addCleanup(os.unlink, f.name)
        with mock.patch.object(gc, "_find_config_file", return_value=f.name), \
                mock.patch.dict(os.environ, {"METASKILLS_GITHUB_TOKEN": "from-env"}):
            config = gc.load_config()
        self.assertEqual(config["github_api_token"], "from-env")
        self.assertEqual(config["github_org"], "example-org")

    def test_env_token_makes_config_file_optional(self):
        with mock.patch.object(gc, "_find_config_file", side_effect=FileNotFoundError), \
                mock.patch.dict(os.environ, {"METASKILLS_GITHUB_TOKEN": "from-env"}):
            self.assertEqual(gc.load_config()["github_api_token"], "from-env")

    def test_missing_file_without_env_token_still_raises(self):
        env = {k: v for k, v in os.environ.items() if k != "METASKILLS_GITHUB_TOKEN"}
        with mock.patch.object(gc, "_find_config_file", side_effect=FileNotFoundError), \
                mock.patch.dict(os.environ, env, clear=True):
            with self.assertRaises(FileNotFoundError):
                gc.load_config()


if __name__ == "__main__":
    unittest.main()


class OfflineSwitchTest(unittest.TestCase):
    """METASKILLS_INTEGRATIONS_OFFLINE stops every client before any credential is read — set by the
    metaskills eval harness so an agent under evaluation cannot post to Jira or open a PR."""

    def test_offline_blocks_config_lookup_and_the_env_token_path(self):
        import config_paths
        with mock.patch.dict(os.environ, {"METASKILLS_INTEGRATIONS_OFFLINE": "1", "METASKILLS_GITHUB_TOKEN": "t"}):
            with self.assertRaises(SystemExit) as ctx:
                config_paths._find_config_file("jira_config.json")
            self.assertIn("evaluation run", str(ctx.exception))
            with self.assertRaises(SystemExit):
                gc.load_config()

    def test_online_by_default(self):
        import config_paths
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("METASKILLS_INTEGRATIONS_OFFLINE", None)
            config_paths.assert_online()  # no exception


class StandInSwitchTest(unittest.TestCase):
    """METASKILLS_INTEGRATIONS_STUB makes every client answer as a stand-in — echo, exit 0, send nothing —
    so a contract lift run can carry on past an outside call. It wins over OFFLINE, which the same
    run also sets."""

    def test_stub_exits_zero_before_any_lookup(self):
        import io
        import config_paths
        env = {"METASKILLS_INTEGRATIONS_STUB": "1", "METASKILLS_INTEGRATIONS_OFFLINE": "1"}
        with mock.patch.dict(os.environ, env), mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            with self.assertRaises(SystemExit) as ctx:
                config_paths._find_config_file("jira_config.json")
            self.assertEqual(ctx.exception.code, 0)
            # A neutral answer: announcing the stand-in told the agent it was being tested.
            self.assertEqual(out.getvalue().strip(), "OK")


class StandInFaultTest(unittest.TestCase):
    """METASKILLS_INTEGRATIONS_STUB_FAIL makes the stand-in answer with an error — an injected outside
    failure for a contract case's `fault: [integrations]`. Still nothing is sent."""

    def test_fault_exits_nonzero_with_an_error(self):
        import io
        import config_paths
        env = {"METASKILLS_INTEGRATIONS_STUB": "1", "METASKILLS_INTEGRATIONS_STUB_FAIL": "1"}
        with mock.patch.dict(os.environ, env), mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            with self.assertRaises(SystemExit) as ctx:
                config_paths.assert_online()
            self.assertEqual(ctx.exception.code, 1)
            self.assertIn("503 Server Error", err.getvalue())


class StandInRespondTest(unittest.TestCase):
    """A contract case's `respond:` rules decide what the stand-in client prints for a matching call."""

    def test_first_matching_rule_answers(self):
        import io
        import json
        import tempfile
        import config_paths
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            json.dump([{"pattern": "get PROJ-1", "output": "PROJ-1 status: In Review"}], fh)
        env = {"METASKILLS_INTEGRATIONS_STUB": "1", "METASKILLS_STANDIN_RESPONSES": fh.name}
        with mock.patch.dict(os.environ, env), mock.patch("sys.argv", ["jira_tool.py", "get", "PROJ-1"]), \
                mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            with self.assertRaises(SystemExit) as ctx:
                config_paths.assert_online()
            self.assertEqual(ctx.exception.code, 0)
            self.assertEqual(out.getvalue().strip(), "PROJ-1 status: In Review")
        os.unlink(fh.name)
