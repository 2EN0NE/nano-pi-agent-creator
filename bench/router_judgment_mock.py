#!/usr/bin/env python3
"""Offline four-arm pilot through real Pi; the only model transport is loopback."""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import time
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from router_judgment_budget import ARMS, STAGES, BudgetDenied, JudgmentBudget

ROOT = Path(__file__).resolve().parent.parent
TASK = ROOT / "bench/tasks/repo-extension-resolver"
GROUP = "repo-extension-resolver:rep0"
BOUND = 1000  # micro-USD, mock only
CHARGE = 30  # mock 20 input + 10 output at $1/M each


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def decision_key(record):
    """决策记录关联键（ADR-0177 D3）：新记录写在 `decisionId`，旧记录回退 `judgmentId`。"""
    return record.get("decisionId") or record.get("judgmentId")


def decode(raw):
    try:
        return json.loads(raw)
    except (ValueError, UnicodeError) as error:
        raise RuntimeError("Invalid JSON at mock bench boundary") from error


def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def load_frozen_inputs(directory):
    manifest = decode((directory / "manifest.json").read_bytes())
    names = [*(f"{arm}.json" for arm in ARMS), "model-profiles.json"]
    files = {}
    for name in names:
        raw = (directory / name).read_bytes()
        require(hashlib.sha256(raw).hexdigest() == manifest["sha256"].get(name), f"{name}: frozen digest mismatch")
        files[name] = decode(raw)
    profiles = files["model-profiles.json"]
    aliases = {model: f"router-fixture/m{i}" for i, model in enumerate(profiles["models"])}
    profiles["models"] = {aliases[model]: profile for model, profile in profiles["models"].items()}
    configs = {arm: files[f"{arm}.json"] for arm in ARMS}
    for config in configs.values():
        config["models"] = {tier: [aliases[model] for model in pool] for tier, pool in config["models"].items()}
        config["classifier"]["piNative"]["model"] = "router-judge-fixture/jev"
        config["poolSelection"]["model"] = "router-judge-fixture/jev"
    common = [{k: v for k, v in config.items() if k != "poolSelection"} for config in configs.values()]
    require(all(config == common[0] for config in common), "frozen arms differ beyond pool selection")
    for arm, config in configs.items():
        require(config["poolSelection"]["enabled"] is (arm != "control")
                and config["poolSelection"]["version"] == (arm if arm != "control" else "v1"),
                f"{arm}: invalid frozen arm configuration")
    return configs, profiles, aliases, manifest["sha256"]


