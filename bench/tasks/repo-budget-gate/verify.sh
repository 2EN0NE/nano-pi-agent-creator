#!/usr/bin/env bash
# Verifier: cumulative budget gate in run-matrix.sh.
# Usage: verify.sh <workdir> <result.json>
set -u
WORKDIR="$1"
RESULT_JSON="$2"
RESULT_JSON="$(cd "$(dirname "$RESULT_JSON")" && pwd)/$(basename "$RESULT_JSON")"
CELL_DIR="$(dirname "$RESULT_JSON")"
OUT="$CELL_DIR/verify-out"
rm -rf "$OUT"
mkdir -p "$OUT"

# 每个场景一个独立 root：run-id 精度是秒，同一 root 连跑两次会撞名。
setup_root() {
  local root="$1"
  mkdir -p "$root/bench/tasks/t1" "$root/bench/tasks/t2"
  : >"$root/bench/tasks/t1/task.json"
  : >"$root/bench/tasks/t2/task.json"
  cp "$WORKDIR/bench/run-matrix.sh" "$root/bench/run-matrix.sh" || return 1
  # 解法可以把预算逻辑拆成新文件（如 bench/budget.py）——把 workdir/bench 下全部 *.py 一并带进 stub root。
  # 不能用两文件白名单（那会把「拆文件」的正确解法判 0，见 bench/NOTES.md B-010）；
  # progress.py 必须来自 workdir，analyze.py 随后被下面的 stub 覆盖。
  cp "$WORKDIR"/bench/*.py "$root/bench/" || return 1
  chmod +x "$root/bench/run-matrix.sh" "$root"/bench/*.py
  printf '#!/usr/bin/env bash\nexit 0\n' >"$root/bench/preflight.sh"
  chmod +x "$root/bench/preflight.sh"
  # 固定用量的已完成 cell：tokens/cost 由 STUB_TOKENS/STUB_COST 控制，供两个上限分别触发
  cat >"$root/bench/run-cell.sh" <<'SH'
#!/usr/bin/env bash
echo "$(basename "$1")|${2}|${3}" >>"${STUB_LOG}"
mkdir -p "$4"
printf '{"turns": 1, "combined_total_tokens": %s, "combined_cost_usd": %s, "reward_binary": 0}\n' \
  "${STUB_TOKENS}" "${STUB_COST}" >"$4/result.json"
SH
  chmod +x "$root/bench/run-cell.sh"
  cat >"$root/bench/analyze.py" <<'PY'
import os
with open(os.environ["STUB_ANALYZE"], "a") as fh:
    fh.write("called\n")
PY
  export STUB_LOG="$root/cells.log"
  export STUB_ANALYZE="$root/analyze.log"
  : >"$STUB_LOG"
  rm -f "$STUB_ANALYZE"
}

run_matrix() {
  local root="$1"
  shift
  bash "$root/bench/run-matrix.sh" "$@" >"$root/matrix.log" 2>&1
  echo $?
}

# ── 场景 1：token 上限 → 停在第一对中间，写 budget-stop.json，不跑 analyze ──
ROOT="$OUT/gate-root"
setup_root "$ROOT" || {
  echo "run-matrix.sh / progress.py missing" >&2
  exit 1
}
export STUB_TOKENS=1000 STUB_COST=0.01
rc=$(run_matrix "$ROOT" \
  --tasks t1,t2 --configs none,plugin-x --reps 1 --model stub/model --max-tokens 1500)
cells=$(wc -l <"$STUB_LOG" | tr -d ' ')
run_dir=$(ls -d "$ROOT/bench/results"/*/ 2>/dev/null | head -1)
# 续跑严格相等：上限是配置的一部分，改了必须拒绝（同一 run 目录）
rc_resume_bad=$(run_matrix "$ROOT" \
  --tasks t1,t2 --configs none,plugin-x --reps 1 --model stub/model \
  --max-tokens 9999 --resume "$(basename "${run_dir%/}")")

