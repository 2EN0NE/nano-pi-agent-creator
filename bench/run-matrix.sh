#!/usr/bin/env bash
# 编排一次 benchmark 运行：task × config × rep 循环，串行执行（LLM token 共享、避免并发刷新竞态）。
# 从 pi-fabric bench/run-matrix.sh 移植，config 语义改为 none / plugin-<name>。
#
# 相比上游新增：
#   - 强制显式 --model（无默认），preflight 校验模型存在于 models-store
#   - --resume <run-id> 断点续跑（跳过已完成 cell，中断/残缺 cell 重跑，配置不一致拒绝）
#   - progress.json 结构化进度 + run.log 自留档（配合 bench-status.sh 后台查询）
#   - run-id 在开始与结束都显式打印
#
# 用法：
#   run-matrix.sh [--tasks slug,slug] [--configs none,plugin-truncated-tool] [--reps N]
#                 --model <provider>/<model-id> [--thinking low] [--home <隔离HOME>] [--resume <run-id>]
#                 [--pilot]   每个臂 × 第一个 task × rep0 先导，跑完停下（见 ADR-0057）
set -u
BENCH="$(cd "$(dirname "$0")" && pwd)"
TASKS=""
CONFIGS="none"
REPS=1
MODEL="${BENCH_MODEL:-}"
THINKING="${BENCH_THINKING:-low}"
BENCH_HOME="${BENCH_HOME:-}"
RESUME=""
PILOT=""
MAX_TOKENS=""
MAX_COST=""

while [[ $# -gt 0 ]]; do
	case "$1" in
	--tasks)
		TASKS="$2"
		shift 2
		;;
	--configs)
		CONFIGS="$2"
		shift 2
		;;
	--reps)
		REPS="$2"
		shift 2
		;;
	--model)
		MODEL="$2"
		shift 2
		;;
	--thinking)
		THINKING="$2"
		shift 2
		;;
	--home)
		BENCH_HOME="$2"
		shift 2
		;;
	--resume)
		RESUME="$2"
		shift 2
		;;
	--pilot)
		PILOT=1
		shift
		;;
	--max-tokens)
		# 预算上限是安全阀：写错不能静默退化成「无上限」（awk 把非数字当 0/前缀数，闸门会悄悄失效）
		[[ $# -ge 2 ]] || {
			echo "--max-tokens 缺少值" >&2
			exit 2
		}
		MAX_TOKENS="$2"
		if [[ ! "$MAX_TOKENS" =~ ^[0-9]+$ ]] || ! awk -v v="$MAX_TOKENS" 'BEGIN{exit !(v>0)}'; then
			echo "--max-tokens 必须是正整数：$MAX_TOKENS" >&2
			exit 2
		fi
		shift 2
		;;
	--max-cost-usd)
		[[ $# -ge 2 ]] || {
			echo "--max-cost-usd 缺少值" >&2
			exit 2
		}
		MAX_COST="$2"
		if [[ ! "$MAX_COST" =~ ^[0-9]+(\.[0-9]+)?$ ]] || ! awk -v v="$MAX_COST" 'BEGIN{exit !(v>0)}'; then
			echo "--max-cost-usd 必须是正数（美元）：$MAX_COST" >&2
			exit 2
		fi
		shift 2
		;;
	*)
		echo "unknown arg: $1" >&2
		exit 2
		;;
	esac
done

# --- 强制显式模型（去掉「碰运气」的隐式默认） ---
if [[ -z "$MODEL" ]]; then
	echo "错误：必须显式指定 --model <provider>/<model-id>（或 BENCH_MODEL）。" >&2
	echo "可用模型：pi --list-models" >&2
	exit 2
fi

# --- task 列表 ---
if [[ -z "$TASKS" ]]; then
	TASKS=$(ls "$BENCH/tasks" | paste -sd, -)
fi

