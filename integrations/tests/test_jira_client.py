"""
Unit tests for jira_client.py and the jira_tool.py commands that wrap it. No network.

Run: .ai-shared/personal/venv/bin/python -m unittest discover -s .ai-shared/integrations/tests
"""

import argparse
import io
import os
import sys
import unittest
from contextlib import redirect_stdout
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import jira_client  # noqa: E402
import jira_tool  # noqa: E402


def make_client(**extra):
    cfg = {
        "jira_url": "https://example.atlassian.net",
        "email": "someone@example.com",
        "api_token": "not-a-real-token",
    }
    cfg.update(extra)
    with mock.patch.object(jira_client.JiraClient, "_load_config", return_value=cfg):
        return jira_client.JiraClient(config_path=os.devnull)


class TestLinkIssues(unittest.TestCase):
    def test_posts_the_link_with_both_keys_and_the_type(self):
        client = make_client()
        with mock.patch.object(client, "_make_request") as req:
            self.assertTrue(client.link_issues("PROJ-1", "PROJ-2", "Blocks"))
        req.assert_called_once_with("POST", "/rest/api/3/issueLink", json={
            "type": {"name": "Blocks"},
            "inwardIssue": {"key": "PROJ-1"},
            "outwardIssue": {"key": "PROJ-2"},
        })

    def test_defaults_to_relates(self):
        client = make_client()
        with mock.patch.object(client, "_make_request") as req:
            client.link_issues("PROJ-1", "PROJ-2")
        self.assertEqual(req.call_args.kwargs["json"]["type"], {"name": "Relates"})

    def test_link_command_returns_nonzero_when_jira_refuses(self):
        client = mock.Mock()
        client.link_issues.side_effect = Exception("JIRA API Error: 404")
        args = argparse.Namespace(inward_key="PROJ-1", outward_key="PROJ-9", link_type="Relates")
        with mock.patch("sys.stderr", new=io.StringIO()):
            self.assertEqual(jira_tool.cmd_link(client, args), 1)


class TestConfiguredCustomFields(unittest.TestCase):
    """Custom field ids come from the optional "fields" object in jira_config.json."""

    FIELDS = {"branch": "customfield_00001", "project_team": "customfield_00002",
              "acceptance_criteria": "customfield_00003"}

    def test_configured_fields_are_used_in_the_create_payload(self):
        client = make_client(fields=self.FIELDS)
        with mock.patch.object(client, "_make_request") as req:
            req.return_value.json.return_value = {"key": "PROJ-1", "id": "1"}
            client.create_ticket("PROJ", "s", project_team_id="7", acceptance_criteria="- done")
        fields = req.call_args.kwargs["json"]["fields"]
        self.assertEqual(fields["customfield_00002"], {"id": "7"})
        self.assertIn("customfield_00003", fields)

    def test_configured_branch_field_is_used_for_a_transition(self):
        client = make_client(fields=self.FIELDS)
        transitions = [{"id": "11", "name": "PR Created", "to_status": "PR Created"}]
        with mock.patch.object(client, "get_transitions", return_value=transitions),                 mock.patch.object(client, "_make_request") as req:
            client.update_status("PROJ-1", "PR Created", branch="feature")
        self.assertEqual(req.call_args.kwargs["json"]["fields"], {"customfield_00001": ["feature"]})

    def test_missing_branch_field_raises_naming_the_key(self):
        client = make_client()
        with mock.patch.object(client, "get_transitions") as tr, mock.patch.object(client, "_make_request") as req:
            with self.assertRaisesRegex(ValueError, "branch"):
                client.update_status("PROJ-1", "PR Created", branch="feature")
        tr.assert_not_called()
        req.assert_not_called()

    def test_missing_project_team_and_acceptance_criteria_raise_naming_the_key(self):
        client = make_client(fields={"branch": "customfield_00001"})
        with mock.patch.object(client, "_make_request") as req:
            with self.assertRaisesRegex(ValueError, "project_team"):
                client.create_ticket("PROJ", "s", project_team_id="7")
            with self.assertRaisesRegex(ValueError, "acceptance_criteria"):
                client.create_ticket("PROJ", "s", acceptance_criteria="- done")
        req.assert_not_called()

    def test_fields_are_not_needed_when_the_call_does_not_use_them(self):
        client = make_client()
        with mock.patch.object(client, "_make_request") as req:
            req.return_value.json.return_value = {"key": "PROJ-1", "id": "1"}
            client.create_ticket("PROJ", "s")
        self.assertNotIn("customfield_00002", req.call_args.kwargs["json"]["fields"])


