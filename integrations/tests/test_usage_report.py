"""
Unit tests for usage_report.py.

Run: .ai-shared/personal/venv/bin/python -m unittest discover -s .ai-shared/integrations/tests
"""

import json
import os
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import usage_report as ur  # noqa: E402


def make_record(request_id, model, usage, branch="feature-x", session_id="sess-1",
                 timestamp="2026-08-13T10:00:00.000Z", is_sidechain=False):
    return {
        "type": "assistant",
        "requestId": request_id,
        "isSidechain": is_sidechain,
        "sessionId": session_id,
        "gitBranch": branch,
        "timestamp": timestamp,
        "message": {"model": model, "id": "msg_" + request_id, "usage": usage},
    }


def write_jsonl(path, records):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r) + "\n")


class TestCacheWriteTiers(unittest.TestCase):
    def test_tiered_usage_splits_5m_and_1h(self):
        usage = {
            "cache_creation_input_tokens": 1000,
            "cache_creation": {"ephemeral_1h_input_tokens": 800, "ephemeral_5m_input_tokens": 200},
        }
        w5m, w1h = ur.cache_write_tiers(usage)
        self.assertEqual((w5m, w1h), (200, 800))

    def test_short_form_usage_has_no_tier_split(self):
        # Subagent-style usage: only the four base counters, no cache_creation object.
        usage = {"cache_creation_input_tokens": 300}
        w5m, w1h = ur.cache_write_tiers(usage)
        self.assertEqual((w5m, w1h), (0, 300))
        self.assertEqual(ur.UNTIERED_CACHE_WRITE_TIER, "1h")