# --- 前置检查：环境依赖 + 模型 + 臂（见 docs/adr/0056-bench-preflight-module.md、0057） ---
# 传本次 run 的全部任务 + 全部臂 → 一次全量 fail-fast（而非第一个 cell 内部静默失败）。
# BENCH_HOME 必须显式传入：它在下方才 export，若在此处读环境变量会漏掉 --home，
# 导致模型校验查的是用户 ~/.pi/agent 而非隔离 HOME（冒烟/复现场景会误判）。
IFS=',' read -ra _PF_TASKS <<<"$TASKS"
_PF_ARGS=()
for _pf_t in "${_PF_TASKS[@]}"; do _PF_ARGS+=("$BENCH/tasks/$_pf_t"); done
BENCH_MODEL="$MODEL" BENCH_HOME="$BENCH_HOME" bash "$BENCH/preflight.sh" --arms "$CONFIGS" ${_PF_ARGS[@]+"${_PF_ARGS[@]}"} || exit 2

# --- run-id：全新 or 续跑 ---
if [[ -n "$RESUME" ]]; then
	RUN_ID="$RESUME"
	RUN_DIR="$BENCH/results/$RUN_ID"
	if [[ ! -f "$RUN_DIR/manifest.json" ]]; then
		echo "无法续跑：$RUN_DIR/manifest.json 不存在（run-id 拼写是否正确？）" >&2
		exit 2
	fi
	# 严格配置相等：与上游 Harbor `job resume` 一致，配置不一致拒绝续跑。
	# 预算上限例外：**只允许提高/新增**，不允许下调或移除——撞过上限的 run 若不许抬闸，
	# 同一上限续跑会在同一位置立刻再触发（0 进度），抬闸又被拒（exit 2），等于该 run 永远续不下去。
	# 反方向（下调/移除）仍拒绝：那才是「用同一 run 记录掩盖多花的钱」。
	python3 - "$RUN_DIR/manifest.json" "$TASKS" "$CONFIGS" "$REPS" "$MODEL" "$THINKING" "$MAX_TOKENS" "$MAX_COST" <<'PYEOF'
import json, os, sys
mpath, tasks, configs, reps, model, thinking, max_tokens, max_cost = sys.argv[1:9]
m = json.load(open(mpath))
errs = []
if m.get("tasks") != tasks:
    errs.append(f"tasks: manifest={m.get('tasks')!r} vs now={tasks!r}")
if m.get("configs") != configs:
    errs.append(f"configs: manifest={m.get('configs')!r} vs now={configs!r}")
if int(m.get("reps", 0)) != int(reps):
    errs.append(f"reps: manifest={m.get('reps')} vs now={reps}")
if m.get("model") != model:
    errs.append(f"model: manifest={m.get('model')} vs now={model}")
if m.get("thinking") != thinking:
    errs.append(f"thinking: manifest={m.get('thinking')} vs now={thinking}")


def cap_problem(name, old, new):
    """返回错误串（必须拒绝）或 None（允许）。old/new 均为字符串，'' = 未设。"""
    old = str(old or "")
    if old == new:
        return None
    if new == "":
        return f"{name}: 不能移除上限（manifest={old} → now=(未设)），否则同一 run 的支出记录会失真"
    if old == "":
        return None  # 原来无上限，续跑时加一个：方向更保守
    try:
        if float(new) < float(old):
            return f"{name}: 不能下调上限（manifest={old} → now={new}），否则同一 run 的支出记录会失真"
    except ValueError:
        return f"{name}: 上限值非法（manifest={old} vs now={new}）"
    return None


raised = []
for name, old, new in (
    ("max_tokens", m.get("max_tokens"), max_tokens),
    ("max_cost_usd", m.get("max_cost_usd"), max_cost),
):
    problem = cap_problem(name, old, new)
    if problem:
        errs.append(problem)
    elif str(old or "") != new:
        raised.append(f"{name}: {old or '(未设)'} → {new}")

