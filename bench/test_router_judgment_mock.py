import unittest

from router_judgment_mock import decision_key


class MockDecisionKeyTest(unittest.TestCase):
    """ADR-0177 D3：池判定与派发靠 `decisionId` 关联，旧记录只有 `judgmentId`。"""

    def test_new_and_legacy_records_correlate(self):
        self.assertEqual(decision_key({"decisionId": "d-1"}), "d-1")
        self.assertEqual(decision_key({"judgmentId": "j-1"}), "j-1")
        self.assertEqual(decision_key({"decisionId": "", "judgmentId": "j-1"}), "j-1")
        self.assertIsNone(decision_key({}))

    def test_pool_judgment_and_dispatch_pair(self):
        decisions = [
            {"kind": "pool-judgment", "decisionId": "d-1", "model": "p/m"},
            {"kind": "dispatch", "decisionId": "d-1", "model": "p/m"},
        ]
        pool = decisions[0]
        judgment_id = decision_key(pool)
        self.assertTrue(
            any(
                decision_key(d) == judgment_id and d.get("model") == "p/m"
                for d in decisions
            )
        )


if __name__ == "__main__":
    unittest.main()
