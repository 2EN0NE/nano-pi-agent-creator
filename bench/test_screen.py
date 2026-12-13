#!/usr/bin/env python3
"""`bench/screen-candidates.py` 的口径测试。

这组用例钉的是「零成本筛查不能自欺」的几条：
- reward 缺失（null）的 cell **不算失败也不算通过**（既不加分母也不当 0 分）；
- 「稳定失败」需要 n≥阈值且 fail 率达标，否则只能标 weak / insufficient-n；
- 预算上界取保守口径（存在 observed_max），不能拿均值当上界。

运行：python3 bench/test_screen.py
"""

import importlib.util
import json
import os
import tempfile
import unittest

_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "screen-candidates.py")
_spec = importlib.util.spec_from_file_location("screen_candidates", _PATH)
assert _spec and _spec.loader
sc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sc)


def cell(task, arm, rep, reward=None, cost=None, wall=None, tokens=None):
    return {
        "path": f"x/{arm}/{task}/{rep}/result.json",
        "arm": arm,
        "task": task,
        "rep": rep,
        "reward": reward,
        "cost": cost,
        "tokens": tokens,
        "wall": wall,
    }


class RewardDistributionTest(unittest.TestCase):
    def test_stable_fail_requires_min_n_and_full_fail(self):
        cells = [cell("t", "none", f"rep{i}", reward=0) for i in range(4)]
        dist = sc.reward_distribution(cells, "none", min_n=4, min_fail_rate=1.0)
        self.assertEqual(dist[0]["grade"], "stable-fail")
        self.assertEqual((dist[0]["n"], dist[0]["fail"]), (4, 4))

    def test_three_fails_is_not_stable(self):
        cells = [cell("t", "none", f"rep{i}", reward=0) for i in range(3)]
        dist = sc.reward_distribution(cells, "none", min_n=4, min_fail_rate=1.0)
        self.assertEqual(dist[0]["grade"], "insufficient-n")

    def test_high_fail_rate_below_threshold_grades_weak(self):
        cells = [cell("t", "none", f"rep{i}", reward=0) for i in range(3)] + [
            cell("t", "none", "rep3", reward=1)
        ]
        dist = sc.reward_distribution(cells, "none", min_n=4, min_fail_rate=1.0)
        self.assertEqual(dist[0]["grade"], "weak-fail")
        self.assertEqual(dist[0]["rate"], 0.75)

    def test_missing_reward_excluded_from_denominator(self):
        cells = [cell("t", "none", "rep0", reward=0), cell("t", "none", "rep1", reward=None)]
        dist = sc.reward_distribution(cells, "none", min_n=1, min_fail_rate=1.0)
        # 只算一条有效样本：n=1、fail=1，不因为"另一条没数据"把分母算成 2
        self.assertEqual((dist[0]["n"], dist[0]["fail"]), (1, 1))

    def test_all_missing_grades_unknown_not_stable(self):
        cells = [cell("t", "none", f"rep{i}", reward=None) for i in range(5)]
        dist = sc.reward_distribution(cells, "none", min_n=1, min_fail_rate=1.0)
        self.assertEqual(dist[0]["grade"], "unknown")
        self.assertIsNone(dist[0]["rate"])

    def test_other_arm_ignored(self):
        cells = [cell("t", "none", "rep0", reward=0), cell("t", "plugin-x", "rep0", reward=1)]
        dist = sc.reward_distribution(cells, "none", min_n=1, min_fail_rate=1.0)
        self.assertEqual(dist[0]["n"], 1)

    def test_stable_pass_detected(self):
        cells = [cell("t", "none", f"rep{i}", reward=1) for i in range(4)]
        dist = sc.reward_distribution(cells, "none", min_n=4, min_fail_rate=1.0)
        self.assertEqual(dist[0]["grade"], "stable-pass")


class BudgetEstimateTest(unittest.TestCase):
    def test_upper_bound_conservative_order(self):
        cells = [cell("t", "none", f"rep{i}", cost=0.1) for i in range(3)]
        cells.append(cell("t", "none", "rep9", cost=1.0))
        budget = sc.budget_estimate(cells, pairs=7, tasks=2)
        self.assertEqual(budget["cells"], 28)
        mean = budget["cost_usd"]["mean"]
        p95 = budget["cost_usd"]["p95"]
        upper = budget["cost_usd"]["observed_max"]
        self.assertLessEqual(mean, p95)
        self.assertLessEqual(p95, upper)
        # 上界 = 历史最大单 cell × cell 数
        self.assertAlmostEqual(upper, 1.0 * 28, places=4)

    def test_no_samples_yields_none_not_zero(self):
        budget = sc.budget_estimate([cell("t", "none", "rep0", cost=None, wall=None)], pairs=1, tasks=1)
        # 没有样本时必须给 None（未知），而不是 0（看起来免费的假账）
        self.assertIsNone(budget["cost_usd"]["mean"])
        self.assertIsNone(budget["wall_s"]["mean"])


class CollectCellsTest(unittest.TestCase):
    def test_reads_result_json_and_skips_verify_out(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = os.path.join(tmp, "run-1", "none", "task-a", "rep0")
            os.makedirs(base)
            with open(os.path.join(base, "result.json"), "w", encoding="utf-8") as fh:
                json.dump({"reward_binary": 1, "combined_cost_usd": 0.2, "agent_wall_s": 10}, fh)
            mirror = os.path.join(base, "verify-out", "none", "task-a", "rep0")
            os.makedirs(mirror)
            with open(os.path.join(mirror, "result.json"), "w", encoding="utf-8") as fh:
                json.dump({"reward_binary": 0}, fh)

            cells = sc.collect_cells(os.path.join(tmp, "run-*", "*", "*", "rep*", "result.json"))
            self.assertEqual(len(cells), 1)
            self.assertEqual(cells[0]["task"], "task-a")
            self.assertEqual(cells[0]["arm"], "none")
            self.assertEqual(cells[0]["reward"], 1)

    def test_broken_json_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = os.path.join(tmp, "run-1", "none", "task-a", "rep0")
            os.makedirs(base)
            with open(os.path.join(base, "result.json"), "w", encoding="utf-8") as fh:
                fh.write("{not json")
            self.assertEqual(sc.collect_cells(os.path.join(tmp, "run-*", "*", "*", "rep*", "result.json")), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
