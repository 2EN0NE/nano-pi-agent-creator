import unittest

from router_judgment_freeze import DIMENSIONS, freeze


class FreezeTest(unittest.TestCase):
    def setUp(self):
        self.config = {
            "default": "general", "strategy": "weighted",
            "categoryStrategies": {"general": "weighted", "frontier": "weighted"},
            "classifier": {"enabled": True, "criteria": {"general": "exact wording", "frontier": "other wording"},
                           "piNative": {"model": "typesafe/jev-latest"}},
            "models": {"general": ["test/b", "test/a"], "frontier": ["test/a"]},
        }
        self.profiles = {"models": {key: {"scores": dict.fromkeys(DIMENSIONS, 4), "note": "private"}
                                    for key in ("test/a", "test/b", "test/unused")},
                         "tiers": {}, "promptSignals": []}

    def test_arms_preserve_order_and_routing_inputs_except_pool_selection(self):
        arms, profiles = freeze(self.config, self.profiles)
        self.assertEqual(list(arms), ["control", "v1", "v2", "v3"])
        common = {k: v for k, v in arms["control"].items() if k != "poolSelection"}
        self.assertEqual(common["models"]["general"], ["test/b", "test/a"])
        self.assertEqual(common["classifier"]["criteria"], self.config["classifier"]["criteria"])
        self.assertFalse(common["cache"]["enabled"])
        for arm, cfg in arms.items():
            self.assertEqual({k: v for k, v in cfg.items() if k != "poolSelection"}, common)
            self.assertEqual(cfg["poolSelection"]["enabled"], arm != "control")
            self.assertEqual(cfg["poolSelection"]["version"], arm if arm != "control" else "v1")
        self.assertEqual(set(profiles["models"]), {"test/a", "test/b"})
        self.assertNotIn("note", profiles["models"]["test/a"])
        self.assertEqual(profiles["tiers"]["frontier"]["weights"]["reasoning"], 5)

    def test_missing_scores_and_unsupported_policy_fail_closed(self):
        del self.profiles["models"]["test/a"]
        with self.assertRaisesRegex(ValueError, "missing capability scores"):
            freeze(self.config, self.profiles)
        self.config["tierPolicies"] = {"general": {"fallbackTiers": ["frontier"]}}
        with self.assertRaisesRegex(ValueError, "unsupported production"):
            freeze(self.config, self.profiles)