def run_cell(output, arm, checkout, budget, pi, env, frozen=None):
    cell = output / arm
    cell.mkdir()
    agent = cell / "agent"
    config_dir = agent / "extensions-data/pi-model-router"
    config_dir.mkdir(parents=True)
    config = {
        "default": "general", "strategy": "weighted", "rules": [], "cache": {"enabled": False},
        "classifier": {"enabled": True, "backend": "pi-native", "totalTimeoutMs": 6000,
                       "piNative": {"model": "router-judge-fixture/jev", "maxAttempts": 1},
                       "criteria": {"general": "ordinary changes", "other": "larger changes"}},
        "poolSelection": {"enabled": arm != "control", "model": "router-judge-fixture/jev",
                          "version": "v1" if arm == "control" else arm},
        "models": {"general": ["router-fixture/a", "router-fixture/b"], "other": ["router-fixture/c"]},
        "reliability": {"enabled": False},
    }
    if frozen is not None:
        config = frozen[0][arm]
        write(config_dir / "model-profiles.json", frozen[1])
    pool = config["models"]["general"]
    if not isinstance(pool, list) or len(pool) < 2:
        raise RuntimeError("mock pilot requires at least two general candidates")
    execution_pool: frozenset[str] = frozenset(pool)
    pool_choice = pool[1]
    model_ids = {model.split("/", 1)[1] for models in config["models"].values() for model in models}
    write(config_dir / "config.json", config)
    events = []
    run_started = time.monotonic_ns()
    # System One reports token counts; Pi prices them with the fixture catalog.
    usage = {"input_tokens": 20, "output_tokens": 10}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_POST(self):
            try:
                self.respond()
            except BudgetDenied:
                self.send_error(403, "Mock budget denied")
            except (ValueError, KeyError, RuntimeError):
                self.send_error(400, "Invalid mock request")

        def respond(self):
            size = int(self.headers.get("Content-Length", "0"))
            require(0 < size <= 1_000_000, "unexpected payload length")
            body = decode(self.rfile.read(size))
            if self.path == "/v1/systemone":
                question, = body["questions"]
                stage = {"model": "pool", "tier": "tier"}[question]
                choice = "general" if stage == "tier" else pool_choice
                criteria = body["questions"][question]["criteria"]
                require(choice in criteria, "missing fixture choice")
                payload = {"answers": {question: {"type": "choice", "choice": choice, "confidence": .95,
                            "probabilities": {key: .95 if key == choice else .05 for key in criteria}}}, "usage": usage}
                data = json.dumps(payload).encode()
                media = "application/json"
            else:
                require(self.path == "/v1/chat/completions", "unexpected endpoint")
                stage = "execution"
                model = body["model"]
                require(f"router-fixture/{model}" in execution_pool, "unexpected model")
                base = {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": model}
                chunks = [{**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": "Mock pilot: no code changes."}, "finish_reason": None}]},
                          {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
                          {**base, "choices": [], "usage": {"prompt_tokens": 20, "completion_tokens": 10, "total_tokens": 30}}]
                data = ("".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
                media = "text/event-stream"
            # The mock only produces a charge after durable permission. A retry cannot reuse it.
            budget.authorize_send(GROUP, arm, stage, f"{stage}-{len(events)}", BOUND)
            events.append((stage, body, time.monotonic_ns()))
            self.send_response(200)
            self.send_header("Content-Type", media)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            args = [pi, "--no-session", "--print", "--no-extensions", "--no-skills", "--no-prompt-templates",
                    "--no-context-files", "--no-themes", "--model", "router-fixture/c", "--thinking", "off",
                    "-e", str(ROOT / "bench/router-judgment-mock-provider.ts"),
                    "-e", str(ROOT / "extensions/auto/pi-model-router/index.ts"), (TASK / "prompt.txt").read_text()]
            home = cell / "home"
            home.mkdir()
            child_env = dict(env, HOME=str(home), PI_CODING_AGENT_DIR=str(agent),
                             BENCH_ROUTER_MOCK_URL=f"http://127.0.0.1:{server.server_port}/v1",
                             BENCH_ROUTER_MOCK_MODELS=",".join(sorted(model_ids | {"c"})))
            with (cell / "pi.log").open("w") as log:
                subprocess.run(args, cwd=checkout, env=child_env, stdout=log, stderr=subprocess.STDOUT, timeout=45, check=True)
            elapsed_ms = (time.monotonic_ns() - run_started) // 1_000_000
            # Each billable path must reject a new attempt at its exhausted stage.
            denied_stages = []
            for stage, payload, _ in tuple(events):
                path = "/v1/chat/completions" if stage == "execution" else "/v1/systemone"
                conn = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
                try:
                    conn.request("POST", path, body=json.dumps(payload).encode())
                    with conn.getresponse() as response:
                        require(response.status == 403, f"{arm}/{stage}: expected budget rejection")
                    denied_stages.append(stage)
                finally:
                    conn.close()
        finally:
            server.shutdown()
            thread.join()
    stages = [stage for stage, _, _ in events]
    require(bool(events), f"{arm}: no model traffic")
    write(cell / "transport.json", [{"stage": stage, "requestSha256": digest(body), "offsetMs": (at - run_started) // 1_000_000}
                                    for stage, body, at in events])
    require(stages == (["tier", "execution"] if arm == "control" else list(STAGES)), f"{arm}: unexpected stages {stages}")
    actual = events[-1][1]["model"]
    if arm != "control" or frozen is None:
        expected = "router-fixture/a" if arm == "control" else pool_choice
        require(f"router-fixture/{actual}" == expected, f"{arm}: unexpected dispatch {actual}")
    charges = {stage: CHARGE if stage in stages else 0 for stage in STAGES}
    budget.settle(GROUP, arm, charges)
    result = cell / "result.json"
    write(result, {"arm": arm, "mode": "mock", "model": f"router-fixture/{actual}", "mockChargesMicroUsd": charges,
                   "requestCount": len(events), "elapsedMs": elapsed_ms,
                   "budgetDenialVerified": True, "deniedRetryStages": denied_stages})
    subprocess.run(["bash", str(TASK / "verify.sh"), str(checkout), str(result)], env=env, check=True, timeout=45,
                   stdout=subprocess.DEVNULL)
    record = decode(result.read_text())
    require(record.get("reward_binary") == 0, "no-op mock must fail the task verifier")
    files = list((config_dir / "runtime/decisions").glob("*.jsonl"))
    decisions = [decode(line) for file in files for line in file.read_text().splitlines()]
    dispatch = [d for d in decisions if d.get("kind") == "dispatch" and d.get("model") == record["model"]]
    require(len(dispatch) == 1, f"{arm}: missing or ambiguous dispatch evidence")
    record["selectedTier"] = dispatch[0]["tier"]
    # Only the weighted control dispatch carries weighted-selection evidence.
    if frozen is not None and arm == "control":
        selected_tier = record["selectedTier"]
        expected_weights = frozen[1]["tiers"][selected_tier]["weights"]
        require(dispatch[0].get("selection", {}).get("weights") == expected_weights,
                f"{arm}: frozen weights differ from dispatch evidence")
    tier_evidence = [d for d in decisions if d.get("kind") == ("dispatch" if arm == "control" else "tier-judgment")]
    require(len(tier_evidence) == 1, f"{arm}: ambiguous tier bill")
    tier_cost = tier_evidence[0].get("classifierCostUsd")
    require(tier_cost is not None and round(tier_cost * 1_000_000) == charges["tier"], f"{arm}: tier bill differs from transport")
    record["stageElapsedMs"] = dict.fromkeys(STAGES)
    record["stageElapsedMs"]["tier"] = tier_evidence[0].get("tierJudgment", {}).get("durationMs")
    require(type(record["stageElapsedMs"]["tier"]) is int and record["stageElapsedMs"]["tier"] >= 0,
            f"{arm}: missing tier judgment timing")
    record["poolOutcome"] = None
    if arm != "control":
        pool = next((d for d in decisions if d.get("poolJudgment", {}).get("outcome") == "accepted"), None)
        if pool is None:
            raise RuntimeError(f"{arm}: missing accepted judgment")
        judgment_id = decision_key(pool)
        require(judgment_id is not None, f"{arm}: pool judgment has no decisionId")
        require(any(decision_key(d) == judgment_id and d.get("model") == record["model"] for d in decisions),
                f"{arm}: judgment and dispatch do not correlate")
        require(round(pool["classifierCostUsd"] * 1_000_000) == charges["pool"], f"{arm}: pool bill differs from transport")
        record["poolOutcome"] = pool["poolJudgment"]["outcome"]
        record["stageElapsedMs"]["pool"] = pool["poolJudgment"]["durationMs"]
        pool_ms = record["stageElapsedMs"]["pool"]
        require(type(pool_ms) is int and pool_ms >= 0, f"{arm}: missing pool judgment timing")
    write(result, record)
    write(cell / "decisions.json", decisions)
    return events


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="New directory for mock evidence")
    parser.add_argument("--frozen-inputs", type=Path, help="Replay an existing snapshot via loopback model aliases")
    args = parser.parse_args()
    frozen = load_frozen_inputs(args.frozen_inputs) if args.frozen_inputs else None
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=False)
    pi = shutil.which("pi")
    require(pi, "pi binary not found")
    env = {"PATH": f"/usr/bin:/bin:/usr/sbin:/sbin:{os.environ.get('PATH', '')}", "LANG": "en_US.UTF-8", "PI_PRESET_CHAIN": "off"}
    ref = decode((TASK / "task.json").read_text())["base_ref"]
    require(re.fullmatch(r"[a-f0-9]{7,40}", ref), "task base must be a literal Git SHA")
    sha = subprocess.check_output(["git", "-C", str(ROOT), "rev-parse", "--verify", f"{ref}^{{commit}}"], text=True, env=env).strip()
    budget = JudgmentBudget(output / "mock-budget.sqlite3")
    budget.reserve(GROUP, {arm: {stage: 0 if arm == "control" and stage == "pool" else BOUND for stage in STAGES} for arm in ARMS})
    requests = {}
    for arm in ARMS:
        # The verifier sees a clean copy; V3 sees the actual fixed Git HEAD.
        checkout = output / 'checkout'
        subprocess.run(["git", "clone", "-q", "--shared", "--no-checkout", str(ROOT), str(checkout)], env=env, check=True)
        try:
            subprocess.run(["git", "-C", str(checkout), "checkout", "-q", "--detach", sha], env=env, check=True)
            require(not (checkout / ".pi").exists(), "unexpected project configuration in pilot checkout")
            requests[arm] = run_cell(output, arm, checkout, budget, pi, env, frozen)
        finally:
            shutil.rmtree(checkout)
    tier = requests["control"][0][1]
    require(all(req[0][1] == tier for req in requests.values()), "tier requests differ across arms")
    v1, v2, v3 = (requests[arm][1][1] for arm in ARMS[1:])
    v3_state = {**v3["state"]}
    summary = v3_state.pop("repositorySummary")
    require(isinstance(summary, dict) and summary["sourceFiles"] > 0, "V3 did not collect Git aggregate")
    require(v1["state"] == v2["state"] == v3_state, "pool states differ beyond the repository summary")
    questions = [req["questions"]["model"] for req in (v1, v2, v3)]
    require(questions[0]["criteria"] == questions[1]["criteria"] == questions[2]["criteria"], "candidate summaries differ")
    instructions = [q["instructions"] for q in questions]
    spec = (ROOT / "docs/specs/0006-pi-model-router.md").read_text()
    frozen_instructions = re.findall(r"^- \*\*V[123](?: 追加)?\*\*：(.+)$", spec, re.MULTILINE)
    require(len(frozen_instructions) == 3, "missing frozen instructions in SPEC-0006")
    require(instructions == ["\n".join(frozen_instructions[:count]) for count in (1, 2, 3)], "wire instructions differ from SPEC-0006")
    if frozen is not None:
        expected_criteria = frozen[0]["control"]["classifier"]["criteria"]
        require(tier["questions"]["tier"]["criteria"] == expected_criteria, "frozen tier criteria differ on wire")
        expected_models = frozen[0]["v1"]["models"]["general"]
        actual_scores = {model: decode(criteria)["scores"] for model, criteria in questions[0]["criteria"].items()}
        require(actual_scores == {model: frozen[1]["models"][model]["scores"] for model in expected_models},
                "frozen scores differ on wire")
        write(output / "frozen-inputs.json", {"sha256": frozen[3], "loopbackAliases": frozen[2]})
    results = {arm: decode((output / arm / "result.json").read_text()) for arm in ARMS}
    statement = budget.statement(GROUP)
    for arm, stages in statement.items():
        for stage, row in stages.items():
            count = sum(observed == stage for observed, _, _ in requests[arm])
            require(row["sendCount"] == count and row["authorized"] == BOUND * count,
                    f"{arm}/{stage}: ledger authorization differs from transport")
            require(row["charge"] == results[arm]["mockChargesMicroUsd"][stage],
                    f"{arm}/{stage}: ledger charge differs from mock bill")
    write(output / "summary.json", {"mode": "mock", "task": TASK.name, "base": sha, "tierRequestSha256": digest(tier),
          "repositorySummary": summary, "budgetMicroUsd": budget.snapshot(), "budgetStatementMicroUsd": statement,
          "arms": results})
    print(f"Offline pilot verified: {output / 'summary.json'}")


if __name__ == "__main__":
    main()