class TestReviewQueueScope(unittest.TestCase):
    def test_defaults_to_board_zero_and_project_proj(self):
        client = make_client()
        with mock.patch.object(client, "search_tickets", return_value=[]) as search:
            client.get_review_queue_tickets()
        self.assertIn("project = PROJ", search.call_args.args[0])
        self.assertIn('status = "In Review"', search.call_args.args[0])

    def test_project_key_and_board_come_from_config(self):
        client = make_client(project_key="DEMO")
        with mock.patch.object(client, "search_tickets", return_value=[]) as search:
            client.get_review_queue_tickets(0)
        self.assertIn("project = DEMO", search.call_args.args[0])
        client = make_client(review_board_id=3)
        with mock.patch.object(client, "get_board_filter", return_value={"jql": "project = X ORDER BY rank"}),                 mock.patch.object(client, "search_tickets", return_value=[]) as search:
            client.get_review_queue_tickets()
        self.assertIn("project = X", search.call_args.args[0])

    def test_cli_board_default_is_none(self):
        client = mock.Mock(review_board_id=0, project_key="PROJ")
        client.get_review_queue_tickets.return_value = []
        args = argparse.Namespace(board=None, limit=5)
        with redirect_stdout(io.StringIO()):
            self.assertEqual(jira_tool.cmd_review_queue(client, args), 0)
        client.get_review_queue_tickets.assert_called_once_with(0, max_results=5)


class TestCreateMarkdown(unittest.TestCase):
    def _args(self, **kw):
        base = dict(project="PROJ", summary="s", issue_type="Task", description="# Title\n\n- a\n- b",
                    assignee=None, team=None, markdown=False, acceptance_criteria=None)
        base.update(kw)
        return argparse.Namespace(**base)

    def _run(self, args):
        client = mock.Mock()
        client.base_url = "https://example.atlassian.net"
        client.create_ticket.return_value = {"key": "PROJ-3", "id": "3", "self": ""}
        with redirect_stdout(io.StringIO()):
            self.assertEqual(jira_tool.cmd_create(client, args), 0)
        return client.create_ticket.call_args.kwargs["description"]

    def test_plain_description_is_passed_through_unchanged(self):
        self.assertEqual(self._run(self._args()), "# Title\n\n- a\n- b")

    def test_acceptance_criteria_goes_to_its_own_field(self):
        client = mock.Mock()
        client.base_url = "https://example.atlassian.net"
        client.create_ticket.return_value = {"key": "PROJ-3", "id": "3", "self": ""}
        with redirect_stdout(io.StringIO()):
            jira_tool.cmd_create(client, self._args(acceptance_criteria="- scales within a minute"))
        self.assertEqual(client.create_ticket.call_args.kwargs["acceptance_criteria"], "- scales within a minute")

    def test_markdown_flag_sends_an_adf_document(self):
        desc = self._run(self._args(markdown=True))
        self.assertEqual(desc["type"], "doc")
        kinds = [node["type"] for node in desc["content"]]
        self.assertIn("heading", kinds)
        self.assertIn("bulletList", kinds)

    def test_parent_is_passed_to_the_client(self):
        client = mock.Mock()
        client.base_url = "https://example.atlassian.net"
        client.create_ticket.return_value = {"key": "PROJ-4", "id": "4", "self": ""}
        with redirect_stdout(io.StringIO()):
            jira_tool.cmd_create(client, self._args(issue_type="Sub-task", parent="PROJ-1"))
        self.assertEqual(client.create_ticket.call_args.kwargs["parent_key"], "PROJ-1")

    def test_parent_key_sets_the_parent_field(self):
        client = make_client()
        response = mock.Mock(**{"json.return_value": {"key": "PROJ-4"}})
        with mock.patch.object(client, "_make_request", return_value=response) as req:
            client.create_ticket("PROJ", "s", issue_type="Sub-task", parent_key="PROJ-1")
            client.create_ticket("PROJ", "s")
        self.assertEqual(req.call_args_list[0].kwargs["json"]["fields"]["parent"], {"key": "PROJ-1"})
        self.assertNotIn("parent", req.call_args_list[1].kwargs["json"]["fields"])



class TestEdit(unittest.TestCase):
    def _args(self, **kw):
        base = dict(ticket_id="PROJ-1", summary=None, description=None, markdown=False,
                    issue_type=None, priority=None, unassign=False)
        base.update(kw)
        return argparse.Namespace(**base)

    def test_sends_only_the_fields_given(self):
        client = mock.Mock()
        with redirect_stdout(io.StringIO()):
            rc = jira_tool.cmd_edit(client, self._args(summary="new", issue_type="Bug-Subtask", unassign=True))
        self.assertEqual(rc, 0)
        client.update_fields.assert_called_once_with(
            "PROJ-1", {"summary": "new", "issuetype": {"name": "Bug-Subtask"}, "assignee": None})

    def test_markdown_description_is_sent_as_adf(self):
        client = mock.Mock()
        with redirect_stdout(io.StringIO()):
            jira_tool.cmd_edit(client, self._args(description="# T\n\n- a", markdown=True))
        self.assertEqual(client.update_fields.call_args.args[1]["description"]["type"], "doc")

    def test_nothing_to_change_is_an_error(self):
        client = mock.Mock()
        with mock.patch("sys.stderr", new=io.StringIO()):
            self.assertEqual(jira_tool.cmd_edit(client, self._args()), 1)
        client.update_fields.assert_not_called()

if __name__ == "__main__":
    unittest.main()
