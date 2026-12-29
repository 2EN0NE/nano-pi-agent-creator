import copy
import shutil
import tempfile
import unittest
from pathlib import Path

from router_judgment_budget import JudgmentBudget
from router_judgment_prompt_replay import (
    build_report,
    load_cases,
    materialize_fixture,
    reserve_case,
    summarize_versions,
)


class PromptReplayTest(unittest.TestCase):
    def test_bundled_cases_cover_same_prompt_repository_pair_and_async_case(self):
        cases = load_cases()
        self.assertEqual(len(cases), 3)
        self.assertEqual(cases[0]["prompt"], cases[1]["prompt"])
        self.assertNotEqual(cases[0]["fixture"], cases[1]["fixture"])
        self.assertEqual({case["tier"] for case in cases}, {"general"})
        with tempfile.TemporaryDirectory() as tmp:
            repo = materialize_fixture(cases[0], Path(tmp) / "repo")
            self.assertTrue((repo / ".git").is_dir())
            self.assertTrue((repo / "src/export.ts").is_file())

    def test_reserve_case_and_settle_all_slots_without_execution(self):
        case = load_cases()[0]
        with tempfile.TemporaryDirectory() as tmp:
            budget = JudgmentBudget(Path(tmp) / "budget.sqlite3")
            pair = reserve_case(budget, case)
            budget.settle(pair, "control", {"tier": 0, "pool": 0, "execution": 0})
            for version in ("v1", "v2", "v3"):
                budget.authorize_send(pair, version, "pool", f"{version}-case", 1)
                budget.settle(pair, version, {"tier": 0, "pool": 0, "execution": 0})
            self.assertEqual(budget.snapshot(), {
                arm: {"spent": 0, "reserved": 0} for arm in ("control", "v1", "v2", "v3")})

    def test_aggregation_shows_recommendation_changes_separately_from_final_dispatch(self):
        weighted = {"model": "fixture/a"}
        case = {
            "id": "case-a",
            "weighted": weighted,
            "versions": {
                "v1": {"failure": None, "result": {
                    "caseId": "case-a", "version": "v1", "weighted": weighted,
                    "recommended": "fixture/b", "confidence": 0.9, "reason": None,
                    "accepted": True, "finalDispatch": "fixture/b", "costUsd": 0.0, "latencyMs": 20}},
                "v2": {"failure": None, "result": {
                    "caseId": "case-a", "version": "v2", "weighted": weighted,
                    "recommended": "fixture/b", "confidence": 0.5, "reason": "low-confidence",
                    "accepted": False, "finalDispatch": "fixture/a", "costUsd": 0.0, "latencyMs": 30}},
                "v3": {"failure": None, "result": {
                    "caseId": "case-a", "version": "v3", "weighted": weighted,
                    "recommended": None, "confidence": None, "reason": "provider-error",
                    "accepted": False, "finalDispatch": "fixture/a", "costUsd": 0.0, "latencyMs": 40}},
            },
        }
        summary = summarize_versions([case])
        self.assertEqual(summary["v1"]["finalDispatchChangesFromWeighted"], ["case-a"])
        self.assertEqual(summary["v2"]["finalDispatchChangesFromWeighted"], [])
        self.assertEqual(summary["v2"]["fallbackReasons"], {"low-confidence": 1})
        self.assertEqual(summary["v1"]["accepted"], 1)
        report = build_report([case], {})
        self.assertEqual(report["comparisons"][0], {
            "before": "weighted", "after": "v1",
            "finalDispatchChanges": ["case-a"], "recommendationChanges": []})
        self.assertEqual(report["comparisons"][3]["recommendationChanges"], [])

    def test_aggregation_distinguishes_same_dispatch_but_different_recommendation(self):
        weighted = {"model": "fixture/a"}
        case = {"id": "case-a", "weighted": weighted, "versions": {}}
        for version, recommendation in (("v1", "fixture/b"), ("v2", "fixture/c"), ("v3", None)):
            case["versions"][version] = {"failure": None, "result": {
                "caseId": "case-a", "version": version, "weighted": weighted,
                "recommended": recommendation, "confidence": 0.2 if recommendation else None,
                "reason": "low-confidence" if recommendation else "provider-error",
                "accepted": False, "finalDispatch": "fixture/a", "costUsd": 0.0, "latencyMs": 5}}
        report = build_report([copy.deepcopy(case)], {})
        self.assertEqual(report["comparisons"][3]["recommendationChanges"], ["case-a"])