# ── 场景 2：只给金额上限时同一套门禁同样生效 ──
ROOT_COST="$OUT/gate-root-cost"
setup_root "$ROOT_COST" || {
  echo "run-matrix.sh / progress.py missing" >&2
  exit 1
}
export STUB_TOKENS=10 STUB_COST=0.01
rc_cost=$(run_matrix "$ROOT_COST" \
  --tasks t1,t2 --configs none,plugin-x --reps 1 --model stub/model --max-cost-usd 0.005)
cells_cost=$(wc -l <"$STUB_LOG" | tr -d ' ')
run_dir_cost=$(ls -d "$ROOT_COST/bench/results"/*/ 2>/dev/null | head -1)

python3 - "$RESULT_JSON" "$run_dir" "$rc" "$cells" "$OUT/gate-root/analyze.log" \
  "$rc_resume_bad" "$run_dir_cost" "$rc_cost" "$cells_cost" "$OUT/gate-root-cost/analyze.log" <<'PY'
import json, os, sys

(res_path, run_dir, rc, cells, analyze_log, rc_resume_bad, run_dir_cost, rc_cost,
 cells_cost, analyze_cost_log) = sys.argv[1:11]


def read(path, default=None):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def skipped_cells(run):
    progress = read(os.path.join(run or "/nonexistent", "progress.json"), {})
    return [
        (c.get("config"), c.get("task"), c.get("rep"))
        for c in progress.get("cells") or []
        if c.get("status") == "skipped"
    ]


checks = {"exit_code_3": rc == "3", "single_cell_started": cells == "1"}

stop = read(os.path.join(run_dir or "/nonexistent", "budget-stop.json"))
if stop is None:
    checks["stop_file"] = False
    checks["stop_tokens"] = False
    checks["stop_cap"] = False
    checks["stop_reason"] = False
else:
    checks["stop_file"] = True
    checks["stop_tokens"] = stop.get("spent_tokens") == 1000
    checks["stop_cap"] = stop.get("max_tokens") == 1500
    checks["stop_reason"] = stop.get("reason") == "budget-exhausted"

checks["no_analyze"] = not os.path.exists(analyze_log)

# 两个上限必须写进 manifest（续跑严格相等的前提）
manifest = read(os.path.join(run_dir or "/nonexistent", "manifest.json"), {})
checks["manifest_has_caps"] = (
    str(manifest.get("max_tokens")) == "1500"
    and str(manifest.get("max_cost_usd") or "") == ""
)
# 改上限后拒绝续跑（exit 2），而不是把多花的钱记到同一个 run 上
checks["resume_rejects_changed_cap"] = str(rc_resume_bad) == "2"
# 未启动的 cell 必须标 skipped（config 目录名、task、rep 三元组精确匹配）
checks["remaining_marked_skipped"] = ("plugin-x", "t1", 0) in skipped_cells(run_dir)

# 金额上限单独可用
checks["cost_gate_exit_3"] = str(rc_cost) == "3"
checks["cost_gate_single_cell"] = str(cells_cost) == "1"
cost_stop = read(os.path.join(run_dir_cost or "/nonexistent", "budget-stop.json"))
if cost_stop is None:
    checks["cost_gate_stop_file"] = False
else:
    checks["cost_gate_stop_file"] = (
        cost_stop.get("max_cost_usd") == 0.005
        and abs(float(cost_stop.get("spent_cost_usd") or 0) - 0.01) < 1e-9
        and cost_stop.get("max_tokens") is None
    )
checks["cost_gate_no_analyze"] = not os.path.exists(analyze_cost_log)

n = len(checks)
binary = 1 if all(checks.values()) else 0
res = read(res_path, {})
res.update({
    "reward_binary": binary,
    "reward_partial": 1.0 if binary else sum(checks.values()) / n,
    "checks": checks,
})
json.dump(res, open(res_path, "w"), indent=2)
print(json.dumps({"reward_binary": binary, "checks": checks}, indent=2))
PY