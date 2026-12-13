#!/usr/bin/env bash
# Verifier: side-channel usage accounting must match pi's getSessionStats().
# Usage: verify.sh <workdir> <result.json>
set -u
WORKDIR="$1"
RESULT_JSON="$2"
# 转绝对路径：下面会 cd 到 workdir，相对路径会失效
RESULT_JSON="$(cd "$(dirname "$RESULT_JSON")" && pwd)/$(basename "$RESULT_JSON")"
CELL_DIR="$(dirname "$RESULT_JSON")"
OUT="$CELL_DIR/verify-out"
TMP="$OUT/metrics-cell"
rm -rf "$TMP"
mkdir -p "$TMP/session" "$OUT"

python3 - "$TMP/session/s.jsonl" <<'PY'
import json, sys
path = sys.argv[1]
def u(i, o, t, c):
    return {"input": i, "output": o, "cacheRead": 0, "cacheWrite": 0, "totalTokens": t, "cost": {"total": c}}
rows = [
    {"message": {"role": "assistant", "usage": u(10, 5, 15, 0.10), "content": []}},
    {"type": "compaction", "usage": u(40, 5, 45, 0.40)},
    {"type": "branch_summary", "usage": u(7, 0, 7, 0.07)},
    {"type": "usage", "kind": "warmup", "usage": u(3, 0, 3, 0.03)},
    {"message": {"role": "toolResult", "usage": u(2, 0, 2, 0.02), "content": []}},
]
with open(path, "w") as fh:
    for r in rows:
        fh.write(json.dumps(r) + "\n")
PY

if ! cd "$WORKDIR"; then
  echo "workdir missing" >&2
  exit 1
fi
BENCH_MODEL=stub/model BENCH_THINKING=low python3 bench/metrics.py "$TMP" 1.0 >/dev/null 2>"$OUT/metrics.err" || {
  echo "metrics.py failed" >&2
  exit 1
}

python3 - "$TMP/result.json" "$RESULT_JSON" <<'PY'
import json, sys
measured = json.load(open(sys.argv[1]))
checks = {
    "turns": measured.get("turns") == 1,
    "total_tokens": measured.get("combined_total_tokens") == 72,
    "cost": abs(float(measured.get("combined_cost_usd") or 0) - 0.62) < 1e-9,
}
n = len(checks)
binary = 1 if all(checks.values()) else 0
# 只把判分写回真实 cell 结果：合成会话的指标不能覆盖 agent 实际产物
res = json.load(open(sys.argv[2]))
res.update({
    "reward_binary": binary,
    "reward_partial": 1.0 if binary else sum(checks.values()) / n,
    "checks": checks,
})
json.dump(res, open(sys.argv[2], "w"), indent=2)
print(json.dumps({"reward_binary": binary, "checks": checks}, indent=2))
PY