if errs:
    print("无法续跑：配置与原始 run 不一致（严格配置相等语义）：", file=sys.stderr)
    for e in errs:
        print(f"  - {e}", file=sys.stderr)
    sys.exit(2)

if raised:
    m["max_tokens"] = max_tokens
    m["max_cost_usd"] = max_cost
    with open(mpath, "w") as fh:
        json.dump(m, fh)
    # 上一轮的停因文件留作历史，别被新一轮覆盖掉（它是「为什么停过」的唯一书面证据）。
    run_dir = os.path.dirname(mpath)
    stop = os.path.join(run_dir, "budget-stop.json")
    if os.path.exists(stop):
        os.replace(stop, os.path.join(run_dir, "budget-stop.prev.json"))
    print("续跑：预算上限已提高（" + "；".join(raised) + "），已写回 manifest；"
          "上一轮停因文件保留为 budget-stop.prev.json", file=sys.stderr)
PYEOF
	# 续跑校验失败必须立即退出（无 set -e，显式检查）
	[[ $? -eq 0 ]] || exit 2
else
	RUN_ID="run-$(date +%Y%m%d-%H%M%S)"
	RUN_DIR="$BENCH/results/$RUN_ID"
	mkdir -p "$RUN_DIR"
	cat >"$RUN_DIR/manifest.json" <<EOF
{"run_id": "$RUN_ID", "tasks": "$TASKS", "configs": "$CONFIGS", "reps": $REPS, "model": "$MODEL", "thinking": "$THINKING", "max_tokens": "$MAX_TOKENS", "max_cost_usd": "$MAX_COST"}
EOF
fi

export BENCH_MODEL="$MODEL"
export BENCH_THINKING="$THINKING"
export BENCH_RUN_DIR="$RUN_DIR"
[[ -n "$BENCH_HOME" ]] && export BENCH_HOME

# --- 自身输出 tee 到 run.log（后台跑也能留档，无需调用方重定向） ---
exec > >(tee -a "$RUN_DIR/run.log") 2>&1

# --- 结构化进度初始化 ---
"$BENCH/progress.py" init "$RUN_DIR" || {
	echo "progress init failed: $RUN_DIR" >&2
	exit 2
}

echo "RUN_ID=$RUN_ID"
echo "run dir:   $RUN_DIR"
echo "report:    $RUN_DIR/analysis-summary.json"
echo "progress:  $RUN_DIR/progress.json"
echo "查进度:    bash bench/bench-status.sh $RUN_ID"

IFS=',' read -ra TASK_ARR <<<"$TASKS"
IFS=',' read -ra CFG_ARR <<<"$CONFIGS"

# --- 累计预算门禁（ADR 见 .scratch/adaptive-context/issues/01-evaluation-contract.md）---
# 只统计**已完成** cell 的 result.json；未完成/残缺不计入，也不当作零成本证据。
# 对「本次 pair 剩余 cell」的预估 = 已完成 cell 的最大单 cell 用量 × 剩余 cell 数（保守，避免"跑完才发现超"）。
# 用剩余数而不是全部 config 数：pair 内已跑完的臂不该再估一次，否则总在 pair 中间停机
# （钱花了、配对不完整、analyze 又因不完整而不跑，等于这一 pair 白烧）。
budget_probe() {
	python3 - "$RUN_DIR" <<'PY'
import glob, json, os, sys
run = sys.argv[1]
tok = mx_tok = 0
cost = 0.0
mx_cost = 0.0
unreadable = 0
for p in glob.glob(os.path.join(run, "*", "*", "rep*", "result.json")):
    try:
        r = json.load(open(p))
    except (OSError, ValueError):
        # 残缺 cell（中断 / 写盘被杀）本就会被 --resume 重跑，所以它不计入已花成本；
        # 但它也绝不能在本账里默默消失：低报会让门禁放行超出上限的下一对。
        # 因此计数并作为第 5 列输出（stdout 被调用方按列 read，告警文本由 shell 侧写 stderr）。
        unreadable += 1
        continue
    t = int(r.get("combined_total_tokens") or 0)
    c = float(r.get("combined_cost_usd") or 0)
    tok += t
    cost += c
    mx_tok = max(mx_tok, t)
    mx_cost = max(mx_cost, c)
print(tok, f"{cost:.6f}", mx_tok, f"{mx_cost:.6f}", unreadable)
PY
}

