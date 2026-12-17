#!/usr/bin/env python3
"""从一个 cell 的 session jsonl 提取指标并写 result.json。

原为 run-cell.sh 的内联 heredoc，抽成独立 module 以便单元测试（见 ADR-0057 后果）。

用法：
  TRIGGER_TOOLS=<逗号分隔> python3 bench/metrics.py <cell-dir> <wall-seconds>

环境变量：
  TRIGGER_TOOLS   该 config 臂声明的触发工具名；空/未设 → plugin_triggered 记 null（无法判定）
  TRIGGER_MARKERS 无工具触发的插件用「提示标记」探针（逗号分隔）：只认 `role: "system"` 的
                  消息里出现任一标记（工具结果/用户消息里的同名字面量不算触发）
  BENCH_MODEL     模型标识（原样写入 result.json）
  BENCH_THINKING  思考级别（原样写入，默认 low）

输出：<cell-dir>/result.json
"""

from __future__ import annotations

import glob
import json
import os
import sys

TOKEN_KEYS = ("input", "output", "cacheRead", "cacheWrite", "totalTokens")
PATCH_REL = os.path.join("artifacts", "model.patch")


def _as_int(value):
    """usage 字段容错读取：非数字（None / 字符串 / 非法值）一律当 0。"""
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _as_float(value):
    """同 _as_int，用于成本等浮点字段。"""
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _read_lines(path):
    """读取 session 文件的全部行；仅吞「glob 之后文件被清理」这一竞态。

    FileNotFoundError 是声明过的正常竞态（cell 清理与提取并发）。其余 OSError
    （权限、EIO、目录等）必须向上传播——静默返回空列表会让 cell 写出
    turns=0 / tokens=0 的假指标（ADR-0089 要消灭的假信号）。
    """
    try:
        with open(path, errors="replace") as fh:
            return fh.readlines()
    except FileNotFoundError:
        return []


def _add_usage(totals, usage):
    """把一条 usage 累加进 totals，返回其成本。

    口径对齐 pi 的 `getSessionStats()`：assistant 消息、toolResult 消息、
    compaction / branch_summary 条目与 `usage` 条目**各自只计一次**；
    漏掉后三类会让「压缩摘要」「扩展记账」等旁路支出变成隐形的零成本。
    """
    if not isinstance(usage, dict):
        return 0.0
    for key in TOKEN_KEYS:
        totals[key] += _as_int(usage.get(key))
    cost_obj = usage.get("cost")
    if isinstance(cost_obj, dict):
        return _as_float(cost_obj.get("total"))
    return 0.0


def scan_sessions(cell_dir, trigger_tools, trigger_markers=(), trigger_compaction=False, extra=None):
    """扫描 <cell>/session/*.jsonl，汇总轮次 / 工具调用 / token / 成本 / 是否触发。

    损坏的 JSONL 行跳过——session 写入被中断（看门狗 TERM 等）是正常情况，
    不该让整个 cell 的指标提取失败。

    `extra`：可选 dict，回填过程量（重复读取率、压缩次数、峰值上下文）。
    用回填而不是加长返回元组：调用点已有 5 个返回值，再加会让解包顺序成为新的出错点。
    """
    turns = 0
    tool_calls = 0
    # 声明了工具或标记任一种触发口径时，才进入「可判定」状态；都没声明 → null（无法判断）
    determinate = bool(trigger_tools or trigger_markers or trigger_compaction)
    triggered = False if determinate else None
    totals = dict.fromkeys(TOKEN_KEYS, 0)
    cost = 0.0
    seen_reads = set()
    read_calls = 0
    reread_calls = 0
    compaction_count = 0
    peak_context_tokens = 0
    for path in glob.glob(os.path.join(cell_dir, "session", "*.jsonl")):
        for line in _read_lines(path):
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            # 标记只认 system 消息：原始行里的出现可能来自工具结果（例如仓库测试
            # 打印了标记字面量），那会把「插件没运行」误判成已触发。
            if (
                not triggered
                and trigger_markers
                and (rec.get("message") or {}).get("role") == "system"
                and any(m in line for m in trigger_markers)
            ):
                triggered = True
            entry_type = rec.get("type")
            if entry_type == "usage":
                cost += _add_usage(totals, rec.get("usage"))
                continue
            if entry_type in ("compaction", "branch_summary"):
                cost += _add_usage(totals, rec.get("usage"))
                if entry_type == "compaction":
                    compaction_count += 1
                    # 压缩发生前的上下文量：这是「峰值上下文」最可靠的一处证据
                    # （压缩条目自带 tokensBefore，不依赖 usage 字段的口径假设）。
                    before = _as_int(rec.get("tokensBefore"))
                    if before > peak_context_tokens:
                        peak_context_tokens = before
                # 压缩类臂（策略压缩插件）没有工具/标记口径：真的压过一次才算触发。
                if entry_type == "compaction" and trigger_compaction:
                    triggered = True
                continue
            msg = rec.get("message") or {}
            role = msg.get("role")
            if role not in ("assistant", "toolResult"):
                continue
            # toolResult 的 usage 来自 ctx.executeTool() 记账（pi 同样计入）；
            # 它不是 agent 轮次，不计 turns / tool_calls。
            cost += _add_usage(totals, msg.get("usage"))
            if role != "assistant":
                continue
            turns += 1
            # 每次请求的上下文规模 ≈ 输入 + 缓存读 + 缓存写（provider 报告的口径）。
            # 用于「峰值上下文是否跨过阈值」的判定，缺字段时按已有部分累加。
            usage_obj = msg.get("usage") or {}
            context_now = (
                _as_int(usage_obj.get("input"))
                + _as_int(usage_obj.get("cacheRead"))
                + _as_int(usage_obj.get("cacheWrite"))
            )
            if context_now > peak_context_tokens:
                peak_context_tokens = context_now
            for item in msg.get("content") or []:
                if not isinstance(item, dict) or item.get("type") != "toolCall":
                    continue
                tool_calls += 1
                name = str(item.get("name") or "")
                if trigger_tools and name in trigger_tools:
                    triggered = True
                if name == "read":
                    read_calls += 1
                    args = item.get("arguments") or item.get("args") or {}
                    path = args.get("path") if isinstance(args, dict) else None
                    if isinstance(path, str) and path:
                        # 口径（ADR-0155 D3）：分子 = 同一 run 内同一路径第 2 次及以后的 read；
                        # 分母 = 该 run 全部 read；不跨 run、不做会话内去重。
                        if path in seen_reads:
                            reread_calls += 1
                        else:
                            seen_reads.add(path)
    if extra is not None:
        extra.update(
            read_calls=read_calls,
            reread_calls=reread_calls,
            reread_rate=(reread_calls / read_calls) if read_calls else None,
            compaction_count=compaction_count,
            peak_context_tokens=peak_context_tokens,
        )
    return turns, tool_calls, totals, cost, triggered


