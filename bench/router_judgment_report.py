"""Summarize matched paid cells. Mock and incomplete groups aren't effect evidence."""
import argparse
import json
import sqlite3
from collections import Counter
from pathlib import Path

from router_judgment_budget import ARMS, STAGES, BudgetDenied, JudgmentBudget
from router_judgment_manifest import MANIFEST, load_manifest


def bill(cells, stages=STAGES):
    if not cells:
        return None
    amounts = []
    for row in cells:
        charges = row.get("chargesMicroUsd")
        if not isinstance(charges, dict):
            return None
        amounts.extend(charges.get(stage) for stage in stages)
    return sum(amounts) if all(type(n) is int and n >= 0 for n in amounts) else None


def label(row, key):
    value = row.get(key)
    return value if isinstance(value, str) and value else None


def routing_summary(cells):
    elapsed = {stage: [] for stage in STAGES}
    for row in cells:
        times = row.get("stageElapsedMs")
        if not isinstance(times, dict):
            continue
        for stage in STAGES:
            value = times.get(stage)
            if type(value) is int and value >= 0:
                elapsed[stage].append(value)
    return {
        "selectedTiers": dict(Counter(label(row, "selectedTier") or "unknown" for row in cells)),
        "poolOutcomes": dict(Counter(label(row, "poolOutcome") or "unknown" for row in cells if row["arm"] != "control")),
        "stageElapsedSamples": {stage: len(values) for stage, values in elapsed.items()},
        "meanStageElapsedMs": {stage: sum(values) / len(values) if values else None for stage, values in elapsed.items()},
    }


def compare(pairs, before, after):
    first = [pair[before] for pair in pairs]
    second = [pair[after] for pair in pairs]
    wins = sum(pair[after]["reward_binary"] > pair[before]["reward_binary"] for pair in pairs)
    losses = sum(pair[after]["reward_binary"] < pair[before]["reward_binary"] for pair in pairs)
    changes = sum(pair[after]["model"] != pair[before]["model"] for pair in pairs)
    tier_evidence = {"changed": 0, "same": 0, "unknown": 0}
    same_tier_model_changes = 0
    for pair in pairs:
        left, right = pair[before], pair[after]
        first_tier, second_tier = label(left, "selectedTier"), label(right, "selectedTier")
        if first_tier is None or second_tier is None:
            tier_evidence["unknown"] += 1
        elif first_tier == second_tier:
            tier_evidence["same"] += 1
            same_tier_model_changes += left["model"] != right["model"]
        else:
            tier_evidence["changed"] += 1
    return {
        "before": before, "after": after, "pairs": len(pairs),
        "tierEvidence": tier_evidence, "sameTierModelChanges": same_tier_model_changes,
        "routing": {"before": routing_summary(first), "after": routing_summary(second)},
        "passRates": {"before": sum(r["reward_binary"] for r in first) / len(pairs) if pairs else None,
                      "after": sum(r["reward_binary"] for r in second) / len(pairs) if pairs else None},
        "wins": wins, "losses": losses, "netPasses": wins - losses,
        "modelChanges": changes,
        "dispatchEvidence": "observed-change" if changes else "no-observed-change" if pairs else "no-paid-pairs",
        "chargesMicroUsd": {"before": bill(first), "after": bill(second)},
        "chargesByStageMicroUsd": {stage: {"before": bill(first, (stage,)), "after": bill(second, (stage,))}
                                    for stage in STAGES},
        "meanElapsedMs": {"before": sum(r["elapsedMs"] for r in first) / len(pairs) if pairs else None,
                          "after": sum(r["elapsedMs"] for r in second) / len(pairs) if pairs else None},
    }


def validate_provenance(row, frozen_tasks):
    task = frozen_tasks.get(row["task"])
    if task is None or row.get("base") != task["base"] or row.get("taskFiles") != task["files"]:
        raise ValueError(f"paid cell does not match frozen task: {row['task']}")
    experiment = row.get("experimentId")
    if not isinstance(experiment, str) or not experiment.strip():
        raise ValueError("missing experiment identity")
    return experiment


def summarize(rows, *, pilot_task="repo-extension-resolver", frozen_tasks=None):
    groups = {}
    mock_count = 0
    pilot_count = 0
    experiment = None
    for row in rows:
        if row.get("mode") == "mock":
            mock_count += 1
            continue
        arm = row.get("arm")
        task, rep = row.get("task"), row.get("rep")
        if row.get("mode") != "paid" or arm not in ARMS or not isinstance(task, str) or not task or type(rep) is not int or rep < 0:
            raise ValueError("unrecognized paid cell identity")
        if task == pilot_task:
            pilot_count += 1
            continue
        if frozen_tasks is not None:
            identity = validate_provenance(row, frozen_tasks)
            if experiment is not None and identity != experiment:
                raise ValueError("cannot combine different experiments")
            experiment = identity
        group = groups.setdefault((task, rep), {})
        if arm in group:
            raise ValueError(f"duplicate cell: {task}/{rep}/{arm}")
        if (type(row.get("reward_binary")) is not int or row["reward_binary"] not in (0, 1)
                or not isinstance(row.get("model"), str) or not row["model"]
                or type(row.get("elapsedMs")) is not int or row["elapsedMs"] < 0):
            raise ValueError(f"missing paid outcome: {task}/{rep}/{arm}")
        group[arm] = row
    pairs = [group for group in groups.values() if set(group) == set(ARMS)]
    return {
        "pairedGroups": len(pairs), "incompleteGroups": len(groups) - len(pairs), "mockCellsExcluded": mock_count,
        "paidPilotCellsExcluded": pilot_count,
        "pairsByTask": dict(Counter(pair["control"]["task"] for pair in pairs)),
        "comparisons": [compare(pairs, before, after) for before, after in (("control", "v1"), ("v1", "v2"), ("v2", "v3"))],
    }


def check_settlements(rows, path, pilot_task):
    """Cross-check formal cells; the ledger is not itself a provider receipt."""
    statements = {}
    for row in rows:
        if row["mode"] != "paid" or row["task"] == pilot_task:
            continue
        if path is None:
            raise ValueError("formal paid results require a budget ledger")
        pair = json.dumps([row["experimentId"], row["task"], row["rep"]], separators=(",", ":"))
        if pair not in statements:
            try:
                statements[pair] = JudgmentBudget(path, read_only=True).statement(pair)
            except (sqlite3.Error, BudgetDenied) as error:
                raise ValueError(f"cannot reconcile {pair} with budget ledger: {error}") from error
        settled = {stage: detail["charge"] for stage, detail in statements[pair][row["arm"]].items()}
        if set(settled) != set(STAGES) or None in settled.values():
            raise ValueError(f"{pair}/{row['arm']}: unsettled ledger charges")
        if bill([row]) is None or settled != row.get("chargesMicroUsd"):
            raise ValueError(f"{pair}/{row['arm']}: bill does not match ledger settlement")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cells", nargs="+", type=Path, help="One result.json per cell")
    parser.add_argument("--ledger", type=Path, help="Existing experiment budget.sqlite3 (required for formal paid cells)")
    args = parser.parse_args()
    try:
        rows = [json.loads(path.read_text()) for path in args.cells]
        manifest = load_manifest(MANIFEST)
        report = summarize(rows, pilot_task=manifest["pilot"],
                           frozen_tasks={task["slug"]: task for task in manifest["tasks"]})
        check_settlements(rows, args.ledger, manifest["pilot"])
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