budget_stop() {
	# 返回 0 = 必须停止新增配对。两个上限**各自**用同维度预估，互不代偿：
	# token 便宜但条数多的 run 不应被金额门禁的预估提前掐断，反之亦然。
	# $1 = 本 pair 剩余 cell 数（含当前这个），由调用方按 config 顺序算出。
	[[ -n "$MAX_TOKENS$MAX_COST" ]] || return 1
	local remaining="${1:-${#CFG_ARR[@]}}"
	local probe spent_tokens spent_cost max_cell max_cell_cost unreadable
	# 探针失败 = 不知道已花多少：绝不能退化成「不停止」（那就是无上限烧钱），必须 fail-fast。
	probe=$(budget_probe) || {
		echo "预算门禁无法算出已花成本（budget_probe 失败，RUN_DIR=$RUN_DIR）——拒绝在无账状态下继续" >&2
		exit 2
	}
	read -r spent_tokens spent_cost max_cell max_cell_cost unreadable <<<"$probe"
	# 残缺 result.json 会让已花成本偏低（fail-open 方向），必须至少喊一次：
	# 只因一条中断的 cell 就整轮停机太重（它本就会被 resume 重跑），所以选择「计数 + 告警」而不是 fail-fast。
	if [[ "${unreadable:-0}" -gt 0 && "$BUDGET_PROBE_WARNED" -eq 0 ]]; then
		BUDGET_PROBE_WARNED=1
		echo "[WARN] 预算探针跳过了 ${unreadable} 个无法解析的 result.json：已花成本可能被低估，上限不保证不被突破" >&2
	fi
	if [[ -n "$MAX_TOKENS" ]]; then
		awk -v s="$spent_tokens" -v m="$max_cell" -v n="$remaining" -v c="$MAX_TOKENS" \
			'BEGIN { e = m * n; exit !((e > 0 && s + e > c) || s >= c) }' && return 0
	fi
	if [[ -n "$MAX_COST" ]]; then
		awk -v s="$spent_cost" -v m="$max_cell_cost" -v n="$remaining" -v c="$MAX_COST" \
			'BEGIN { e = m * n; exit !((e > 0 && s + e > c) || s >= c) }' && return 0
	fi
	return 1
}

write_budget_stop() {
	local reason="$1" probe spent_tokens spent_cost _rest
	# 停因文件是停机的**唯一书面证据**（README / 用例 10 的契约）：写不出来就不能编 exit 3。
	probe=$(budget_probe) || {
		echo "停因文件无法生成（budget_probe 失败，RUN_DIR=$RUN_DIR）" >&2
		exit 2
	}
	# 只取前两列（token / 金额）；后三列是给 budget_stop 的预估与残缺计数。
	read -r spent_tokens spent_cost _rest <<<"$probe"
	python3 - "$RUN_DIR" "$reason" "$spent_tokens" "$spent_cost" "$MAX_TOKENS" "$MAX_COST" <<'PY'
import json, os, sys
run, reason, tok, cost, cap_tok, cap_cost = sys.argv[1:7]
payload = {
    "reason": reason,
    "spent_tokens": int(tok),
    "spent_cost_usd": float(cost),
    "max_tokens": int(cap_tok) if cap_tok else None,
    "max_cost_usd": float(cap_cost) if cap_cost else None,
    "note": "停止新增配对；未完成的配对不计入有效样本，结论不能视为达到预定证据要求",
}
with open(os.path.join(run, "budget-stop.json"), "w") as fh:
    json.dump(payload, fh, indent=2)
PY
	[[ -f "$RUN_DIR/budget-stop.json" ]] || {
		echo "停因文件写入失败：$RUN_DIR/budget-stop.json" >&2
		exit 2
	}
}

