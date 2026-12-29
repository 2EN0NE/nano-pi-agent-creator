#!/usr/bin/env python3
"""Run one real four-arm experiment group through Pi with send-time local budget authorization."""
import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

from router_judgment_budget import ARM_CAP, ARMS, STAGES, TOTAL_CAP, BudgetDenied, JudgmentBudget

ROOT = Path(__file__).resolve().parent.parent
BENCH = ROOT / "bench"
MAX_OUTPUT_TOKENS = 8192
RESERVED_OUTPUT_TOKENS = 1024
PI = shutil.which("pi")
TASK_FILES = ("task.json", "prompt.txt", "verify.sh")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def decode(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError) as error:
        raise RuntimeError(f"cannot read JSON artifact: {error}") from error


def digest(data):
    return hashlib.sha256(data).hexdigest()


def load_frozen(directory):
    manifest = decode(directory / "manifest.json")
    names = [*(f"{arm}.json" for arm in ARMS), "model-profiles.json"]
    files = {}
    for name in names:
        raw = (directory / name).read_bytes()
        require(manifest["sha256"].get(name) == digest(raw), f"{name}: frozen digest mismatch")
        try:
            files[name] = json.loads(raw)
        except ValueError as error:
            raise RuntimeError(f"{name}: invalid frozen JSON") from error
    configs = {arm: files[f"{arm}.json"] for arm in ARMS}
    common = [{k: v for k, v in c.items() if k != "poolSelection"} for c in configs.values()]
    require(all(c == common[0] for c in common), "frozen arms differ beyond pool selection")
    return configs, files["model-profiles.json"], manifest["sha256"]


def remove_directory(path):
    try:
        shutil.rmtree(path)
    except OSError:
        return


def task_files_digest(task_dir):
    return {name: digest((task_dir / name).read_bytes()) for name in TASK_FILES}


def resolve_task(task_slug, task_dir):
    task = decode(task_dir / "task.json")
    ref = task.get("base_ref", "")
    require(isinstance(ref, str) and re.fullmatch(r"[a-f0-9]{7,40}", ref), "task base must be a literal Git SHA")
    repo = task.get("repo")
    source = ROOT if repo == "self" else BENCH / ".cache" / Path(str(repo)).stem
    require((source / ".git").is_dir() or (source / ".git").is_file(), f"missing repository cache for {task_slug}")
    resolved = subprocess.run(["git", "-C", str(source), "rev-parse", "--verify", f"{ref}^{{commit}}"],
                              capture_output=True, text=True, timeout=10)
    require(resolved.returncode == 0, f"{task_slug}: unavailable base commit")
    sha = resolved.stdout.strip()
    require(re.fullmatch(r"[0-9a-f]{40}", sha), f"{task_slug}: invalid resolved commit")
    return task, source, sha


def create_checkout(source, sha, destination):
    subprocess.run(["git", "clone", "-q", "--shared", "--no-checkout", str(source), str(destination)], check=True)
    subprocess.run(["git", "-C", str(destination), "checkout", "-q", "--detach", sha], check=True)
    require(not (destination / ".pi").exists(), "unexpected project configuration in task checkout")


def prepare_agent_dir(cell, config, profiles):
    agent = cell / "agent"
    agent.mkdir(mode=0o700)
    auth_source = Path.home() / ".pi/agent"
    for name in ("models.json", "models-store.json", "auth.json"):
        source = auth_source / name
        if source.exists():
            shutil.copy2(source, agent / name)
            os.chmod(agent / name, 0o600)
    if os.environ.get("LEIHUO_API_KEY"):
        script = (
            "const j=require('jsonc-parser'),fs=require('fs');"
            "const p=j.parse(fs.readFileSync(process.argv[1],'utf8'));"
            "if(p.providers?.typesafe){p.providers.typesafe.apiKey=process.env.LEIHUO_API_KEY;"
            "fs.writeFileSync(process.argv[2],JSON.stringify(p,null,2));}"
        )
        subprocess.run(["node", "-e", script, str(auth_source / "models.json"), str(agent / "models.json")],
                       cwd=ROOT, check=True)
        os.chmod(agent / "models.json", 0o600)
    settings = {
        "defaultProvider": "cli-proxy-api", "defaultModel": "deepseek-v4.1-flash",
        "quietStartup": True, "cacheWarming": "off", "packages": [],
        "retry": {"enabled": True, "maxRetries": 2, "provider": {"maxRetries": 0, "maxRetryDelayMs": 1000}},
        "compaction": {"enabled": False},
    }
    (agent / "settings.json").write_text(json.dumps(settings) + "\n")
    data = agent / "extensions-data/pi-model-router"
    data.mkdir(parents=True)
    (data / "config.json").write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n")
    (data / "model-profiles.json").write_text(json.dumps(profiles, ensure_ascii=False, indent=2) + "\n")
    return agent


