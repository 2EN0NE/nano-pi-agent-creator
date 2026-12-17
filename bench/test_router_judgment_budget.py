from __future__ import annotations

import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from router_judgment_budget import BudgetDenied, JudgmentBudget


class JudgmentBudgetTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "budget.sqlite3"
        self.budget = JudgmentBudget(self.db)

    def plan(self, cost: int = 100_000) -> dict[str, dict[str, int | None]]:
        return {arm: {"tier": cost, "pool": 0 if arm == "control" else cost, "execution": cost}
                for arm in ("control", "v1", "v2", "v3")}

    def authorize_cell(self, pair, arm, ceilings):
        for stage, amount in ceilings.items():
            if amount:
                self.budget.authorize_send(pair, arm, stage, stage, amount)

    def test_group_reserves_all_arms_and_inflight_money_before_first_send(self):
        self.budget.reserve("pilot", self.plan(2_700_000))
        with self.assertRaises(BudgetDenied):
            JudgmentBudget(self.db).reserve("next", self.plan(1_000_000))
        with self.assertRaises(BudgetDenied):
            self.budget.reserve("pilot", self.plan())
        self.authorize_cell("pilot", "v1", self.plan(2_700_000)["v1"])
        self.budget.settle("pilot", "v1", {"tier": 100, "pool": 50, "execution": 200})
        self.assertEqual(self.budget.snapshot()["v1"], {"spent": 350, "reserved": 0})
        self.assertEqual(self.budget.snapshot()["v2"], {"spent": 0, "reserved": 8_100_000})

    def test_pair_statement_distinguishes_pending_and_zero_settlement(self):
        self.budget.reserve("pilot", self.plan())
        self.budget.authorize_send("pilot", "v1", "tier", "first", 50)
        self.budget.authorize_send("pilot", "v1", "tier", "retry", 60)
        statement = JudgmentBudget(self.db).statement("pilot")
        self.assertEqual(statement["v1"]["tier"], {
            "ceiling": 100_000, "sendCount": 2, "authorized": 110, "charge": None,
        })
        self.assertIsNone(statement["control"]["pool"]["charge"])
        self.budget.settle("pilot", "v1", {"tier": 70, "pool": 0, "execution": 0})
        statement = JudgmentBudget(self.db).statement("pilot")
        self.assertEqual(statement["v1"]["tier"]["charge"], 70)
        self.assertEqual(statement["v1"]["pool"]["charge"], 0)
        self.assertIsNone(statement["control"]["pool"]["charge"])
        with self.assertRaisesRegex(BudgetDenied, "unknown group"):
            self.budget.statement("typo")

    def test_caps_apply_before_group_admission_and_pilot_counts_toward_them(self):
        arm_only = self.plan(100_000)
        arm_only["v1"]["execution"] = 9_800_001
        with self.assertRaisesRegex(BudgetDenied, "arm cap"):
            self.budget.reserve("too-much-per-arm", arm_only)
        with self.assertRaisesRegex(BudgetDenied, "total cap"):
            self.budget.reserve("too-much-globally", self.plan(2_727_273))
        plan = self.plan(2_700_000)
        self.budget.reserve("pilot", plan)
        for arm, costs in plan.items():
            self.authorize_cell("pilot", arm, costs)
            self.budget.settle("pilot", arm, costs)
        with self.assertRaises(BudgetDenied):
            self.budget.reserve("total-exhausted", self.plan(100_000))
        self.assertEqual(self.budget.snapshot()["v3"]["spent"], 8_100_000)

    def test_concurrent_groups_cannot_both_admit_against_the_same_balance(self):
        def reserve(pair):
            try:
                JudgmentBudget(self.db).reserve(pair, self.plan(2_000_000))
            except BudgetDenied:
                return False
            return True

        with ThreadPoolExecutor(max_workers=2) as executor:
            self.assertEqual(sorted(executor.map(reserve, ("pilot", "next"))), [False, True])
        self.assertEqual(sum(a["reserved"] for a in self.budget.snapshot().values()), 22_000_000)

    def test_unknown_bounds_or_missing_stage_deny_the_whole_group(self):
        plan = self.plan()
        plan["v3"]["pool"] = None
        with self.assertRaises(BudgetDenied):
            self.budget.reserve("unknown", plan)
        self.assertEqual(sum(a["reserved"] for a in self.budget.snapshot().values()), 0)

    def test_unknown_settlement_retains_reserve_and_freezes_future_runs_after_restart(self):
        self.budget.reserve("pilot", self.plan())
        with self.assertRaises(BudgetDenied):
            self.budget.settle("pilot", "v1", {"tier": None, "pool": 100, "execution": 200})
        self.assertEqual(self.budget.snapshot()["v1"]["reserved"], 300_000)
        with self.assertRaises(BudgetDenied):
            JudgmentBudget(self.db).reserve("after-restart", self.plan())

    def test_release_unstarted_keeps_settled_and_started_reservations(self):
        self.budget.reserve("pilot", self.plan())
        self.budget.authorize_send("pilot", "v1", "tier", "t1", 100)
        self.budget.settle("pilot", "v1", {"tier": 10, "pool": 0, "execution": 0})
        self.budget.authorize_send("pilot", "v2", "tier", "t2", 50)
        with self.assertRaisesRegex(BudgetDenied, "started"):
            self.budget.release_unstarted("pilot")
        self.assertEqual(self.budget.snapshot()["v1"]["spent"], 10)
        self.assertEqual(self.budget.snapshot()["control"]["reserved"], 200_000)

    def test_ceiling_top_up_respects_arm_and_total_caps_and_cannot_touch_settled(self):
        self.budget.reserve("pilot", self.plan())
        self.budget.increase_ceiling("pilot", "v1", "execution", 9_500_000)
        self.assertEqual(self.budget.statement("pilot")["v1"]["execution"]["ceiling"], 9_500_000)
        with self.assertRaisesRegex(BudgetDenied, "arm cap"):
            self.budget.increase_ceiling("pilot", "v1", "execution", 9_900_000)
        self.authorize_cell("pilot", "control", self.plan()["control"])
        self.budget.settle("pilot", "control", {"tier": 10, "pool": 0, "execution": 10})
        with self.assertRaisesRegex(BudgetDenied, "active reservation"):
            self.budget.increase_ceiling("pilot", "control", "execution", 500_000)

    def test_malformed_bill_freezes_all_sends_after_restart(self):
        self.budget.reserve("pilot", self.plan())
        self.budget.authorize_send("pilot", "v1", "tier", "attempt-1", 100)
        with self.assertRaisesRegex(BudgetDenied, "unknown charge"):
            self.budget.settle("pilot", "v1", None)
        restarted = JudgmentBudget(self.db)
        self.assertEqual(restarted.snapshot()["v1"], {"spent": 0, "reserved": 300_000})
        with self.assertRaisesRegex(BudgetDenied, "uncertain"):
            restarted.authorize_send("pilot", "control", "tier", "attempt-1", 1)
        with self.assertRaisesRegex(BudgetDenied, "uncertain"):
            restarted.reserve("next", self.plan())

    def test_transport_must_consume_bound_before_each_attempt(self):
        sent = []

        def send(stage, request_id, bound):
            self.budget.authorize_send("pilot", "v1", stage, request_id, bound)
            sent.append(request_id)

        with self.assertRaises(BudgetDenied):
            send("tier", "before-reservation", 100)
        self.budget.reserve("pilot", self.plan())
        send("tier", "attempt-1", 80_000)
        send("pool", "pool-1", 50_000)
        send("execution", "execution-1", 100_000)
        for stage, request_id, bound in (("tier", "attempt-1", 5_000), ("tier", "retry", 21_000), ("pool", "unknown", None)):
            with self.assertRaises(BudgetDenied):
                send(stage, request_id, bound)
        self.assertEqual(sent, ["attempt-1", "pool-1", "execution-1"])

    def test_bill_cannot_exceed_authorized_sends_even_with_spare_reserve(self):
        self.budget.reserve("pilot", self.plan())
        self.budget.authorize_send("pilot", "v1", "tier", "tier-1", 50)
        with self.assertRaisesRegex(BudgetDenied, "authorized"):
            self.budget.settle("pilot", "v1", {"tier": 51, "pool": 0, "execution": 0})
        self.assertEqual(self.budget.snapshot()["v1"], {"spent": 0, "reserved": 300_000})
        with self.assertRaises(BudgetDenied):
            self.budget.authorize_send("pilot", "v2", "tier", "next", 1)

    def test_no_duplicate_settlement_and_cost_outside_envelope_freezes_ledger(self):
        self.budget.reserve("pilot", self.plan())
        self.authorize_cell("pilot", "control", self.plan()["control"])
        self.budget.settle("pilot", "control", {"tier": 100, "pool": 0, "execution": 200})
        with self.assertRaises(BudgetDenied):
            self.budget.settle("pilot", "control", {"tier": 100, "pool": 0, "execution": 200})
        with self.assertRaises(BudgetDenied):
            self.budget.settle("pilot", "v2", {"tier": 100, "pool": 100_001, "execution": 0})
        with self.assertRaises(BudgetDenied):
            self.budget.reserve("after-breach", self.plan())


if __name__ == "__main__":
    unittest.main()