BUDGET_STOP=0
# 残缺 result.json 的告警只喊一次（每 cell 调一次门禁，否则 run.log 会被刷满）。
BUDGET_PROBE_WARNED=0
# --- pilot（先导门，见 ADR-0057）：每个臂 × 第一个 task × rep0，跑完停下 ---
# manifest 已按全量配置写好，故先导的 cell 之后能被 --resume 复用（resume 是严格配置相等）。
# 只跑「--tasks 的第一个」：pilot 要覆盖的是每个臂的加载 / flag 路径，不是任务维度。
PILOT_TASK="${TASK_ARR[0]}"
FAILED=0
PILOT_CELLS=0
for slug in "${TASK_ARR[@]}"; do
	if [[ -n "$PILOT" && "$slug" != "$PILOT_TASK" ]]; then
		continue
	fi
	for ((rep = 0; rep < REPS; rep++)); do
		# pilot 只跑 rep0
		[[ -n "$PILOT" && "$rep" != 0 ]] && break
		# 同一 rep 内两臂相邻执行；奇数 rep 反转臂顺序，抵消「先跑者占便宜/吃亏」的批次效应
		REP_CFGS=()
		for cfg in "${CFG_ARR[@]}"; do REP_CFGS+=("$cfg"); done
		if ((rep % 2 == 1)) && [[ "${#REP_CFGS[@]}" -gt 1 ]]; then
			REV=()
			for ((i = ${#REP_CFGS[@]} - 1; i >= 0; i--)); do REV+=("${REP_CFGS[i]}"); done
			REP_CFGS=("${REV[@]}")
		fi
		for cfg_pos in "${!REP_CFGS[@]}"; do
			cfg="${REP_CFGS[cfg_pos]}"
			# 本 pair 还没跑的 cell 数（含当前这个）：门禁只预估这些，已跑完的臂不重复估。
			PAIR_REMAINING=$(( ${#REP_CFGS[@]} - cfg_pos ))
			# scoped npm 包名（@scope/pkg 含 /）不能作目录段：/ 转义为 __，analyze.py 才能 glob 到
			CFG_SAFE="${cfg//\//__}"
			CELL="$RUN_DIR/$CFG_SAFE/$slug/rep$rep"
			# 续跑：跳过已完成 cell（result.json 存在且含 reward_binary），中断/残缺的默认重跑
			# 已完成的 cell 不会花钱，所以放在门禁之前跳过。
			if [[ -n "$RESUME" ]] && "$BENCH/progress.py" is_complete "$CELL"; then
				"$BENCH/progress.py" mark "$RUN_DIR" "$cfg" "$slug" "$rep" skipped
				echo "skip (resume 已完成): $slug / $cfg / rep$rep"
				continue
			fi
			if budget_stop "$PAIR_REMAINING"; then
				write_budget_stop "budget-exhausted"
				echo "预算门禁：停止新增配对（$slug / $cfg / rep$rep 未启动）" >&2
				BUDGET_STOP=1
				break 3
			fi
			rm -rf "$CELL"
			"$BENCH/progress.py" mark "$RUN_DIR" "$cfg" "$slug" "$rep" running
			echo "=== cell $slug / $cfg / rep$rep ==="
			PILOT_CELLS=$((PILOT_CELLS + 1))
			if "$BENCH/run-cell.sh" "$BENCH/tasks/$slug" "$cfg" "$rep" "$CELL"; then
				"$BENCH/progress.py" mark "$RUN_DIR" "$cfg" "$slug" "$rep" done
			else
				RC=$?
				"$BENCH/progress.py" mark "$RUN_DIR" "$cfg" "$slug" "$rep" failed "run-cell.sh exit=$RC"
				echo "CELL FAILED: $slug $cfg rep$rep (exit=$RC)" >&2
				FAILED=$((FAILED + 1))
			fi
		done
	done
done

if [[ "$BUDGET_STOP" -eq 1 ]]; then
	# 未启动的 cell 标 skipped（附停因文件）；已完成的 cell 保留 done，不覆盖证据。
	for slug in "${TASK_ARR[@]}"; do
		[[ -n "$PILOT" && "$slug" != "$PILOT_TASK" ]] && continue
		for cfg in "${CFG_ARR[@]}"; do
			CFG_SAFE="${cfg//\//__}"
			for ((rep = 0; rep < REPS; rep++)); do
				[[ -n "$PILOT" && "$rep" != 0 ]] && break
				CELL="$RUN_DIR/$CFG_SAFE/$slug/rep$rep"
				"$BENCH/progress.py" is_complete "$CELL" && continue
				"$BENCH/progress.py" mark "$RUN_DIR" "$cfg" "$slug" "$rep" skipped
			done
		done
	done
	echo ""
	echo "预算门禁触发：未跑完预定矩阵，结论不可视为达到证据要求（见 budget-stop.json）。" >&2
	echo "RUN_ID=$RUN_ID (budget stop)"
	exit 3
fi

if [[ -n "$PILOT" ]]; then
	# pilot 不跑 analyze：半量数据上的 delta / 翻转结论会误导插件去留决策（ADR-0057）。
	# pilot 只回答「每个臂能不能跑通」。
	echo ""
	if [[ "$FAILED" -gt 0 ]]; then
		echo "pilot 完成但 $FAILED 个 cell 失败——先修再跑全量。" >&2
		echo "RUN_ID=$RUN_ID (pilot failed=$FAILED)" >&2
		exit 1
	fi
	_HOME_ARG=""
	[[ -n "$BENCH_HOME" ]] && _HOME_ARG=" --home $BENCH_HOME"
	# 预算上限也是 manifest 里的严格配置项（下方 --resume 校验），漏拼 = 打印出的续跑命令必失败。
	_BUDGET_ARG=""
	[[ -n "$MAX_TOKENS" ]] && _BUDGET_ARG="$_BUDGET_ARG --max-tokens $MAX_TOKENS"
	[[ -n "$MAX_COST" ]] && _BUDGET_ARG="$_BUDGET_ARG --max-cost-usd $MAX_COST"
	echo "pilot 通过：$((PILOT_CELLS)) 个 cell（每个臂 × $PILOT_TASK × rep0），未跑 analyze。"
	echo "确认无误后继续全量（先导已跑的 cell 会被 --resume 复用，不重烧）："
	echo "  bash bench/run-matrix.sh --tasks $TASKS --configs $CONFIGS --reps $REPS --model $MODEL --thinking $THINKING${_HOME_ARG}${_BUDGET_ARG} --resume $RUN_ID"
	echo "RUN_ID=$RUN_ID (pilot done)"
	exit 0
fi

python3 "$BENCH/analyze.py" "$RUN_DIR" || {
	echo "analyze failed: $RUN_DIR" >&2
	exit 1
}
if [[ "$FAILED" -gt 0 ]]; then
	# 一次真实评测烧钱且耗时，若 cell 全灭/部分失败，跑 analyze 留档后必须以非零退出暴露健康信号，
	# 不能假绿成"run complete"（空/残缺数据上的分析结论会误导插件去留决策）。
	echo "run finished with $FAILED failed cell(s): $RUN_DIR" >&2
	echo "RUN_ID=$RUN_ID (failed=$FAILED)"
	exit 1
fi
echo "run complete: $RUN_DIR"
echo "RUN_ID=$RUN_ID (done)"
