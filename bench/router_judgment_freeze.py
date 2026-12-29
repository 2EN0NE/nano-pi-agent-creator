"""Materialize an offline four-arm configuration from the current production baseline."""
import argparse
import hashlib
import json
from pathlib import Path

from router_judgment_budget import ARMS

CONFIG_KEYS = {"default", "strategy", "categoryStrategies", "classifier", "models"}
DIMENSIONS = ("reasoning", "coding", "longContext", "contextWindow", "toolUse", "cost", "speed")
BASELINE_WEIGHTS = {"general": dict.fromkeys(DIMENSIONS, 3), "frontier": {
    "reasoning": 5, "coding": 5, "longContext": 4, "contextWindow": 4, "toolUse": 4, "cost": 1, "speed": 2,
}}


def dimensions(values, minimum):
    if not isinstance(values, dict) or set(values) != set(DIMENSIONS) or any(
        type(value) is not int or not minimum <= value <= 5 for value in values.values()
    ):
        raise ValueError("invalid capability dimensions")
    return values


def freeze(config, profiles):
    # Refuse a baseline we don't know how to copy without changing routing policy.
    if set(config) != CONFIG_KEYS or config["strategy"] != "weighted":
        raise ValueError("unsupported production routing configuration")
    classifier = config["classifier"]
    if set(classifier) != {"enabled", "criteria", "piNative"} or classifier["enabled"] is not True:
        raise ValueError("expected the production Pi-native classifier configuration")
    if classifier["piNative"] != {"model": "typesafe/jev-latest"}:
        raise ValueError("expected the production Jev classifier")
    pools = config["models"]
    if (set(pools) != set(BASELINE_WEIGHTS) or config["default"] not in pools
            or set(classifier["criteria"]) != set(pools)
            or config["categoryStrategies"] != dict.fromkeys(pools, "weighted")):
        raise ValueError("expected matching weighted pools and classifier criteria")
    model_ids = {model for pool in pools.values() for model in pool}
    missing = model_ids - profiles["models"].keys()
    if missing:
        raise ValueError("missing capability scores for: " + ", ".join(sorted(missing)))
    frozen_profiles = {
        "version": 1, "dimensions": list(DIMENSIONS),
        "models": {model: {"scores": dimensions(profiles["models"][model]["scores"], 1), "updatedAt": "1970-01-01T00:00:00Z"}
                   for model in sorted(model_ids)},
        "tiers": {tier: {"weights": dimensions(profiles["tiers"].get(tier, {"weights": BASELINE_WEIGHTS[tier]})["weights"], 0)}
                  for tier in pools},
        "promptSignals": [{key: entry[key] for key in ("id", "enabled", "match")} |
                          {"label": entry["id"], "boost": dimensions(entry["boost"], 0)}
                          for entry in profiles["promptSignals"]],
    }
    baseline = {**config, "cache": {"enabled": False},
                "classifier": {**classifier, "backend": "pi-native", "totalTimeoutMs": 6000, "minConfidence": 0.8,
                               "piNative": {**classifier["piNative"], "timeoutMs": 3000, "maxAttempts": 2}}}
    return {arm: {**baseline, "poolSelection": {"enabled": arm != "control", "model": "typesafe/jev-latest",
                                              "version": arm if arm != "control" else "v1"}}
            for arm in ARMS}, frozen_profiles


def encoded(value):
    # Preserve the production tier and model pool iteration order.
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="Router data directory containing config.json and model-profiles.json")
    parser.add_argument("--out", type=Path, required=True, help="New directory for the frozen inputs")
    args = parser.parse_args()
    try:
        config = json.loads((args.source / "config.json").read_text())
        profiles = json.loads((args.source / "model-profiles.json").read_text())
        arms, frozen_profiles = freeze(config, profiles)
        files = {f"{arm}.json": encoded(value) for arm, value in arms.items()}
        files["model-profiles.json"] = encoded(frozen_profiles)
        args.out.mkdir(parents=True, exist_ok=False, mode=0o700)
        for name, data in files.items():
            (args.out / name).write_bytes(data)
        manifest = {"sha256": {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}, "providerRequests": 0}
        (args.out / "manifest.json").write_bytes(encoded(manifest))
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        parser.error(str(error))
    print(args.out / "manifest.json")


if __name__ == "__main__":
    main()