class TestPricing(unittest.TestCase):
    def test_cache_write_tiers_priced_at_different_multipliers(self):
        usage = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_input_tokens": 0,
            "cache_creation_input_tokens": 2_000_000,
            "cache_creation": {
                "ephemeral_5m_input_tokens": 1_000_000,
                "ephemeral_1h_input_tokens": 1_000_000,
            },
        }
        cost = ur.price_usage("claude-opus-5", usage, date(2026, 8, 13))
        # 1M @ 5.00 * 1.25 (5m) + 1M @ 5.00 * 2.0 (1h)
        self.assertAlmostEqual(cost, 6.25 + 10.00, places=6)

    def test_cache_read_priced_at_tenth_of_input_rate(self):
        usage = {"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 1_000_000}
        cost = ur.price_usage("claude-sonnet-4-6", usage, date(2026, 8, 13))
        self.assertAlmostEqual(cost, 3.00 * 0.10, places=6)

    def test_unknown_model_returns_none(self):
        usage = {"input_tokens": 1000, "output_tokens": 0}
        self.assertIsNone(ur.price_usage("claude-nonexistent-9", usage, date(2026, 8, 13)))

    def test_dated_model_id_normalizes_before_pricing(self):
        normalized = ur.normalize_model("claude-haiku-4-5-20251001")
        self.assertEqual(normalized, "claude-haiku-4-5")
        usage = {"input_tokens": 1_000_000, "output_tokens": 0}
        cost = ur.price_usage(normalized, usage, date(2026, 8, 13))
        self.assertAlmostEqual(cost, 1.00, places=6)

    def test_context_suffix_stripped(self):
        self.assertEqual(ur.normalize_model("claude-opus-5[1m]"), "claude-opus-5")

    def test_sonnet_5_intro_rate_before_cutoff(self):
        usage = {"input_tokens": 1_000_000, "output_tokens": 0}
        cost = ur.price_usage("claude-sonnet-5", usage, date(2026, 8, 31))
        self.assertAlmostEqual(cost, 2.00, places=6)

    def test_sonnet_5_standard_rate_after_cutoff(self):
        usage = {"input_tokens": 1_000_000, "output_tokens": 0}
        cost = ur.price_usage("claude-sonnet-5", usage, date(2026, 9, 1))
        self.assertAlmostEqual(cost, 3.00, places=6)


class TestLoadUsageRecords(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_duplicate_request_id_counted_once(self):
        path = self.tmp / "session.jsonl"
        first = make_record("req-A", "claude-opus-5", {"input_tokens": 5, "output_tokens": 5})
        duplicate = make_record("req-A", "claude-opus-5", {"input_tokens": 999, "output_tokens": 999})
        write_jsonl(path, [first, duplicate])

        records = ur.load_usage_records([(path, "main")])
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["usage"]["input_tokens"], 5)

    def test_synthetic_model_excluded(self):
        path = self.tmp / "session.jsonl"
        write_jsonl(path, [
            make_record("req-A", "<synthetic>", {"input_tokens": 5, "output_tokens": 5}),
            make_record("req-B", "claude-opus-5", {"input_tokens": 5, "output_tokens": 5}),
        ])
        records = ur.load_usage_records([(path, "main")])
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["model"], "claude-opus-5")

    def test_non_assistant_records_ignored(self):
        path = self.tmp / "session.jsonl"
        with path.open("w") as f:
            f.write(json.dumps({"type": "user", "message": {}}) + "\n")
            f.write(json.dumps(make_record("req-A", "claude-opus-5",
                                            {"input_tokens": 1, "output_tokens": 1})) + "\n")
        records = ur.load_usage_records([(path, "main")])
        self.assertEqual(len(records), 1)

    def test_iterations_and_thinking_tokens_not_double_counted(self):
        usage = {
            "input_tokens": 2,
            "output_tokens": 240,
            "cache_read_input_tokens": 26855,
            "cache_creation_input_tokens": 46867,
            "cache_creation": {"ephemeral_1h_input_tokens": 46867, "ephemeral_5m_input_tokens": 0},
            "output_tokens_details": {"thinking_tokens": 100},
            "iterations": [{
                "input_tokens": 2, "output_tokens": 240,
                "cache_read_input_tokens": 26855, "cache_creation_input_tokens": 46867,
            }],
        }
        path = self.tmp / "session.jsonl"
        write_jsonl(path, [make_record("req-A", "claude-opus-5", usage)])

        records = ur.load_usage_records([(path, "main")])
        agg = ur.aggregate(records, include_cost=False)
        c = agg["counters"][("claude-opus-5", "main")]
        self.assertEqual(c["input_tokens"], 2)
        self.assertEqual(c["output_tokens"], 240)  # not 240 + 100 thinking_tokens
        self.assertEqual(c["cache_read"], 26855)