def _peak_crossed(peak, window, percent_raw):
    """峰值上下文是否跨过目标百分比；缺任一侧输入 → None（无法判定）。"""
    try:
        target = float(percent_raw) if percent_raw else None
    except (TypeError, ValueError):
        target = None
    if target is None or not window or peak <= 0:
        return None
    return peak / window * 100 >= target


DECISION_REL = os.path.join(
    "workdir", ".pi", "extensions-data", "custom-compaction", "decisions"
)

# 决策记录的发起方 → 归因档（ADR-0110 D7 的词表）
INITIATOR_BUCKET = {"policy": "policy", "pi-threshold": "host", "pi-overflow": "host", "manual": "manual"}


def scan_compaction_decisions(cell_dir, home_dir=None):
    """读本 cell 里的压缩决策记录，按发起方计数。

    为什么单独读它而不是从 session 推断：压缩条目只记「压过了」，
    不记是**策略**发起的还是**宿主**阈值发起的。把宿主触发记成插件发起，
    会让「插件没起作用」看起来像「插件起作用了」——这是本文件最贵的一类假信号。
    """
    counts = {"policy": 0, "host": 0, "manual": 0, "unknown": 0}
    total = 0
    compacts = 0
    dirs = [os.path.join(cell_dir, DECISION_REL)]
    # cell 隔离 HOME（run-cell 现在每个 cell 都给一个）优先，其次调用方给的 BENCH_HOME。
    # 两个落点都认，避免「配置注入后用隔离 HOME」时记录读不到。
    for base in (home_dir, os.environ.get("BENCH_HOME")):
        if base:
            dirs.append(
                os.path.join(base, ".pi", "agent", "extensions-data", "custom-compaction", "decisions")
            )
    for directory in dirs:
        for path in glob.glob(os.path.join(directory, "*.jsonl")):
            for line in _read_lines(path):
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                total += 1
                bucket = INITIATOR_BUCKET.get(rec.get("initiator"), "unknown")
                counts[bucket] += 1
                if rec.get("decision") == "compact":
                    compacts += 1
    return {"total": total, "compacts": compacts, "byInitiator": counts}



def scan_router_decisions(cell_dir, home_dir=None):
    """读本 cell 的路由决策记录（票 12 / ADR-0172），复算派发分布。

    `/model-router` 的 `plugin_triggered` 在 print 模式下是 `not-triggered`（状态栏不渲染），
    所以「这个臂到底有没有真的路由」不能用触发标记判断——必须看决策 jsonl：
      · kind=dispatch        真派发过（带 tier / model）
      · kind=paused-by-preset 被 preset 接管（未派发）
    """
    kinds = {}
    dispatches_by_model = {}
    dispatches_by_tier = {}
    total = 0
    dirs = []
    for base in (home_dir, os.environ.get("BENCH_HOME"), os.environ.get("BENCH_HOME_ARM")):
        if base:
            dirs.append(
                os.path.join(
                    base, ".pi", "agent", "extensions-data", "pi-model-router", "runtime", "decisions"
                )
            )
    seen = set()
    for directory in dirs:
        if directory in seen:
            continue
        seen.add(directory)
        for path in glob.glob(os.path.join(directory, "*.jsonl")):
            for line in _read_lines(path):
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                total += 1
                kind = str(rec.get("kind") or "unknown")
                kinds[kind] = kinds.get(kind, 0) + 1
                if kind == "dispatch":
                    model = str(rec.get("model") or "unknown")
                    tier = str(rec.get("tier") or "unknown")
                    dispatches_by_model[model] = dispatches_by_model.get(model, 0) + 1
                    dispatches_by_tier[tier] = dispatches_by_tier.get(tier, 0) + 1
    return {
        "total": total,
        "dispatches": kinds.get("dispatch", 0),
        "byKind": kinds,
        "byModel": dispatches_by_model,
        "byTier": dispatches_by_tier,
    }