def read_records(agent):
    records = []
    for path in (agent / "extensions-data/pi-model-router/runtime/decisions").glob("*.jsonl"):
        try:
            lines = path.read_text().splitlines()
        except OSError:
            continue
        for line in lines:
            if line.strip():
                try:
                    records.append(json.loads(line))
                except ValueError:
                    continue
    return records


def usage_from_sessions(session_dir):
    """Sum assistant usage.cost.total from Pi session JSONL; missing usage means unknown."""
    costs = []
    for path in Path(session_dir).rglob("*.jsonl"):
        for line in path.read_text().splitlines():
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if entry.get("type") != "message":
                continue
            message = entry.get("message") or {}
            if message.get("role") != "assistant":
                continue
            usage = message.get("usage")
            total = usage.get("cost", {}).get("total") if isinstance(usage, dict) else None
            if isinstance(total, (int, float)) and math.isfinite(total) and total >= 0:
                costs.append(float(total))
            else:
                costs.append(None)
    return costs


def sum_stage_costs(records, arm):
    """Return (stage -> USD or None), using classifier records and session-independent evidence."""
    tier_records = [r for r in records if r.get("kind") == "tier-judgment"]
    dispatch = [r for r in records if r.get("kind") == "dispatch"]
    if arm == "control":
        tier = [r.get("classifierCostUsd") for r in dispatch] if dispatch else []
        if not tier and not tier_records:
            tier = []
        elif not tier:
            tier = [r.get("classifierCostUsd") for r in tier_records]
    else:
        tier = [r.get("classifierCostUsd") for r in tier_records]
    pools = [r.get("classifierCostUsd") for r in records if r.get("kind") == "pool-judgment"]
    def total(values):
        if any(v is None or not isinstance(v, (int, float)) or v < 0 for v in values):
            return None
        return sum(float(v) for v in values)
    return {"tier": total(tier), "pool": total(pools)}


def resolve_charges(statement, records, session_dir):
    charges = {}
    execution_costs = usage_from_sessions(session_dir)
    classifier = sum_stage_costs(records, statement["arm"])
    for stage in STAGES:
        row = statement[stage]
        if row["sendCount"] == 0:
            charges[stage] = 0
            continue
        if stage == "execution":
            if not execution_costs or len(execution_costs) < row["sendCount"] or any(v is None for v in execution_costs):
                charges[stage] = None
            else:
                charges[stage] = math.ceil(sum(execution_costs) * 1_000_000)
        else:
            value = classifier[stage]
            charges[stage] = None if value is None else math.ceil(value * 1_000_000)
    return charges


