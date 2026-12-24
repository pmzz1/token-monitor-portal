"""Offline tests for the host quota timer. No Docker or database required."""

import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import patch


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


if __name__ == "__main__":
    unittest.main()
