#!/usr/bin/env python3
"""Loopback-only integration probe: the real Pi runtime must hit the local gate before HTTP."""
import json
import os
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from router_judgment_budget import ARMS, STAGES, JudgmentBudget
from router_judgment_pilot import usage_from_sessions

ROOT = Path(__file__).resolve().parent.parent
BENCH = ROOT / "bench"
PI = shutil.which("pi")


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + "\n")


def run_case(ceiling, endpoint, requests):
    work = Path(tempfile.mkdtemp(prefix="router-gate-e2e-"))
    try:
        ledger = work / "budget.sqlite3"
        budget = JudgmentBudget(ledger)
        pair = '["gate-e2e","fixture",0]'
        budget.reserve(pair, {arm: {"tier": ceiling, "pool": 0 if arm == "control" else ceiling,
                                    "execution": ceiling} for arm in ARMS})
        agent = work / "agent"
        data = agent / "extensions-data/pi-model-router"
        config = {
            "default": "general", "strategy": "weighted", "cache": {"enabled": False},
            "classifier": {"enabled": True, "backend": "pi-native", "totalTimeoutMs": 6000,
                           "piNative": {"model": "router-judge-fixture/jev", "maxAttempts": 1},
                           "criteria": {"general": "ordinary changes", "other": "larger changes"}},
            "poolSelection": {"enabled": True, "model": "router-judge-fixture/jev", "version": "v1"},
            "models": {"general": ["router-fixture/a", "router-fixture/b"], "other": ["router-fixture/c"]},
            "reliability": {"enabled": False},
        }
        write(data / "config.json", config)
        write(agent / "settings.json", {"quietStartup": True, "retry": {"maxRetries": 0, "provider": {"maxRetries": 0}}})
        checkout = work / "checkout"
        checkout.mkdir()
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(work / "home"),
            "PI_CODING_AGENT_DIR": str(agent), "PI_PRESET_CHAIN": "off",
            "BENCH_ROUTER_MOCK_URL": endpoint,
            "ROUTER_BENCH_LEDGER": str(ledger), "ROUTER_BENCH_PAIR": pair, "ROUTER_BENCH_ARM": "v1",
            "ROUTER_BENCH_GATE_SCRIPT": str(BENCH / "router_judgment_gate.py"),
            "ROUTER_BENCH_PYTHON": "/usr/bin/python3", "ROUTER_BENCH_MAX_OUTPUT_TOKENS": "4096",
        }
        (work / "home").mkdir()
        args = [PI, "--print", "--no-extensions", "--no-skills", "--no-prompt-templates",
                "--session-dir", str(work / "session-store"),
                "--no-context-files", "--no-themes", "--model", "router-fixture/c", "--thinking", "off",
                "-e", str(BENCH / "router-judgment-budget-gate.ts"),
                "-e", str(BENCH / "router-judgment-mock-provider.ts"),
                "-e", str(ROOT / "extensions/auto/pi-model-router/index.ts"), "inspect the fixture"]
        result = subprocess.run(args, cwd=checkout, env=env, capture_output=True, text=True, timeout=45)
        statement = budget.statement(pair)["v1"]
        uses = usage_from_sessions(work / "session-store")
        return result, statement, uses
    finally:
        # Keep no credentials or temporary directories: this probe uses fixtures only.
        shutil.rmtree(work, ignore_errors=True)


def main():
    if not PI:
        raise SystemExit("pi binary not found")
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            del format, args

        def do_POST(self):
            try:
                size = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(size))
            except ValueError:
                self.send_error(400, "invalid fixture request")
                return
            requests.append((self.path, body))
            if self.path == "/v1/systemone":
                question, = body["questions"]
                stage = "pool" if question == "model" else "tier"
                criteria = body["questions"][question]["criteria"]
                choice = "general" if stage == "tier" else next(iter(criteria))
                payload = {"answers": {question: {"type": "choice", "choice": choice, "confidence": .95,
                            "probabilities": {key: .95 if key == choice else .05 for key in criteria}}},
                           "usage": {"input_tokens": 20, "output_tokens": 10}}
                raw = json.dumps(payload).encode()
                ctype = "application/json"
            else:
                assert self.path == "/v1/chat/completions"
                base = {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": body["model"]}
                chunks = [
                    {**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": "No changes."}, "finish_reason": None}]},
                    {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
                    {**base, "choices": [], "usage": {"prompt_tokens": 20, "completion_tokens": 10, "total_tokens": 30}},
                ]
                raw = ("".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n").encode()
                ctype = "text/event-stream"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            endpoint = f"http://127.0.0.1:{server.server_port}/v1"
            ok_result, ok_statement, ok_usage = run_case(1_000_000, endpoint, requests)
            assert ok_result.returncode == 0, ok_result.stderr[-1000:]
            counts = {stage: ok_statement[stage]["sendCount"] for stage in STAGES}
            assert counts == {"tier": 1, "pool": 1, "execution": 1}, counts
            assert len(requests) == 3, len(requests)
            assert ok_statement["execution"]["authorized"] > 0
            assert ok_usage and all(isinstance(v, (int, float)) for v in ok_usage), ok_usage
            denied_result, denied_statement, denied_usage = run_case(3, endpoint, requests)
            assert all(denied_statement[stage]["sendCount"] == 0 for stage in STAGES)
            assert len(requests) == 3, "a denied request reached loopback transport"
            assert "Local budget gate rejected" in denied_result.stdout + denied_result.stderr
            print(json.dumps({
                "allowed": {"returncode": ok_result.returncode, "requests": 3, "statement": ok_statement, "assistantUsageCosts": ok_usage},
                "denied": {"returncode": denied_result.returncode, "httpRequestsAdded": 0,
                           "statement": denied_statement},
            }, indent=2))
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
