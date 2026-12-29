import json
import tempfile
import unittest
from pathlib import Path

from router_judgment_pilot import resolve_charges, sum_stage_costs, usage_from_sessions


class PilotAccountingTest(unittest.TestCase):
    def test_session_usage_must_cover_every_authorized_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "main.jsonl"
            entry = {"type": "message", "message": {"role": "assistant", "usage": {
                "cost": {"total": 0.0123}}}}
            session.write_text(json.dumps(entry) + "\n")
            self.assertEqual(usage_from_sessions(root), [0.0123])
            statement = {"arm": "control", "tier": {"sendCount": 0}, "pool": {"sendCount": 0},
                         "execution": {"sendCount": 2}}
            charges = resolve_charges(statement, [], root)
            self.assertIsNone(charges["execution"])
            self.assertEqual(charges["tier"], 0)
            self.assertEqual(charges["pool"], 0)
            statement["execution"]["sendCount"] = 1
            self.assertEqual(resolve_charges(statement, [], root)["execution"], 12_300)

    def test_classifier_stage_costs_and_missing_usage_are_not_zero(self):
        records = [
            {"kind": "tier-judgment", "classifierCostUsd": 0.001},
            {"kind": "pool-judgment", "classifierCostUsd": None},
        ]
        self.assertEqual(sum_stage_costs(records, "v1"), {"tier": 0.001, "pool": None})
        statement = {"arm": "v1", "tier": {"sendCount": 1}, "pool": {"sendCount": 1},
                     "execution": {"sendCount": 0}}
        with tempfile.TemporaryDirectory() as tmp:
            charges = resolve_charges(statement, records, Path(tmp))
        self.assertEqual(charges, {"tier": 1000, "pool": None, "execution": 0})

    def test_control_dispatch_cost_is_used_once_and_never_mixed_with_experimental_record(self):
        records = [{"kind": "dispatch", "classifierCostUsd": 0.002},
                   {"kind": "tier-judgment", "classifierCostUsd": 0.001}]
        self.assertEqual(sum_stage_costs(records, "control"), {"tier": 0.002, "pool": 0})
        self.assertEqual(sum_stage_costs(records, "v1"), {"tier": 0.001, "pool": 0})


if __name__ == "__main__":
    unittest.main()
