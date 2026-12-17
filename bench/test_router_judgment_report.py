from __future__ import annotations

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from router_judgment_budget import ARMS, JudgmentBudget
from router_judgment_report import check_settlements, summarize


def cell(task, arm, reward=1, model="fixture/a", tier_cost: int | None = 30) -> dict[str, Any]:
    return {"task": task, "rep": 0, "arm": arm, "mode": "paid", "reward_binary": reward,
            "model": model, "elapsedMs": 10, "chargesMicroUsd": {"tier": tier_cost,
            "pool": 0 if arm == "control" else 10, "execution": 100}}


class RouterJudgmentReportTest(unittest.TestCase):
    def test_pairs_by_task_and_excludes_incomplete_and_mock_groups(self):
        rows = [cell("a", arm, reward=int(arm != "control"), model="fixture/" + arm)
                for arm in ("control", "v1", "v2", "v3")]
        rows += [cell("incomplete", "v1")]
        rows += [dict(cell("mock", arm), mode="mock") for arm in ("control", "v1", "v2", "v3")]
        result = summarize(rows)
        self.assertEqual(result["pairedGroups"], 1)
        self.assertEqual(result["incompleteGroups"], 1)
        self.assertEqual(result["mockCellsExcluded"], 4)
        first, second, third = result["comparisons"]
        self.assertEqual([first["netPasses"], second["netPasses"], third["netPasses"]], [1, 0, 0])
        self.assertEqual(first["modelChanges"], 1)
        self.assertEqual(first["chargesMicroUsd"], {"before": 130, "after": 140})
        self.assertEqual(first["chargesByStageMicroUsd"]["pool"], {"before": 0, "after": 10})

    def test_unknown_cost_is_not_zero_and_same_dispatch_is_not_effect_evidence(self):
        rows = [cell("a", arm, tier_cost=None) for arm in ("control", "v1", "v2", "v3")]
        report = summarize(rows)
        self.assertEqual(report["comparisons"][0]["chargesMicroUsd"], {"before": None, "after": None})
        self.assertEqual(report["comparisons"][0]["modelChanges"], 0)
        self.assertEqual(report["comparisons"][0]["dispatchEvidence"], "no-observed-change")

    def test_separates_tier_changes_from_same_tier_dispatch_changes(self):
        rows = []
        for task, next_tier in (("same", "general"), ("changed", "frontier"), ("unknown", None)):
            for arm in ("control", "v1", "v2", "v3"):
                rows.append(dict(cell(task, arm, model="fixture/" + arm),
                                 selectedTier="general" if arm == "control" else next_tier,
                                 poolOutcome=None if arm == "control" else "low-confidence",
                                 stageElapsedMs={"tier": 7, "pool": None if arm == "control" else 3}))
        report = summarize(rows)
        comparison = report["comparisons"][0]
        self.assertEqual(comparison["tierEvidence"], {"changed": 1, "same": 1, "unknown": 1})
        self.assertEqual(comparison["sameTierModelChanges"], 1)
        self.assertEqual(comparison["routing"]["after"]["poolOutcomes"], {"low-confidence": 3})
        self.assertEqual(comparison["routing"]["before"]["meanStageElapsedMs"]["pool"], None)
        self.assertEqual(comparison["routing"]["after"]["meanStageElapsedMs"]["pool"], 3)
        self.assertEqual(report["pairsByTask"], {"changed": 1, "same": 1, "unknown": 1})

    def test_paid_pilot_is_not_a_formal_pair(self):
        rows = [cell("repo-extension-resolver", arm) for arm in ("control", "v1", "v2", "v3")]
        report = summarize(rows, pilot_task="repo-extension-resolver")
        self.assertEqual(report["pairedGroups"], 0)
        self.assertEqual(report["paidPilotCellsExcluded"], 4)
        self.assertIsNone(report["comparisons"][0]["passRates"]["after"])

    def test_checks_frozen_task_and_run_identity(self):
        task = {"slug": "a", "base": "a" * 40, "files": {"prompt.txt": "b" * 64}}
        common = {"base": task["base"], "taskFiles": task["files"], "experimentId": "night-1"}
        rows = [dict(cell("a", arm), **common) for arm in ("control", "v1", "v2", "v3")]
        self.assertEqual(summarize(rows, frozen_tasks={"a": task})["pairedGroups"], 1)
        for change in ({"task": "unfrozen"}, {"base": "c" * 40}, {"taskFiles": {}}, {"experimentId": "night-2"}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "frozen|experiment"):
                summarize([*rows[:-1], dict(rows[-1], **change)], frozen_tasks={"a": task})

    def test_formal_results_require_matching_settlements(self):
        rows = [cell("a", arm) for arm in ARMS]
        for row in rows:
            row["experimentId"] = "night-1"
        pair = '["night-1","a",0]'
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "budget.sqlite3"
            with self.assertRaisesRegex(ValueError, "ledger"):
                check_settlements(rows, path, "repo-extension-resolver")
            self.assertFalse(path.exists())
            budget = JudgmentBudget(path)
            ceilings = {row["arm"]: row["chargesMicroUsd"] for row in rows}
            budget.reserve(pair, ceilings)
            with self.assertRaisesRegex(ValueError, "unsettled"):
                check_settlements(rows, path, "repo-extension-resolver")
            for arm, charges in ceilings.items():
                for stage, amount in charges.items():
                    if amount:
                        budget.authorize_send(pair, arm, stage, stage, amount)
                budget.settle(pair, arm, charges)
            check_settlements(rows, path, "repo-extension-resolver")
            with self.assertRaisesRegex(ValueError, "unknown group"):
                check_settlements([dict(rows[0], experimentId="night-2")], path, "repo-extension-resolver")
            rows[-1] = dict(rows[-1], chargesMicroUsd={"tier": 0, "pool": 10, "execution": 100})
            with self.assertRaisesRegex(ValueError, "does not match"):
                check_settlements(rows, path, "repo-extension-resolver")

    def test_refuses_duplicate_paid_cells(self):
        row = cell("a", "v1")
        with self.assertRaisesRegex(ValueError, "duplicate"):
            summarize([row, row])


if __name__ == "__main__":
    unittest.main()
