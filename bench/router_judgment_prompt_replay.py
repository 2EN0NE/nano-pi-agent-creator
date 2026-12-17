#!/usr/bin/env python3
"""Replay pool-judgment prompts against the real classifier only; never launch an execution model."""
import argparse
import json
import math
import os
import re
import subprocess
import time
from pathlib import Path

from router_judgment_budget import ARMS, BudgetDenied, JudgmentBudget
from router_judgment_pilot import PI, load_frozen, prepare_agent_dir, remove_directory

ROOT = Path(__file__).resolve().parent.parent
BENCH = ROOT / "bench"
CASES = BENCH / "router-judgment-cases.json"
VERSIONS = ("v1", "v2", "v3")
EXPERIMENT_ID = "router-prompt-replay"
MAX_OUTPUT_TOKENS = 8192
RESERVED_OUTPUT_TOKENS = 1024
POOL_CEILING_MICRO_USD = 100_000
POOL_TIMEOUT_MS = 5000


def decode(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError) as error:
        raise RuntimeError(f"cannot read JSON artifact: {error}") from error


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def safe_relative(path):
    candidate = Path(path)
    return isinstance(path, str) and bool(path) and not candidate.is_absolute() and ".." not in candidate.parts


def load_cases(path=CASES):
    data = decode(path)
    require(data.get("version") == 1, "cases: expected version 1")
    cases = data.get("cases")
    require(isinstance(cases, list) and cases, "cases: expected a non-empty list")
    seen = set()
    result = []
    for case in cases:
        require(isinstance(case, dict), "cases: entry must be an object")
        case_id = case.get("id")
        require(isinstance(case_id, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]*", case_id),
                "cases: invalid id")
        require(case_id not in seen, f"cases: duplicate id {case_id}")
        seen.add(case_id)
        require(isinstance(case.get("prompt"), str) and case["prompt"].strip(), f"{case_id}: missing prompt")
        require(isinstance(case.get("tier"), str) and case["tier"].strip(), f"{case_id}: missing tier")
        fixture = case.get("fixture")
        require(isinstance(fixture, dict) and fixture, f"{case_id}: missing fixture files")
        for name, content in fixture.items():
            require(safe_relative(name), f"{case_id}: unsafe fixture path")
            require(isinstance(content, str), f"{case_id}: fixture content must be text")
        result.append(case)
    return result


def materialize_fixture(case, destination):
    destination.mkdir(parents=True, exist_ok=False)
    for name, content in case["fixture"].items():
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
    env = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="router-replay",
               GIT_AUTHOR_EMAIL="router-replay@local", GIT_COMMITTER_NAME="router-replay",
               GIT_COMMITTER_EMAIL="router-replay@local")
    for args in (["git", "init", "-q"], ["git", "add", "."],
                 ["git", "commit", "-qm", "fixture", "--no-gpg-sign"]):
        subprocess.run(args, cwd=destination, env=env, check=True, capture_output=True, text=True, timeout=15)
    return destination


def replay_pair(case, experiment_id=EXPERIMENT_ID, rep=0):
    return json.dumps([experiment_id, case["id"], rep], separators=(",", ":"))


def reserve_case(ledger, case, experiment_id=EXPERIMENT_ID):
    pair = json.dumps([experiment_id, case["id"], 0], separators=(",", ":"))
    plan = {arm: {"tier": 0, "pool": 0 if arm == "control" else POOL_CEILING_MICRO_USD, "execution": 0}
            for arm in ARMS}
    ledger.reserve(pair, plan)
    return pair