if __name__ == "__main__":
    unittest.main()


class PromptProbeE2ETest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("pi"), "pi binary unavailable")
    def test_probe_sends_only_one_pool_judgment_and_no_execution_request(self):
        import json
        import os
        import subprocess
        import tempfile
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        from router_judgment_budget import ARMS, JudgmentBudget

        root = Path(__file__).resolve().parent.parent
        bench = root / "bench"
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_POST(self):
                size = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(size))
                requests.append(self.path)
                criteria = body["questions"]["model"]["criteria"]
                choice = next(iter(criteria))
                payload = {"answers": {"model": {"type": "choice", "choice": choice, "confidence": 0.95,
                            "probabilities": {key: (0.95 if key == choice else 0.05) for key in criteria}}},
                           "usage": {"input_tokens": 10, "output_tokens": 5}}
                data = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                case = load_cases()[0]
                repo = materialize_fixture(case, work / "repo")
                agent = work / "agent"
                agent.mkdir()
                (agent / "settings.json").write_text(json.dumps({"quietStartup": True}))
                home = work / "home"
                home.mkdir()
                ledger = JudgmentBudget(work / "budget.sqlite3")
                pair = '["prompt-probe-test","case",0]'
                ledger.reserve(pair, {arm: {"tier": 0, "pool": 0 if arm == "control" else 1_000_000,
                                             "execution": 0} for arm in ARMS})
                profiles = {"version": 1, "dimensions": ["reasoning", "coding", "longContext",
                            "contextWindow", "toolUse", "cost", "speed"], "models": {},
                            "tiers": {"general": {"weights": dict.fromkeys(
                                ["reasoning", "coding", "longContext", "contextWindow", "toolUse", "cost", "speed"], 3)}},
                            "promptSignals": []}
                job = {"caseId": case["id"], "version": "v1", "judgeModel": "router-judge-fixture/jev",
                       "prompt": case["prompt"], "tier": "general",
                       "candidateKeys": ["router-fixture/a", "router-fixture/b"], "profiles": profiles}
                (work / "job.json").write_text(json.dumps(job))
                out = work / "result.json"
                env = {"HOME": str(home), "PI_CODING_AGENT_DIR": str(agent), "PATH": os.environ["PATH"],
                       "PI_PRESET_CHAIN": "off", "ROUTER_BENCH_LEDGER": str(work / "budget.sqlite3"),
                       "ROUTER_BENCH_PAIR": pair, "ROUTER_BENCH_ARM": "v1",
                       "ROUTER_BENCH_GATE_SCRIPT": str(bench / "router_judgment_gate.py"),
                       "ROUTER_BENCH_PYTHON": "/usr/bin/python3", "BENCH_PROMPT_JOB": str(work / "job.json"),
                       "BENCH_PROMPT_OUT": str(out),
                       "BENCH_ROUTER_MOCK_URL": f"http://127.0.0.1:{server.server_port}/v1",
                       "BENCH_ROUTER_MOCK_MODELS": "a,b,c"}
                args = ["pi", "--print", "--no-session", "--no-extensions", "--no-skills",
                        "--no-prompt-templates", "--no-context-files", "--no-themes", "--thinking", "off",
                        "--model", "router-fixture/a", "-e", str(bench / "router-judgment-budget-gate.ts"),
                        "-e", str(bench / "router-judgment-mock-provider.ts"),
                        "-e", str(bench / "router-judgment-prompt-probe.ts"), "prompt replay"]
                result = subprocess.run(args, cwd=repo, env=env, capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr[-500:])
                self.assertEqual(requests, ["/v1/systemone"])
                record = json.loads(out.read_text())
                self.assertEqual(record["recommended"], "router-fixture/a", record)
                self.assertTrue(record["accepted"])
                self.assertEqual(ledger.statement(pair)["v1"]["pool"]["sendCount"], 1)
                self.assertEqual(ledger.statement(pair)["v1"]["execution"]["sendCount"], 0)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()