def run_arm(output, task_slug, rep, arm, experiment_id, ledger, frozen, task_dir):
    cell = output / arm
    cell.mkdir()
    task, source, sha = resolve_task(task_slug, task_dir)
    configs, profiles, _ = frozen
    checkout = cell / "checkout"
    prompt = (task_dir / "prompt.txt").read_text()
    agent = prepare_agent_dir(cell, configs[arm], profiles)
    pair = json.dumps([experiment_id, task_slug, rep], separators=(",", ":"))
    initial_model = configs[arm]["models"][configs[arm]["default"]][0]
    started = time.monotonic_ns()
    gate_env = {
        "HOME": str(cell / "home"),
        "PI_CODING_AGENT_DIR": str(agent),
        "ROUTER_BENCH_LEDGER": str(Path(ledger.path).resolve()),
        "ROUTER_BENCH_PAIR": pair,
        "ROUTER_BENCH_ARM": arm,
        "ROUTER_BENCH_GATE_SCRIPT": str(BENCH / "router_judgment_gate.py"),
        "ROUTER_BENCH_PYTHON": "/usr/bin/python3",
        "ROUTER_BENCH_MAX_OUTPUT_TOKENS": str(MAX_OUTPUT_TOKENS),
        "PI_PRESET_CHAIN": "off",
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "LANG": "en_US.UTF-8",
    }
    (cell / "home").mkdir()
    create_checkout(source, sha, checkout)
    args = [PI, "--print", "--approve", "--thinking", "off", "--model", initial_model,
            "--session-dir", str(cell / "session-store"), "--name", f"router-pilot-{arm}",
            "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes",
            "-e", str(BENCH / "router-judgment-budget-gate.ts"),
            "-e", str(ROOT / "extensions/auto/pi-model-router/index.ts"), prompt]
    result_path = cell / "result.json"
    result = {"arm": arm, "mode": "paid", "task": task_slug, "rep": rep, "base": sha,
              "taskFiles": task_files_digest(task_dir), "experimentId": experiment_id}
    result_path.write_text(json.dumps(result, indent=2) + "\n")
    timeout = int(task.get("agent_timeout_s", 900))
    failed = None
    try:
        with (cell / "pi.log").open("w") as log:
            completed = subprocess.run(args, cwd=checkout, env=gate_env, stdout=log, stderr=subprocess.STDOUT,
                                       timeout=timeout, check=False)
        exit_code = completed.returncode
    except subprocess.TimeoutExpired:
        exit_code = "timeout"
    elapsed_ms = (time.monotonic_ns() - started) // 1_000_000
    records = read_records(agent)
    decisions_dir = agent / "extensions-data/pi-model-router/runtime/decisions"
    if decisions_dir.exists():
        shutil.copytree(decisions_dir, cell / "decisions", dirs_exist_ok=True)

    dispatch = [r for r in records if r.get("kind") == "dispatch" and r.get("model")]
    model = dispatch[-1].get("model") if dispatch else None
    selected_tier = dispatch[-1].get("tier") if dispatch else None
    pool_record = next((r for r in records if r.get("kind") == "pool-judgment"), None)
    statement = ledger.statement(pair)[arm]
    charges = resolve_charges({**statement, "arm": arm}, records, cell / "session-store")
    if exit_code == "timeout":
        failed = "timeout"
    elif exit_code != 0:
        failed = f"Pi exited with code {exit_code}"
    if model is None:
        failed = failed or "missing dispatch evidence"
    if statement["execution"]["sendCount"] > 0:
        assistant_costs = usage_from_sessions(cell / "session-store")
        if len(assistant_costs) < statement["execution"]["sendCount"]:
            failed = failed or "missing execution usage for authorized sends"
    try:
        ledger.settle(pair, arm, charges)
    except BudgetDenied as error:
        failed = failed or f"settlement failed: {error}"
    # Always evaluate the actual checkout before removing it.
    verify = subprocess.run(["bash", str(task_dir / "verify.sh"), str(checkout), str(result_path)],
                            capture_output=True, text=True, timeout=int(task.get("verify_timeout_s", 120)))
    (cell / "verify.log").write_text(verify.stdout + verify.stderr)
    verified = decode(result_path)
    if model is not None:
        verified["model"] = model
    if selected_tier is not None:
        verified["selectedTier"] = selected_tier
    verified["poolOutcome"] = (pool_record.get("poolJudgment") or {}).get("outcome") if pool_record else None
    verified["stageElapsedMs"] = {"tier": None, "pool": None, "execution": None}
    if arm != "control":
        tier_record = next((r for r in records if r.get("kind") == "tier-judgment"), None)
        if tier_record:
            verified["stageElapsedMs"]["tier"] = (tier_record.get("tierJudgment") or {}).get("durationMs")
        if pool_record:
            verified["stageElapsedMs"]["pool"] = (pool_record.get("poolJudgment") or {}).get("durationMs")
    else:
        if dispatch:
            verified["stageElapsedMs"]["tier"] = (dispatch[-1].get("tierJudgment") or {}).get("durationMs")
    verified["chargesMicroUsd"] = charges
    verified["elapsedMs"] = elapsed_ms
    verified["maxOutputTokens"] = MAX_OUTPUT_TOKENS
    verified["reservedOutputTokens"] = RESERVED_OUTPUT_TOKENS
    verified["requestCount"] = sum(statement[s]["sendCount"] for s in STAGES)
    verified["budgetStatement"] = statement
    verified["piExitCode"] = exit_code
    if failed:
        verified["failure"] = failed
    result_path.write_text(json.dumps(verified, indent=2) + "\n")
    for directory in (checkout, agent):
        remove_directory(directory)
    return verified, failed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="New directory for this group's artifacts")
    parser.add_argument("--ledger", type=Path, required=True, help="Shared experiment budget.sqlite3")
    parser.add_argument("--task", default="repo-extension-resolver")
    parser.add_argument("--rep", type=int, default=0)
    parser.add_argument("--experiment-id", default="router-judgment")
    parser.add_argument("--frozen-inputs", type=Path, required=True)
    parser.add_argument("--arm-order", default=",".join(ARMS))
    args = parser.parse_args()
    args.ledger = args.ledger.resolve()
    if PI is None:
        parser.error("pi binary not found")
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=False)
    frozen = load_frozen(args.frozen_inputs)
    task_dir = BENCH / "tasks" / args.task
    if not task_dir.is_dir():
        parser.error("unknown task")
    if not args.ledger.exists():
        ledger = JudgmentBudget(args.ledger)
    else:
        ledger = JudgmentBudget(args.ledger)
    pair = json.dumps([args.experiment_id, args.task, args.rep], separators=(",", ":"))
    order = [arm.strip() for arm in args.arm_order.split(",") if arm.strip()]
    if sorted(order) != sorted(ARMS):
        parser.error("arm order must include every arm exactly once")
    snapshot = ledger.snapshot()
    remaining = TOTAL_CAP - sum(v["spent"] + v["reserved"] for v in snapshot.values())
    overhead = 700_000
    first = order[0]
    first_limit = 8_000_000 if first == "control" else ARM_CAP - snapshot[first]["spent"] - 200_000
    first_exec = min(8_000_000, first_limit, remaining - overhead - 3 * 100_000)
    other_exec = (remaining - overhead - first_exec) // 3
    if first_exec <= 0 or other_exec <= 0:
        parser.error("cannot afford a complete four-arm group within the remaining caps")
    plan = {}
    for arm in ARMS:
        execution = first_exec if arm == first else other_exec
        if arm != "control":
            execution = min(execution, ARM_CAP - snapshot[arm]["spent"] - 200_000)
        if execution <= 0:
            parser.error("cannot afford the experimental arm cap remainder")
        plan[arm] = {"tier": 100_000, "pool": 0 if arm == "control" else 100_000,
                     "execution": execution}
    ledger.reserve(pair, plan)
    results = {}
    failures = {}
    for arm in order:
        try:
            snap = ledger.snapshot()
            free = TOTAL_CAP - sum(v["spent"] + v["reserved"] for v in snap.values())
            current = ledger.statement(pair)[arm]["execution"]["ceiling"]
            arm_limit = 10_000_000 if arm == "control" else ARM_CAP - snap[arm]["spent"] - 200_000
            target = min(8_000_000, arm_limit, current + max(0, free))
            if target > current:
                ledger.increase_ceiling(pair, arm, "execution", target)
            result, failure = run_arm(output, args.task, args.rep, arm, args.experiment_id,
                                      ledger, frozen, task_dir)
            results[arm] = result
            if failure:
                failures[arm] = failure
                break
        except Exception as error:  # preserve partial evidence and never continue after an uncertain send
            failures[arm] = str(error)
            break
    summary = {"task": args.task, "rep": args.rep, "experimentId": args.experiment_id,
               "pair": pair, "armOrder": order, "budgetMicroUsd": ledger.snapshot(),
               "budgetStatementMicroUsd": ledger.statement(pair),
               "results": results, "failures": failures}
    (output / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary, indent=2))
    if failures:
        try:
            ledger.release_unstarted(pair)
        except BudgetDenied as error:
            failures["release"] = str(error)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