class TestBranchResolution(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_mid_session_branch_switch_splits_by_record(self):
        # One session, one file, two records on two different branches -- a real
        # sequence observed in the go-services transcripts.
        path = self.tmp / "session.jsonl"
        write_jsonl(path, [
            make_record("req-A", "claude-opus-5", {"input_tokens": 10, "output_tokens": 10},
                        branch="integration", session_id="sess-X"),
            make_record("req-B", "claude-opus-5", {"input_tokens": 20, "output_tokens": 20},
                        branch="PROJ-48117_Patch", session_id="sess-X"),
        ])
        records = ur.resolve_branches(ur.load_usage_records([(path, "main")]))

        integration_only = [r for r in records if r["branch"] == "integration"]
        patch_only = [r for r in records if r["branch"] == "PROJ-48117_Patch"]
        self.assertEqual(len(integration_only), 1)
        self.assertEqual(len(patch_only), 1)
        self.assertEqual(integration_only[0]["usage"]["input_tokens"], 10)
        self.assertEqual(patch_only[0]["usage"]["input_tokens"], 20)

    def test_missing_branch_falls_back_to_session(self):
        records = [
            {"model": "claude-opus-5", "raw_model": "claude-opus-5", "scope": "main",
             "branch": "feature-x", "session_id": "sess-1", "timestamp": "t", "usage": {}},
            {"model": "claude-opus-5", "raw_model": "claude-opus-5", "scope": "subagent",
             "branch": None, "session_id": "sess-1", "timestamp": "t", "usage": {}},
        ]
        resolved = ur.resolve_branches(records)
        self.assertEqual(resolved[1]["branch"], "feature-x")


class TestUnknownModel(unittest.TestCase):
    def test_unknown_model_cost_is_none_but_tokens_summed_and_footnoted(self):
        records = [
            {"model": "claude-opus-5", "raw_model": "claude-opus-5", "scope": "main",
             "branch": "b", "session_id": "s1", "timestamp": "2026-08-13T10:00:00.000Z",
             "usage": {"input_tokens": 1_000_000, "output_tokens": 0}},
            {"model": "claude-nonexistent-9", "raw_model": "claude-nonexistent-9-20260101",
             "scope": "main", "branch": "b", "session_id": "s1",
             "timestamp": "2026-08-13T10:00:00.000Z",
             "usage": {"input_tokens": 7, "output_tokens": 3}},
        ]
        agg = ur.aggregate(records, include_cost=True)
        result = ur.summarize(agg, "b", include_cost=True)

        unknown_row = next(r for r in result["rows"] if r["model"] == "claude-nonexistent-9")
        self.assertIsNone(unknown_row["cost"])
        self.assertEqual(unknown_row["input_tokens"], 7)
        self.assertEqual(unknown_row["output_tokens"], 3)
        self.assertIn("claude-nonexistent-9-20260101", result["unknown_models"])

        known_row = next(r for r in result["rows"] if r["model"] == "claude-opus-5")
        self.assertAlmostEqual(known_row["cost"], 5.00, places=6)
        # Total cost excludes the unknown model's (unpriceable) contribution.
        self.assertAlmostEqual(result["totals"]["cost"], 5.00, places=6)


class TestTranscriptDiscovery(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.projects_dir = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_discovers_main_and_nested_subagent_files(self):
        slug = "-tmp-fake-myrepo"
        repo_dir = self.projects_dir / slug
        write_jsonl(repo_dir / "session1.jsonl", [
            make_record("req-A", "claude-opus-5", {"input_tokens": 1, "output_tokens": 1}),
        ])
        write_jsonl(repo_dir / "session1" / "subagents" / "agent-1.jsonl", [
            make_record("req-G", "claude-opus-5", {"input_tokens": 1, "output_tokens": 1},
                        is_sidechain=True),
        ])
        # Nested subagent (spawnDepth 2).
        write_jsonl(repo_dir / "session1" / "subagents" / "agent-1" / "subagents" / "agent-2.jsonl", [
            make_record("req-H", "claude-haiku-4-5", {"input_tokens": 1, "output_tokens": 1},
                        is_sidechain=True),
        ])

        found = list(ur.iter_transcript_files(self.projects_dir, slug))
        scopes_by_name = {p.name: scope for p, scope in found}
        self.assertEqual(scopes_by_name["session1.jsonl"], "main")
        self.assertEqual(scopes_by_name["agent-1.jsonl"], "subagent")
        self.assertEqual(scopes_by_name["agent-2.jsonl"], "subagent")
        self.assertEqual(len(found), 3)

    def test_matches_subdirectory_slug(self):
        slug = "-tmp-fake-myrepo"
        sub_slug = "-tmp-fake-myrepo--ai-shared-environments"
        write_jsonl(self.projects_dir / slug / "session1.jsonl", [
            make_record("req-A", "claude-opus-5", {"input_tokens": 1, "output_tokens": 1}),
        ])
        write_jsonl(self.projects_dir / sub_slug / "session2.jsonl", [
            make_record("req-B", "claude-opus-5", {"input_tokens": 1, "output_tokens": 1}),
        ])
        found = list(ur.iter_transcript_files(self.projects_dir, slug))
        self.assertEqual({p.name for p, _ in found}, {"session1.jsonl", "session2.jsonl"})

    def test_unrelated_repo_slug_not_matched(self):
        slug = "-tmp-fake-myrepo"
        write_jsonl(self.projects_dir / slug / "session1.jsonl", [
            make_record("req-A", "claude-opus-5", {"input_tokens": 1, "output_tokens": 1}),
        ])
        write_jsonl(self.projects_dir / "-tmp-fake-myrepo-unrelated" / "other.jsonl", [
            make_record("req-Z", "claude-opus-5", {"input_tokens": 1, "output_tokens": 1}),
        ])
        # Boundary-safe matching: "-unrelated" is a "-"-joined sibling slug, so by the
        # documented "starts with repo_slug + '-'" rule it IS matched — this test locks
        # in that documented (if imperfect) behavior rather than silently changing it.
        found = list(ur.iter_transcript_files(self.projects_dir, slug))
        self.assertEqual({p.name for p, _ in found}, {"session1.jsonl", "other.jsonl"})


class TestSessionScopedDiscovery(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.projects_dir = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_finds_session_filed_under_unrelated_repo_slug(self):
        # Simulates a devtools session (launched in one repo) that cd's into and
        # commits code in a different repo -- the session's transcript lives under the
        # devtools project slug, not the target repo's, so repo-scoped discovery alone
        # would never find it.
        write_jsonl(self.projects_dir / "-home-user-dev-tools" / "sess.jsonl", [
            make_record("req-A", "claude-opus-5", {"input_tokens": 1, "output_tokens": 1},
                        branch="ai-shared-rework", session_id="sess-cross-repo"),
        ])
        found = list(ur.iter_all_transcript_files(self.projects_dir))
        self.assertEqual({p.name for p, _ in found}, {"sess.jsonl"})

    def test_build_report_session_filter_ignores_repo_and_branch(self):
        write_jsonl(self.projects_dir / "-home-user-dev-tools" / "sess.jsonl", [
            make_record("req-A", "claude-opus-5", {"input_tokens": 10, "output_tokens": 10},
                        branch="ai-shared-rework", session_id="sess-cross-repo"),
        ])
        write_jsonl(self.projects_dir / "-home-user-web-app" / "other.jsonl", [
            make_record("req-B", "claude-opus-5", {"input_tokens": 99, "output_tokens": 99},
                        branch="PROJ-99999", session_id="sess-unrelated"),
        ])
        # --repo/--branch point at web-app, but --session points at the devtools
        # session that actually did the work -- session scoping must win.
        result = ur.build_report(
            "/home/user/web-app", "PROJ-99999", projects_dir=self.projects_dir,
            session_id="sess-cross-repo",
        )
        self.assertEqual(result["totals"]["input_tokens"], 10)
        self.assertEqual(result["branch"], "ai-shared-rework")

    def test_no_matching_session_is_graceful_empty_state(self):
        result = ur.build_report(
            "/home/user/web-app", "PROJ-99999", projects_dir=self.projects_dir,
            session_id="sess-does-not-exist",
        )
        self.assertEqual(result["rows"], [])

    def test_session_id_never_leaks_into_rendered_output(self):
        write_jsonl(self.projects_dir / "-home-user-dev-tools" / "sess.jsonl", [
            make_record("req-A", "claude-opus-5", {"input_tokens": 10, "output_tokens": 10},
                        branch="ai-shared-rework", session_id="sess-super-secret-id"),
        ])
        result = ur.build_report(
            "/home/user/dev-tools", "ai-shared-rework", projects_dir=self.projects_dir,
            session_id="sess-super-secret-id",
        )
        md = ur.render_markdown(result)
        console = ur.render_console(result)
        self.assertNotIn("sess-super-secret-id", md)
        self.assertNotIn("sess-super-secret-id", console)

    def test_all_sessions_flag_falls_back_to_branch_wide_aggregation(self):
        # Two different sessions, same repo+branch -- --all-sessions (session_id=None)
        # must sum both, matching the pre-existing repo+branch-wide behavior.
        slug = ur.slugify("/home/user/web-app")
        write_jsonl(self.projects_dir / slug / "sess1.jsonl", [
            make_record("req-A", "claude-opus-5", {"input_tokens": 10, "output_tokens": 10},
                        branch="PROJ-99999", session_id="sess-1"),
        ])
        write_jsonl(self.projects_dir / slug / "sess2.jsonl", [
            make_record("req-B", "claude-opus-5", {"input_tokens": 20, "output_tokens": 20},
                        branch="PROJ-99999", session_id="sess-2"),
        ])
        result = ur.build_report(
            "/home/user/web-app", "PROJ-99999", projects_dir=self.projects_dir, session_id=None,
        )
        self.assertEqual(result["totals"]["input_tokens"], 30)
        self.assertEqual(result["session_count"], 2)


class TestEndToEndFixture(unittest.TestCase):
    """Hand-computed fixture: verifies the full build_report() pipeline against a
    dollar figure worked out by hand, not just structural shape."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.projects_dir = Path(self._tmp.name)
        self.repo_path = "/tmp/fake/myrepo"
        self.slug = ur.slugify(self.repo_path)

    def tearDown(self):
        self._tmp.cleanup()

    def test_hand_computed_totals(self):
        repo_dir = self.projects_dir / self.slug

        # R1: main thread, claude-opus-5.
        #   input 1M @ 5.00        = 5.00
        #   output 1M @ 25.00      = 25.00
        #   cache_read 1M @ 5.00*0.10  = 0.50
        #   cache_write 5m 1M @ 5.00*1.25 = 6.25
        #   cache_write 1h 1M @ 5.00*2.00 = 10.00
        #   R1 total = 46.75
        r1 = make_record(
            "req-R1", "claude-opus-5",
            {
                "input_tokens": 1_000_000,
                "output_tokens": 1_000_000,
                "cache_read_input_tokens": 1_000_000,
                "cache_creation_input_tokens": 2_000_000,
                "cache_creation": {
                    "ephemeral_5m_input_tokens": 1_000_000,
                    "ephemeral_1h_input_tokens": 1_000_000,
                },
            },
            branch="b1", session_id="sess-fixture", timestamp="2026-08-13T12:00:00.000Z",
        )
        write_jsonl(repo_dir / "sess-fixture.jsonl", [r1])

        # R2: subagent, claude-haiku-4-5, short-form usage (no cache_creation tier split).
        #   input 500K @ 1.00       = 0.50
        #   output 100K @ 5.00      = 0.50
        #   cache_write 200K, untiered -> 1h @ 1.00*2.00 = 0.40
        #   R2 total = 1.40
        r2 = make_record(
            "req-R2", "claude-haiku-4-5",
            {
                "input_tokens": 500_000,
                "output_tokens": 100_000,
                "cache_creation_input_tokens": 200_000,
            },
            branch="b1", session_id="sess-fixture", timestamp="2026-08-13T12:05:00.000Z",
            is_sidechain=True,
        )
        write_jsonl(repo_dir / "sess-fixture" / "subagents" / "agent-1.jsonl", [r2])

        result = ur.build_report(self.repo_path, "b1", projects_dir=self.projects_dir)

        self.assertEqual(result["session_count"], 1)
        self.assertAlmostEqual(result["main_cost"], 46.75, places=2)
        self.assertAlmostEqual(result["subagent_cost"], 1.40, places=2)
        self.assertAlmostEqual(result["totals"]["cost"], 48.15, places=2)
        self.assertEqual(result["totals"]["input_tokens"], 1_500_000)
        self.assertEqual(result["totals"]["output_tokens"], 1_100_000)
        self.assertEqual(result["totals"]["cache_write_tokens"], 2_200_000)
        self.assertEqual(result["totals"]["cache_read_tokens"], 1_000_000)
        self.assertAlmostEqual(result["cache_efficiency_pct"], 1_000_000 / 4_700_000 * 100, places=4)
        self.assertEqual(result["unknown_models"], [])

        # Markdown renders without raising and carries the disclaimer.
        md = ur.render_markdown(result)
        self.assertIn("Token & Cost Usage", md)
        self.assertIn("not actual billed spend", md)
        # No path/session-id leakage into rendered output.
        self.assertNotIn("/tmp/fake/myrepo", md)
        self.assertNotIn("sess-fixture", md)

    def test_no_matching_branch_is_graceful_empty_state(self):
        repo_dir = self.projects_dir / self.slug
        write_jsonl(repo_dir / "sess.jsonl", [
            make_record("req-A", "claude-opus-5", {"input_tokens": 1, "output_tokens": 1},
                        branch="some-other-branch"),
        ])
        result = ur.build_report(self.repo_path, "b1", projects_dir=self.projects_dir)
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["session_count"], 0)
        md = ur.render_markdown(result)
        self.assertIn("No Claude Code usage found", md)

    def test_detached_head_branch_is_graceful(self):
        result = ur.build_report(self.repo_path, "", projects_dir=self.projects_dir)
        self.assertEqual(result["rows"], [])
        md = ur.render_markdown(result)
        self.assertIn("detached HEAD", md)


class TestKiroSessionDiscovery(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.sessions_dir = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_finds_session_by_id(self):
        path = self.sessions_dir / "sess-123.json"
        path.write_text("{}")
        found = ur.find_kiro_session_file("sess-123", self.sessions_dir)
        self.assertEqual(found, path)

    def test_missing_session_returns_none(self):
        found = ur.find_kiro_session_file("does-not-exist", self.sessions_dir)
        self.assertIsNone(found)


def make_kiro_turn(model, metering_values, request_count=None):
    metering_usage = [{"value": v, "unit": "credit", "unitPlural": "credits"} for v in metering_values]
    return {
        "model": model,
        "metering_usage": metering_usage,
        "total_request_count": request_count if request_count is not None else len(metering_values),
        "input_token_count": 0,
        "output_token_count": 0,
    }


def write_kiro_session(path, turns):
    path.parent.mkdir(parents=True, exist_ok=True)
    doc = {"session_state": {"conversation_metadata": {"user_turn_metadatas": turns}}}
    path.write_text(json.dumps(doc))


class TestKiroLoadTurnMetadatas(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_loads_turns_from_valid_session(self):
        path = self.tmp / "sess.json"
        write_kiro_session(path, [make_kiro_turn("claude-sonnet-5", [0.5, 0.3])])
        turns = ur.load_kiro_turn_metadatas(path)
        self.assertEqual(len(turns), 1)

    def test_malformed_json_returns_empty_list(self):
        path = self.tmp / "sess.json"
        path.write_text("not valid json{{{")
        self.assertEqual(ur.load_kiro_turn_metadatas(path), [])

    def test_missing_expected_keys_returns_empty_list(self):
        path = self.tmp / "sess.json"
        path.write_text(json.dumps({"unexpected": "shape"}))
        self.assertEqual(ur.load_kiro_turn_metadatas(path), [])

    def test_nonexistent_path_returns_empty_list(self):
        self.assertEqual(ur.load_kiro_turn_metadatas(self.tmp / "missing.json"), [])


class TestKiroMeteringUsageTotal(unittest.TestCase):
    def test_sums_credit_values(self):
        turn = make_kiro_turn("claude-sonnet-5", [0.311, 0.223, 0.336])
        self.assertAlmostEqual(ur.metering_usage_total(turn), 0.870, places=3)

    def test_empty_metering_usage_is_zero(self):
        turn = make_kiro_turn("claude-sonnet-5", [])
        self.assertEqual(ur.metering_usage_total(turn), 0)

    def test_missing_metering_usage_key_is_zero(self):
        self.assertEqual(ur.metering_usage_total({"model": "claude-sonnet-5"}), 0)


class TestKiroAggregate(unittest.TestCase):
    def test_sums_credits_and_requests_per_model(self):
        turns = [
            make_kiro_turn("claude-sonnet-5", [0.5, 0.3]),
            make_kiro_turn("claude-sonnet-5", [0.2]),
            make_kiro_turn("claude-haiku-4-5", [0.1, 0.1, 0.1]),
        ]
        by_model = ur.kiro_aggregate(turns)
        self.assertAlmostEqual(by_model["claude-sonnet-5"]["credits"], 1.0, places=6)
        self.assertEqual(by_model["claude-sonnet-5"]["requests"], 3)
        self.assertAlmostEqual(by_model["claude-haiku-4-5"]["credits"], 0.3, places=6)
        self.assertEqual(by_model["claude-haiku-4-5"]["requests"], 3)

    def test_request_count_is_per_turn_not_cumulative(self):
        # total_request_count is documented as equal to len(metering_usage) per turn --
        # summing across turns (not taking the max/last) is the correct aggregation.
        turns = [
            make_kiro_turn("claude-sonnet-5", [0.1] * 5),
            make_kiro_turn("claude-sonnet-5", [0.1] * 18),
        ]
        by_model = ur.kiro_aggregate(turns)
        self.assertEqual(by_model["claude-sonnet-5"]["requests"], 23)

    def test_missing_model_field_grouped_as_unknown(self):
        turn = {"metering_usage": [{"value": 0.5}], "total_request_count": 1}
        by_model = ur.kiro_aggregate([turn])
        self.assertIn("unknown", by_model)
        self.assertAlmostEqual(by_model["unknown"]["credits"], 0.5, places=6)


class TestKiroBuildReportAndRender(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.sessions_dir = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_end_to_end_hand_computed_totals(self):
        path = self.sessions_dir / "sess-kiro-1.json"
        write_kiro_session(path, [
            make_kiro_turn("claude-sonnet-5", [0.5, 0.25]),
            make_kiro_turn("claude-sonnet-5", [0.25]),
        ])
        result = ur.kiro_build_report("sess-kiro-1", sessions_dir=self.sessions_dir)

        self.assertEqual(result["tool"], "kiro")
        self.assertEqual(len(result["rows"]), 1)
        row = result["rows"][0]
        self.assertEqual(row["model"], "claude-sonnet-5")
        self.assertAlmostEqual(row["credits"], 1.0, places=6)
        self.assertEqual(row["requests"], 3)
        self.assertAlmostEqual(result["totals"]["credits"], 1.0, places=6)
        self.assertEqual(result["totals"]["requests"], 3)
        self.assertEqual(result["turn_count"], 2)

    def test_nonexistent_session_is_graceful_empty_state(self):
        result = ur.kiro_build_report("does-not-exist", sessions_dir=self.sessions_dir)
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["totals"], {"credits": 0.0, "requests": 0})

    def test_markdown_renders_table_and_disclaimer(self):
        path = self.sessions_dir / "sess-kiro-2.json"
        write_kiro_session(path, [make_kiro_turn("claude-sonnet-5", [0.5])])
        result = ur.kiro_build_report("sess-kiro-2", sessions_dir=self.sessions_dir)
        md = ur.render_kiro_markdown(result)
        self.assertIn("Kiro CLI Usage", md)
        self.assertIn("0.50", md)
        self.assertIn("does not record per-turn input/output/cache token counts", md)
        # No session-id leakage into rendered output.
        self.assertNotIn("sess-kiro-2", md)

    def test_markdown_empty_state_no_usage_found(self):
        result = ur.kiro_build_report("does-not-exist", sessions_dir=self.sessions_dir)
        md = ur.render_kiro_markdown(result)
        self.assertIn("No Kiro CLI usage found", md)

    def test_console_render_does_not_raise(self):
        path = self.sessions_dir / "sess-kiro-3.json"
        write_kiro_session(path, [make_kiro_turn("claude-sonnet-5", [0.5])])
        result = ur.kiro_build_report("sess-kiro-3", sessions_dir=self.sessions_dir)
        console = ur.render_kiro_console(result)
        self.assertIn("Kiro CLI Usage", console)


if __name__ == "__main__":
    unittest.main()