def run_version(output, ledger, frozen, case, version, fixture_repo, experiment_id, timeout=30):
    configs, profiles, _ = frozen
    config = configs["v1"]
    judge_model = config["classifier"]["piNative"]["model"]
    tier = case["tier"]
    require(tier in config["models"], f"{case['id']}: tier {tier} missing from frozen config")
    candidate_keys = config["models"][tier]
    cell = output / "cells" / case["id"] / version
    cell.mkdir(parents=True, exist_ok=False)
    agent = prepare_agent_dir(cell, config, profiles)
    (cell / "home").mkdir()
    pair = replay_pair(case, experiment_id=experiment_id)
    job_path = cell / "job.json"
    result_path = cell / "result.json"
    job_path.write_text(json.dumps({
        "caseId": case["id"], "version": version, "judgeModel": judge_model,
        "prompt": case["prompt"], "tier": tier, "candidateKeys": candidate_keys,
        "profiles": profiles, "timeoutMs": POOL_TIMEOUT_MS,
    }, ensure_ascii=False, indent=2) + "\n")
    env = {
        "HOME": str(cell / "home"), "PI_CODING_AGENT_DIR": str(agent),
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "en_US.UTF-8", "PI_PRESET_CHAIN": "off",
        "ROUTER_BENCH_LEDGER": str(Path(ledger.path).resolve()),
        "ROUTER_BENCH_PAIR": pair, "ROUTER_BENCH_ARM": version,
        "ROUTER_BENCH_GATE_SCRIPT": str(BENCH / "router_judgment_gate.py"),
        "ROUTER_BENCH_PYTHON": "/usr/bin/python3",
        "ROUTER_BENCH_MAX_OUTPUT_TOKENS": str(MAX_OUTPUT_TOKENS),
        "BENCH_PROMPT_JOB": str(job_path), "BENCH_PROMPT_OUT": str(result_path),
    }
    if os.environ.get("LEIHUO_API_KEY"):
        env["LEIHUO_API_KEY"] = os.environ["LEIHUO_API_KEY"]
    started = time.monotonic_ns()
    args = [PI, "--print", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
            "--no-context-files", "--no-themes", "--thinking", "off",
            "--model", config["models"][config["default"]][0],
            "-e", str(BENCH / "router-judgment-budget-gate.ts"),
            "-e", str(BENCH / "router-judgment-prompt-probe.ts"), "router prompt replay"]
    failure = None
    try:
        with (cell / "pi.log").open("w") as log:
            completed = subprocess.run(args, cwd=fixture_repo, env=env, stdout=log, stderr=subprocess.STDOUT,
                                       timeout=timeout, check=False)
        exit_code = completed.returncode
    except subprocess.TimeoutExpired:
        exit_code = "timeout"
    elapsed_ms = (time.monotonic_ns() - started) // 1_000_000
    result = decode(result_path) if result_path.exists() else None
    if exit_code == "timeout":
        failure = "timeout"
    elif exit_code != 0:
        failure = f"Pi exited with code {exit_code}"
    if result is None:
        failure = failure or "missing replay result"
    elif result.get("error"):
        failure = failure or str(result["error"])
    statement = ledger.statement(pair)[version]
    if statement["tier"]["sendCount"] != 0 or statement["execution"]["sendCount"] != 0:
        failure = failure or "unexpected non-pool model traffic"
    if statement["pool"]["sendCount"] > 1:
        failure = failure or "unexpected multiple pool sends"
    cost = result.get("costUsd") if isinstance(result, dict) else None
    charges = {"tier": 0, "pool": 0, "execution": 0}
    if statement["pool"]["sendCount"] == 0:
        pass
    elif isinstance(cost, (int, float)) and math.isfinite(cost) and cost >= 0 and result is not None:
        try:
            charges["pool"] = math.ceil(float(cost) * 1_000_000)
        except (TypeError, ValueError):
            failure = failure or "invalid classifier cost; reservation retained"
    else:
        failure = failure or "unknown classifier cost; reservation retained"
    if statement["pool"]["sendCount"] == 0 or result is not None and cost is not None:
        try:
            ledger.settle(pair, version, charges)
        except BudgetDenied as error:
            failure = failure or f"settlement failed: {error}"
    record = {
        "caseId": case["id"], "version": version, "exitCode": exit_code,
        "elapsedMs": elapsed_ms, "poolStatement": statement,
        "result": result, "failure": failure,
    }
    (cell / "record.json").write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n")
    remove_directory(agent)
    remove_directory(cell / "home")
    return record, failure


def summarize_versions(cases_results):
    versions = {}
    for version in VERSIONS:
        rows = []
        for case in cases_results:
            record = case["versions"].get(version)
            rows.append(None if record is None else {**(record.get("result") or {}), "failure": record.get("failure")})
        valid = [row for row in rows if row and not row.get("failure")]
        changed = [case["id"] for case in cases_results
                   if case["versions"].get(version)
                   and case["versions"][version].get("result")
                   and not case["versions"][version].get("failure")
                   and case["versions"][version]["result"].get("finalDispatch") != case["weighted"]["model"]]
        reasons = {}
        for row in valid:
            reason = row.get("reason") or "accepted"
            reasons[reason] = reasons.get(reason, 0) + 1
        versions[version] = {
            "cases": len(rows), "completed": len(valid), "accepted": sum(r.get("accepted", False) for r in valid),
            "fallbackReasons": reasons, "finalDispatchChangesFromWeighted": changed,
            "costMicroUsd": sum(math.ceil((r.get("costUsd") or 0) * 1_000_000) for r in valid if isinstance(r.get("costUsd"), (int, float))),
            "meanLatencyMs": round(sum(r.get("latencyMs", 0) for r in valid) / len(valid)) if valid else None,
        }
    return versions


