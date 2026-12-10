"""
Unit tests for kiro_jira_watch.py — the Kiro watch handler for the review-jira-ticket gates. No network.

Run: .ai-shared/personal/venv/bin/python -m unittest discover -s .ai-shared/integrations/tests
"""

import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import kiro_jira_watch as w  # noqa: E402

SPEC = {"id": "100", "author": "bot", "created": "t0", "body": "# 🛠️ Technical Specification Sheet\nQ1 ..."}
PROMPT = {"id": "101", "author": "bot", "created": "t1",
          "body": "Reply with both **APPROVE** and OPTION: <number> in the same comment."}


def comment(cid, body, author="Dana"):
    return {"id": str(cid), "author": author, "created": f"t{cid}", "body": body}


class TestEvaluate(unittest.TestCase):
    def test_first_poll_records_the_cursor_and_stays_idle(self):
        outcome, cursor, payload = w.evaluate([SPEC, comment(102, "Q1: use the cache")], None)
        self.assertEqual((outcome, cursor, payload), ("idle", "102", None))

    def test_new_human_comments_after_the_cursor_are_activity(self):
        comments = [SPEC, comment(102, "old"), comment(103, "Q2: yes, both tenants")]
        outcome, cursor, payload = w.evaluate(comments, "102")
        self.assertEqual(outcome, "new-activity")
        self.assertEqual(cursor, "103")
        self.assertEqual([c["id"] for c in json.loads(payload)["comments"]], ["103"])

    def test_the_workflows_own_comments_are_not_activity(self):
        comments = [comment(102, "x"), comment(104, "# ✅ Implementation Complete\nPR ...")]
        self.assertEqual(w.evaluate(comments, "102")[0], "idle")

    def test_approval_with_an_option_ends_the_gate(self):
        comments = [SPEC, PROMPT, comment(105, "**APPROVE**\nOPTION: 2", author="Lead")]
        outcome, _, payload = w.evaluate(comments, "101")
        self.assertEqual(outcome, "terminal-state")
        self.assertEqual(json.loads(payload)["option"], 2)
        self.assertEqual(json.loads(payload)["author"], "Lead")

    def test_approval_survives_markdown_stripped_by_adf(self):
        self.assertEqual(w.evaluate([comment(106, "APPROVE  OPTION: 1")], "1")[0], "terminal-state")

    def test_the_review_prompt_itself_is_not_an_approval(self):
        self.assertEqual(w.evaluate([SPEC, PROMPT], "100")[0], "new-activity")
        self.assertIsNone(w.find_approval([SPEC, PROMPT]))

    def test_approve_without_an_option_does_not_end_the_gate(self):
        self.assertIsNone(w.find_approval([comment(107, "**APPROVE**")]))
        self.assertIsNone(w.find_approval([comment(108, "I disapprove. OPTION: 1")]))


class TestResolveTicket(unittest.TestCase):
    def test_inline_and_nested_config(self):
        self.assertEqual(w.resolve_ticket({"ticket": "PROJ-1"}, "/"), "PROJ-1")
        self.assertEqual(w.resolve_ticket({"config": {"ticket": "PROJ-2"}}, "/"), "PROJ-2")

    def test_ticket_file_inside_the_workspace(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, "out"))
            with open(os.path.join(root, "out", "t.json"), "w", encoding="utf-8") as handle:
                json.dump({"key": "PROJ-3"}, handle)
            self.assertEqual(w.resolve_ticket({"ticketFile": "out/t.json"}, root), "PROJ-3")
            with self.assertRaises(w.InvalidInput):
                w.resolve_ticket({"ticketFile": "../escape.json"}, root)

    def test_missing_or_malformed_key_is_invalid_input(self):
        for request in ({}, {"ticket": "not a key"}):
            with self.assertRaises(w.InvalidInput):
                w.resolve_ticket(request, "/")


class TestMain(unittest.TestCase):
    def run_main(self, stdin, comments=None, error=None):
        client = mock.Mock()
        client.get_comments.side_effect = error
        client.get_comments.return_value = comments or []
        fake = mock.Mock(JiraClient=mock.Mock(return_value=client))
        out = io.StringIO()
        with mock.patch.dict(sys.modules, {"jira_client": fake}), \
                mock.patch("sys.stdin", io.StringIO(stdin)), mock.patch("sys.stdout", out), \
                mock.patch("sys.stderr", io.StringIO()):
            code = w.main()
        return code, out.getvalue()

    def test_prints_one_result_object(self):
        code, out = self.run_main('{"ticket": "PROJ-9", "cursor": "1"}', [comment(2, "APPROVE OPTION: 3")])
        self.assertEqual(code, 0)
        result = json.loads(out)
        self.assertEqual(result["outcome"], "terminal-state")
        self.assertEqual(json.loads(result["payload"])["option"], 3)

    def test_bad_config_exits_2_and_a_fetch_failure_exits_1(self):
        self.assertEqual(self.run_main("{}")[0], 2)
        self.assertEqual(self.run_main('{"ticket": "PROJ-9"}', error=RuntimeError("503"))[0], 1)


if __name__ == "__main__":
    unittest.main()