def build_result(cell_dir, wall_s, model, thinking, trigger_tools, trigger_markers=(), trigger_compaction=False):
    """组装 result.json 的字典。成本口径 = provider 报告的 usage.cost.total 累加，不 hardcode 费率。"""
    extra = {}
    turns, tool_calls, totals, cost, triggered = scan_sessions(
        cell_dir, trigger_tools, trigger_markers, trigger_compaction, extra
    )
    # 触发口径的第三种状态必须显式：null = 无法判定（没声明触发口径），
    # 与「声明了但没触发」在报告里不能长得一样。
    trigger_status = "unknown" if triggered is None else ("triggered" if triggered else "not-triggered")
    window = _as_int(os.environ.get("BENCH_CONTEXT_WINDOW"))
    peak = extra.get("peak_context_tokens") or 0
    patch_path = os.path.join(cell_dir, PATCH_REL)
    home_dir = os.environ.get("BENCH_HOME_ARM")
    return {
        "model": model,
        "thinking_level": thinking,
        "combined_total_tokens": totals["totalTokens"],
        "tokens_fresh_input": totals["input"] + totals["cacheWrite"],
        "tokens_cached_input": totals["cacheRead"],
        "tokens_output": totals["output"],
        "combined_cost_usd": round(cost, 6),
        "agent_wall_s": wall_s,
        "turns": turns,
        "tool_calls": tool_calls,
        "patch_bytes": os.path.getsize(patch_path) if os.path.exists(patch_path) else 0,
        "plugin_triggered": triggered,
        "trigger_status": trigger_status,
        # 过程内观测量（ADR-0155 D3）：压缩的主要代价是重读，只报省下的 token 会把它藏起来。
        "read_calls": extra.get("read_calls", 0),
        "reread_calls": extra.get("reread_calls", 0),
        "reread_rate": extra.get("reread_rate"),
        "compaction_count": extra.get("compaction_count", 0),
        # 峰值上下文：判断「这个任务族到底有没有跨过阈值」的唯一依据。
        # 没跨过的 cell 必须能被读成「未触发」，而不是并进已压缩的统计。
        "peak_context_tokens": peak,
        # 分母必须落盘：只写百分比、不写按哪个窗口算的，事后没人能复核这个数对不对。
        # 实测踩过：手工传 BENCH_CONTEXT_WINDOW=128000 给一个真实窗口 1M 的模型，
        # 得 296.8%（>100% 的荒谬值），却被当成「跨阈」证据。
        "context_window": window,
        "peak_context_percent": (round(peak / window * 100, 1) if window else None),
        # 「这个任务族到底有没有跨过阈值」的显式结论（T02）。
        # 只有同时给了窗口与目标百分比才判定；否则 None = 无法判定，
        # 不能让「没跨过」与「没配置」在报告里长得一样。
        "peak_threshold_crossed": _peak_crossed(peak, window, os.environ.get("BENCH_PEAK_PERCENT")),
        "compaction_decisions": scan_compaction_decisions(cell_dir, home_dir=home_dir),
        "router_decisions": scan_router_decisions(cell_dir, home_dir=home_dir),
    }


def main(argv):
    if len(argv) != 3:
        sys.stderr.write(
            "用法：TRIGGER_TOOLS=<a,b> metrics.py <cell-dir> <wall-seconds>\n"
        )
        return 2
    cell_dir = argv[1]
    try:
        wall_s = float(argv[2])
    except ValueError:
        sys.stderr.write(f"wall-seconds 必须是数字，got: {argv[2]!r}\n")
        return 2
    trigger_tools = [t for t in (os.environ.get("TRIGGER_TOOLS") or "").split(",") if t]
    trigger_markers = [m for m in (os.environ.get("TRIGGER_MARKERS") or "").split(",") if m]
    trigger_compaction = (os.environ.get("TRIGGER_COMPACTION") or "") == "1"
    result = build_result(
        cell_dir,
        wall_s,
        os.environ.get("BENCH_MODEL", ""),
        os.environ.get("BENCH_THINKING", "low"),
        trigger_tools,
        trigger_markers,
        trigger_compaction,
    )
    out_path = os.path.join(cell_dir, "result.json")
    try:
        with open(out_path, "w") as fh:
            json.dump(result, fh, indent=2)
    except OSError as exc:
        sys.stderr.write(f"failed to write {out_path}: {exc}\n")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