def pairwise(cases_results, before, after):
    changed = []
    different_recommendations = []
    for case in cases_results:
        left = case["weighted"] if before == "weighted" else case["versions"].get(before, {}).get("result")
        right = case["weighted"] if after == "weighted" else case["versions"].get(after, {}).get("result")
        left_model = left.get("model") if before == "weighted" else left.get("finalDispatch")
        right_model = right.get("model") if after == "weighted" else right.get("finalDispatch")
        if left_model != right_model:
            changed.append(case["id"])
        if before != "weighted" and after != "weighted":
            left_rec = left.get("recommended") if left else None
            right_rec = right.get("recommended") if right else None
            if left_rec != right_rec:
                different_recommendations.append(case["id"])
    return {"before": before, "after": after, "finalDispatchChanges": changed,
            "recommendationChanges": different_recommendations}


def build_report(cases_results, ledger_statements):
    comparisons = [pairwise(cases_results, "weighted", version) for version in VERSIONS]
    comparisons += [pairwise(cases_results, "v1", "v2"), pairwise(cases_results, "v2", "v3"),
                    pairwise(cases_results, "v1", "v3")]
    return {
        "version": 1, "experimentId": EXPERIMENT_ID,
        "method": "real Jev pool judgment only; no execution model was launched",
        "versions": summarize_versions(cases_results),
        "comparisons": comparisons,
        "cases": cases_results,
        "ledger": ledger_statements,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="New directory for replay artifacts")
    parser.add_argument("--cases", type=Path, default=CASES)
    parser.add_argument("--frozen-inputs", type=Path, required=True)
    parser.add_argument("--experiment-id", default=EXPERIMENT_ID)
    parser.add_argument("--versions", default=",".join(VERSIONS))
    args = parser.parse_args()
    output = args.out.resolve()
    if PI is None:
        parser.error("pi binary not found")
    versions = [item.strip() for item in args.versions.split(",") if item.strip()]
    if sorted(versions) != sorted(VERSIONS):
        parser.error("versions must be exactly v1,v2,v3")
    frozen = load_frozen(args.frozen_inputs)
    cases = load_cases(args.cases)
    output.mkdir(parents=True, exist_ok=False)
    ledger = JudgmentBudget(output / "signal-budget.sqlite3")
    results = []
    failures = {}
    for case in cases:
        pair = json.dumps([args.experiment_id, case["id"], 0], separators=(",", ":"))
        reserve_case(ledger, case, args.experiment_id)
        try:
            ledger.settle(pair, "control", {"tier": 0, "pool": 0, "execution": 0})
        except BudgetDenied as error:
            failures[f"{case['id']}.control"] = str(error)
            break
        fixture_repo = output / "fixtures" / case["id"]
        materialize_fixture(case, fixture_repo)
        case_record = {"id": case["id"], "prompt": case["prompt"], "tier": case["tier"],
                       "weighted": None, "versions": {}}
        try:
            for version in versions:
                record, failure = run_version(output, ledger, frozen, case, version, fixture_repo,
                                              args.experiment_id)
                if failure:
                    failures[f"{case['id']}.{version}"] = failure
                    case_record["versions"][version] = record
                    break
                case_record["versions"][version] = record
                if case_record["weighted"] is None:
                    case_record["weighted"] = record["result"]["weighted"]
                    case_record["repositorySummary"] = record["result"].get("repositorySummary")
            if case_record["versions"]:
                first = next(iter(case_record["versions"].values()))
                if first.get("result") and case_record["weighted"] is None:
                    case_record["weighted"] = first["result"]["weighted"]
                    case_record["repositorySummary"] = first["result"].get("repositorySummary")
        finally:
            remove_directory(fixture_repo)
        results.append(case_record)
        if failures:
            break
    statements = {}
    for case in cases:
        pair = json.dumps([args.experiment_id, case["id"], 0], separators=(",", ":"))
        try:
            statements[case["id"]] = ledger.statement(pair)
        except (BudgetDenied, OSError):
            statements[case["id"]] = None
    snapshot = ledger.snapshot()
    report = build_report(results, {"snapshotMicroUsd": snapshot, "pairs": statements})
    report["failures"] = failures
    (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({
        "report": str(output / "report.json"),
        "versions": report["versions"], "comparisons": report["comparisons"],
        "failures": failures, "ledger": snapshot,
    }, ensure_ascii=False, indent=2))
    if failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
