"""Offline tests for the host quota timer. No Docker or database required."""

import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True


path = Path(__file__).resolve().parents[1] / "deploy" / "export-sub2api-quota.py"
spec = importlib.util.spec_from_file_location("quota_export", path)
export = importlib.util.module_from_spec(spec)
spec.loader.exec_module(export)


class WeeklyRankingTests(unittest.TestCase):
    def test_network_changes_and_transitive_links(self):
        links = [
            [30, 33, 90], [50, 33, 5], [50, 99, 6], [10, 99, 1],
            [30, None, 4], [20, None, 200], [20, 88, 10],
        ]
        expected = [
            {"group": 2, "usedTokens": "210"},
            {"group": 1, "usedTokens": "106"},
        ]
        self.assertEqual(export.build_ranking(links), expected)
        self.assertEqual(export.build_ranking(links[::-1]), expected)

    def test_missing_sources_do_not_link_unrelated_sessions(self):
        links = [
            [1, 42, 10], [2, 43, 3], [None, 42, 5], [None, 43, 12],
            [None, 77, 1], [None, None, 2],
        ]
        self.assertEqual(export.build_ranking(links), [
            {"group": 1, "usedTokens": "15"},
            {"group": 2, "usedTokens": "15"},
            {"group": 0, "usedTokens": "3"},
        ])

    def test_cap_preserves_denominator_and_large_integers(self):
        links = [[i, None, 10**17 + i] for i in range(1, 104)]
        groups = export.build_ranking(links)
        self.assertEqual(len(groups), 101)
        self.assertEqual(groups[0], {"group": 0, "usedTokens": "300000000000000306"})
        self.assertEqual(sum(int(g["usedTokens"]) for g in groups), sum(row[2] for row in links))
        self.assertEqual(export.build_ranking([]), [])
        self.assertEqual(export.build_ranking([[1, 1, 0]]), [])

    @patch.object(export.subprocess, "run")
    def test_only_public_fields_leave_exporter(self, run):
        item = {"label": "Plus", "usedTokens": "99", "weeklyUsedPercent": 2}
        run.return_value.stdout = json.dumps({
            "items": [{**item, "extra": "drop"}], "links": [[8001, 3123, 45]]
        })
        self.assertEqual(export.fetch_quota(0), {"items": [item]})
        self.assertEqual(export.fetch_quota(2), {
            "items": [item], "ranking": [{"group": 1, "usedTokens": "45"}]
        })
        self.assertIn("rank_id=2", run.call_args.args[0])
        self.assertIn("default_transaction_read_only=on", " ".join(run.call_args.args[0]))

    def test_sql_contains_not_materialized_and_15d_index_bound(self):
        self.assertIn("windows AS NOT MATERIALIZED (", export.QUERY_SQL)
        self.assertIn("AND u.created_at >= now() - interval '15 days'", export.QUERY_SQL)

    def test_should_write_on_missing_empty_or_corrupt_files(self):
        sample = {
            "schemaVersion": 2,
            "updatedAt": "2026-12-26T08:00:00Z",
            "items": [{"label": "Pro 200", "usedTokens": "100", "weeklyUsedPercent": 5}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "sub2api-quota.json"
            # 1. File does not exist (first boot)
            self.assertTrue(export.should_write_output(sample, str(out), now_ts=1000.0))

            # 2. Empty file
            out.write_text("", encoding="utf-8")
            os.utime(out, (1000.0, 1000.0))
            self.assertTrue(export.should_write_output(sample, str(out), now_ts=1010.0))

            # 3. Corrupt JSON
            out.write_text("{corrupt", encoding="utf-8")
            os.utime(out, (1000.0, 1000.0))
            self.assertTrue(export.should_write_output(sample, str(out), now_ts=1010.0))

            # 4. Non-object JSON or missing updatedAt
            out.write_text("[]", encoding="utf-8")
            os.utime(out, (1000.0, 1000.0))
            self.assertTrue(export.should_write_output(sample, str(out), now_ts=1010.0))

            out.write_text(json.dumps({"schemaVersion": 2, "items": sample["items"]}), encoding="utf-8")
            os.utime(out, (1000.0, 1000.0))
            self.assertTrue(export.should_write_output(sample, str(out), now_ts=1010.0))

    def test_skip_unchanged_within_300s_and_heartbeat_or_reset_writes(self):
        base_t = 1_700_000_000.0
        initial = {
            "schemaVersion": 2,
            "updatedAt": "2026-12-26T08:00:00Z",
            "items": [{"label": "Pro 200", "usedTokens": "500000", "weeklyUsedPercent": 35}],
            "ranking": [{"group": 1, "usedTokens": "500000"}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "sub2api-quota.json"
            out.write_text(json.dumps(initial, indent=2) + "\n", encoding="utf-8")
            os.utime(out, (base_t, base_t))

            # Unchanged payload (only updatedAt differs) within 300s -> skip fsync write
            same_effective = {**initial, "updatedAt": "2026-12-26T08:00:30Z"}
            self.assertFalse(export.should_write_output(same_effective, str(out), now_ts=base_t + 30.0))
            self.assertFalse(export.should_write_output(same_effective, str(out), now_ts=base_t + 299.9))

            # 5-minute (300s) heartbeat boundary -> must renew write
            self.assertTrue(export.should_write_output(same_effective, str(out), now_ts=base_t + 300.0))

            # Clock rollback (future mtime > 5s) -> self-heal write
            self.assertTrue(export.should_write_output(same_effective, str(out), now_ts=base_t - 10.0))

            # Weekly reset to zero within 30s -> must write immediately
            zeroed = {
                "schemaVersion": 2,
                "updatedAt": "2026-12-26T08:00:30Z",
                "items": [{"label": "Pro 200", "usedTokens": "0", "weeklyUsedPercent": 0}],
                "ranking": [],
            }
            self.assertTrue(export.should_write_output(zeroed, str(out), now_ts=base_t + 30.0))

            # Toggling SUB2API_RANK_KEY_ID off (removing ranking key) -> must write immediately
            no_ranking = {
                "schemaVersion": 2,
                "updatedAt": "2026-12-26T08:00:30Z",
                "items": initial["items"],
            }
            self.assertTrue(export.should_write_output(no_ranking, str(out), now_ts=base_t + 30.0))

    @patch.object(export, "write_atomic")
    @patch.object(export, "fetch_quota")
    def test_main_skips_write_when_unchanged_and_writes_when_changed(self, mock_fetch, mock_write):
        quota = {"items": [{"label": "Plus", "usedTokens": "42", "weeklyUsedPercent": 1}]}
        mock_fetch.return_value = quota
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "sub2api-quota.json"
            with patch.object(export, "OUT_PATH", str(out)), patch.dict(os.environ, {"SUB2API_RANK_KEY_ID": "0"}, clear=False):
                # 1. Missing file -> writes
                self.assertEqual(export.main(), 0)
                self.assertEqual(mock_write.call_count, 1)
                written_payload = mock_write.call_args.args[0]
                out.write_text(json.dumps(written_payload) + "\n", encoding="utf-8")

                # 2. Immediate next tick with identical quota -> skips write_atomic
                mock_write.reset_mock()
                self.assertEqual(export.main(), 0)
                self.assertEqual(mock_write.call_count, 0)

                # 3. Quota changed -> calls write_atomic
                mock_fetch.return_value = {"items": [{"label": "Plus", "usedTokens": "99", "weeklyUsedPercent": 2}]}
                self.assertEqual(export.main(), 0)
                self.assertEqual(mock_write.call_count, 1)


if __name__ == "__main__":
    unittest.main()
