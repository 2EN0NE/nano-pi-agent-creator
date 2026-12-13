#!/usr/bin/env python3
"""Paired analysis for the nano plugin benchmark.

Reads results/<run_id>/<config>/<task>/rep<N>/result.json and reports
per-config aggregates and paired marginal-value deltas (none vs plugin-*).
Plugin cells carry a `plugin_triggered` flag; only pairs whose plugin arm is
`True` enter the marginal-value delta. `False` (declared trigger, never fired)
and `None` (arm declares no trigger criterion at all — undeterminable) are
counted and reported separately, and a run whose pairs are all undetermined is
marked `invalid-undetermined-triggered` rather than "no difference".
"""

from __future__ import annotations

import glob
import json
import math
import os
import statistics
import sys

BASELINE_CONFIG = "none"

# 题单分区（T17 第 4 项）：先导题与留出题必须分开登记，先导结果不进正式统计。
# 缺 `split` 的任务一律记为 `unclassified`——**不是**默认 holding，也不是默认 pilot：
# 静默归类会让「这批数据能不能当正式证据」变成无法回答的问题。
SPLIT_PILOT = "pilot"
SPLIT_HOLDOUT = "holdout"
SPLIT_UNCLASSIFIED = "unclassified"


def load_splits(tasks_dir):
    """读 `<tasks_dir>/<task>/task.json` 的 `split` 字段。"""
    splits = {}
    for task_json in glob.glob(os.path.join(tasks_dir, "*", "task.json")):
        task = os.path.basename(os.path.dirname(task_json))
        try:
            with open(task_json) as fh:
                raw = json.load(fh).get("split")
        except (OSError, json.JSONDecodeError):
            raw = None
        splits[task] = raw if raw in (SPLIT_PILOT, SPLIT_HOLDOUT) else SPLIT_UNCLASSIFIED
    return splits


def split_of(task, splits):
    return splits.get(task, SPLIT_UNCLASSIFIED)


def load_json(path):
    """Read a cell's result.json. Fast-fail: never silently return {}.

    截断/损坏的文件若被当作「未解决」数据点，会把一次验证超时/写盘崩溃静默统计成
    「插件无效」，正是统计口径的反面（ADR-0089）。因此解析失败带上下文重新抛出，
    由调用方（main，CLI 边界）把坏 cell 单列 error_cells 计数。
    """
    try:
        with open(path) as fh:
            return json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"unreadable or corrupt result.json: {path}: {exc}") from exc


def exact_mcnemar(a, b):
    n = a + b
    if n == 0:
        return 1.0
    k = min(a, b)
    tail = sum(math.comb(n, i) for i in range(k + 1)) / (2**n)
    return min(1.0, 2 * tail)


def median(rows, key):
    vals = [r.get(key) for r in rows if r.get(key) is not None]
    return statistics.median(vals) if vals else None


def mean(rows, key):
    vals = [r.get(key) for r in rows if r.get(key) is not None]
    return round(statistics.mean(vals), 4) if vals else None


def _trigger_stats(rows):
    """触发比例与发起方分布（T02 第 2 项 / T18 第 4 项的报告口径）。

    注意命名：`triggered`（上方）= **插件有没有生效**（`plugin_triggered`）；
    这里统计的是**压缩有没有发生**（`trigger_status`）。两者不是一回事——
    插件可能生效但没到压缩阈值，压缩也可能由宿主发起。
    分母只算**可判定**的 cell：把 `unknown` 塞进分母会让"没配口径"看起来像"没触发"。
    """
    triggered = sum(1 for r in rows if r.get("trigger_status") == "triggered")
    not_triggered = sum(1 for r in rows if r.get("trigger_status") == "not-triggered")
    unknown = sum(1 for r in rows if r.get("trigger_status") == "unknown")
    judged = triggered + not_triggered
    initiators = {}
    for r in rows:
        for name, count in ((r.get("compaction_decisions") or {}).get("byInitiator") or {}).items():
            initiators[name] = initiators.get(name, 0) + count
    return {
        "compaction_triggered": triggered,
        "compaction_not_triggered": not_triggered,
        "compaction_trigger_unknown": unknown,
        "compaction_trigger_ratio": round(triggered / judged, 4) if judged else None,
        "compaction_initiators": initiators,
    }


def _recompute_crossed(row, window_override, percent_override):
    """用给定窗口重算「峰值是否跨阈」；缺峰值或缺窗口时返回 None（不可判定，不是"没跨"）。

    为什么需要重算：`peak_threshold_crossed` 是 cell 当时按 `BENCH_CONTEXT_WINDOW` 写死的，
    而那个值可能是**人手传错的窗口**（实测把 1M 窗口的模型按 128k 算，得出 296.8% 的荒谬值，
    却被当成"跨阈证据"）。窗口属于口径，必须能事后用正确值复核。
    """
    if percent_override is None:
        # 没有目标百分比就无法重算，只能沿用 cell 当时记录的判定（可能是 None = 不可判定）
        return row.get("peak_threshold_crossed")
    peak = row.get("peak_context_tokens")
    window = window_override if window_override is not None else row.get("context_window")
    if window is None or peak is None:
        return None
    return peak / window * 100 >= percent_override


def _process_stats(rows, window_override=None, percent_override=None):
    """重读率与峰值上下文（ADR-0155 D3 / T02）。缺失一律 None，不填 0。"""
    rereads = [r["reread_rate"] for r in rows if r.get("reread_rate") is not None]
    peaks = []
    crossed = 0
    for row in rows:
        peak = row.get("peak_context_tokens")
        window = window_override if window_override is not None else row.get("context_window")
        if peak is not None and window:
            peaks.append(peak / window * 100)
        elif row.get("peak_context_percent") is not None:
            # 老 cell 只有百分比（没有窗口字段）：只能用原值，并在报告里标明来源
            peaks.append(row["peak_context_percent"])
        if _recompute_crossed(row, window_override, percent_override) is True:
            crossed += 1
    return {
        "mean_reread_rate": round(statistics.mean(rereads), 4) if rereads else None,
        "max_peak_context_percent": round(max(peaks), 1) if peaks else None,
        "cells_crossed_peak_threshold": crossed,
        "context_window_source": (
            "override" if window_override is not None else "recorded"
        ),
    }


def summarize(rows, window_override=None, percent_override=None):
    solved = sum(1 for r in rows if r.get("reward_binary") == 1)
    partials = [
        r["reward_partial"] for r in rows if r.get("reward_partial") is not None
    ]
    triggered = [r for r in rows if r.get("plugin_triggered") == True]  # noqa: E712 — json 解析产物为真 bool，== 语义与 is 等价
    untriggered = [r for r in rows if r.get("plugin_triggered") == False]  # noqa: E712
    return {
        "n": len(rows),
        "solves": solved,
        "mean_partial": round(statistics.mean(partials), 4) if partials else None,
        "median_tokens": median(rows, "combined_total_tokens"),
        "median_cost": median(rows, "combined_cost_usd"),
        "median_wall_s": median(rows, "agent_wall_s"),
        "median_turns": median(rows, "turns"),
        "median_tool_calls": median(rows, "tool_calls"),
        "triggered": len(triggered),
        "untriggered": len(untriggered),
        **_trigger_stats(rows),
        **_process_stats(rows, window_override, percent_override),
    }


def collect(run_dir):
    cells = []
    for result in glob.glob(os.path.join(run_dir, "*", "*", "rep*", "result.json")):
        cell = os.path.dirname(result)
        rel = os.path.relpath(cell, run_dir)
        config, task, rep = rel.split(os.sep)
        cells.append(
            {
                "config": config,
                "task": task,
                "rep": rep,
                "path": cell,
            }
        )
    return cells


def evidence_class_of(run_dir):
    """`implementation`（mock / 未知模型）或 `effect`（真实模型）。

    mock 结果只能证明"链路通、口径算得出来"，不能证明"插件有收益"。
    把它标成 effect 是本项目最容易犯的自欺，所以由模型名机械判定。
    """
    manifest_path = os.path.join(run_dir, "manifest.json")
    try:
        with open(manifest_path) as fh:
            model = str(json.load(fh).get("model") or "")
    except (OSError, json.JSONDecodeError):
        return "implementation"
    if not model or "mock" in model.lower():
        return "implementation"
    return "effect"



def _flag_value(argv, name, cast):
    """读 `--name value`；缺失返回 None。非法值直接报错，不静默退回默认。"""
    if name not in argv:
        return None
    idx = argv.index(name)
    if idx + 1 >= len(argv):
        sys.stderr.write(f"{name} 需要一个值\n")
        sys.exit(2)
    try:
        return cast(argv[idx + 1])
    except (TypeError, ValueError):
        sys.stderr.write(f"{name} 的值非法：{argv[idx + 1]!r}\n")
        sys.exit(2)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = {a for a in sys.argv[1:] if a.startswith("--")}
    run_dir = args[0]
    include_pilot = "--include-pilot" in flags
    window_override = _flag_value(sys.argv[1:], "--context-window", int)
    percent_override = _flag_value(sys.argv[1:], "--peak-percent", float)
    tasks_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tasks")
    splits = load_splits(tasks_dir)
    rows = []
    error_cells = []
    for cell in collect(run_dir):
        result_path = os.path.join(cell["path"], "result.json")
        try:
            res = load_json(result_path)
        except ValueError as exc:
            error_cells.append({**cell, "reason": str(exc)})
            continue
        if "reward_binary" not in res:
            # verify.sh 未跑完/崩溃（被看门狗 TERM 等）的 cell：valid JSON 但无 reward。
            # 计入 error_cells，不当作「未解决」混入配对翻转统计。
            error_cells.append(
                {
                    **cell,
                    "reason": "missing reward_binary (verify.sh 未完成或崩溃)",
                }
            )
            continue
        rows.append({**cell, **res, "split": split_of(cell["task"], splits)})
    # 分区口径：
    # - `pilot`：**一定**排除（先导样本不能当效果证据），除非显式 --include-pilot；
    # - `unclassified`：计入但**大声告警**——「没登记」不等于「在留出集里」，
    #   也不能因为没登记就把历史 run 全判空（那会让机制上线即毁掉既有证据）。
    split_counts = {}
    for r in rows:
        split_counts[r["split"]] = split_counts.get(r["split"], 0) + 1
    pilot_rows = [r for r in rows if r["split"] == SPLIT_PILOT]
    unclassified_rows = [r for r in rows if r["split"] == SPLIT_UNCLASSIFIED]
    if pilot_rows and not include_pilot:
        sys.stderr.write(
            f"[INFO] {len(pilot_rows)} 个 cell 属于先导集（pilot），已排除在正式统计外；"
            "要连先导一起看请加 --include-pilot（结论会标 contains_pilot）\n"
        )
        rows = [r for r in rows if r["split"] != SPLIT_PILOT]
    if unclassified_rows:
        sys.stderr.write(
            f"[WARN] {len(unclassified_rows)} 个 cell 的任务没有在 task.json 里声明 split"
            "（{pilot/holdout}），按未分区计入：它们**不能**被声称为留出集证据\n"
        )
    configs = sorted({r["config"] for r in rows})
    summary = {
        "run_dir": run_dir,
        # 证据等级（T17 第 3 项）：mock 模型跑出来的是**实现验收**，永远不是效果证据。
        # 判据用 manifest 里的 model 字段，不靠人写——靠人写的东西迟早会被写错。
        "evidence_class": evidence_class_of(run_dir),
        "split_counts": split_counts,
        "main_stats_scope": "all" if include_pilot else "holdout+unclassified",
        "contains_pilot": bool(pilot_rows) and include_pilot,
        "per_config": {},
        "per_task": {},
    }

    for cfg in configs:
        summary["per_config"][cfg] = summarize(
            [r for r in rows if r["config"] == cfg], window_override, percent_override
        )
    for task in sorted({r["task"] for r in rows}):
        summary["per_task"][task] = {
            cfg: summarize(
                [r for r in rows if r["task"] == task and r["config"] == cfg],
                window_override,
                percent_override,
            )
            for cfg in configs
            if any(r["task"] == task and r["config"] == cfg for r in rows)
        }
    # 「至少一个任务族峰值跨过阈值」的可断言结论（T02）：
    # 给出列表而不是只给计数——报告要能点名是哪一族，断言也能直接查非空。
    crossed_tasks = sorted(
        {
            r["task"]
            for r in rows
            if _recompute_crossed(r, window_override, percent_override) is True
        }
    )
    summary["peak_threshold"] = {
        "percent": percent_override,
        "window_override": window_override,
        "tasks_crossed": crossed_tasks,
        "any_task_crossed": bool(crossed_tasks),
    }

    if error_cells:
        summary["error_cells"] = error_cells
        sys.stderr.write(
            f"WARNING: {len(error_cells)} corrupt/incomplete cell(s) excluded from "
            f"stats (listed in summary['error_cells']):\n"
        )
        for e in error_cells:
            sys.stderr.write(
                f"  - {e['config']}/{e['task']}/{e['rep']}: {e['reason']}\n"
            )

    # 配对边际价值：none vs 每个 plugin-* config
    pairs = {}
    for r in rows:
        pairs.setdefault((r["task"], r["rep"]), {})[r["config"]] = r

    if BASELINE_CONFIG in configs:
        others = [c for c in configs if c != BASELINE_CONFIG]
        for other in others:
            # 触发口径：只有 plugin_triggered 明确为 True 的 pair 才计入边际价值。
            # - False = 声明了触发口径但没触发 → 没被测到，排除；
            # - None  = 该臂没有触发口径（既无 triggerTools 也无 triggerMarker）→ 无法判断，
            #   同样**不能**当「已触发」纳入（ADR-0057：臂必须可判定），单列计数。
            paired = [
                (pv[BASELINE_CONFIG], pv[other])
                for pv in pairs.values()
                if BASELINE_CONFIG in pv and other in pv
            ]
            triggered_pairs = [
                (a, b) for a, b in paired if b.get("plugin_triggered") is True
            ]
            undetermined_pairs = [
                (a, b) for a, b in paired if b.get("plugin_triggered") is None
            ]
            left_only = sum(
                1
                for a, b in triggered_pairs
                if a.get("reward_binary") == 1 and b.get("reward_binary") != 1
            )
            right_only = sum(
                1
                for a, b in triggered_pairs
                if a.get("reward_binary") != 1 and b.get("reward_binary") == 1
            )
            tok_delta = [
                b["combined_total_tokens"] - a["combined_total_tokens"]
                for a, b in triggered_pairs
                if a.get("combined_total_tokens") is not None
                and b.get("combined_total_tokens") is not None
            ]
            cost_delta = [
                b["combined_cost_usd"] - a["combined_cost_usd"]
                for a, b in triggered_pairs
                if a.get("combined_cost_usd") is not None
                and b.get("combined_cost_usd") is not None
            ]
            # 触发率为 0 时**不能**判「无差异」——没触发就没被测到，只能判实验无效。
            # 但已经有触发对时仍要给结论：混样（部分 cell 来自旧版无触发口径的 result.json）
            # 只影响被排除的那几对，不能把整臂已有的证据一并丢掉。
            if paired and not triggered_pairs:
                if undetermined_pairs:
                    # 该臂没有可判定的触发口径：不是「无差异」，是「测不了」
                    verdict = "invalid-undetermined-triggered"
                    sys.stderr.write(
                        f"[WARN] {other}: {len(undetermined_pairs)} 对配对的 plugin_triggered 为 null"
                        "（该臂没有 triggerTools/triggerMarker），无法判定是否触发；"
                        "该臂结论不可用，请在 bench/arms.json 补一个触发口径\n"
                    )
                else:
                    verdict = "invalid-no-triggered-samples"
                    sys.stderr.write(
                        f"[WARN] {other}: {len(paired)} 对配对样本全部未触发插件，"
                        "本次比较判无效（不是无差异）\n"
                    )
            elif paired:
                if undetermined_pairs:
                    sys.stderr.write(
                        f"[WARN] {other}: {len(undetermined_pairs)} 对配对的 plugin_triggered 为 null，"
                        f"已从 delta 排除；其余 {len(triggered_pairs)} 对正常计入\n"
                    )
                verdict = "comparable"
            else:
                verdict = "no-pairs"

            summary[f"paired_none_vs_{other}"] = {
                "verdict": verdict,
                "n_pairs": len(triggered_pairs),
                "n_untriggered_excluded": len(paired)
                - len(triggered_pairs)
                - len(undetermined_pairs),
                "n_undetermined_excluded": len(undetermined_pairs),
                "solve_flips_left_only": left_only,
                "solve_flips_right_only": right_only,
                "mcnemar_p": round(exact_mcnemar(left_only, right_only), 4),
                "median_token_delta": statistics.median(tok_delta)
                if tok_delta
                else None,
                "mean_token_delta": mean(
                    [{"combined_total_tokens": d} for d in tok_delta],
                    "combined_total_tokens",
                )
                if tok_delta
                else None,
                "median_cost_delta": statistics.median(cost_delta)
                if cost_delta
                else None,
            }

    out_path = os.path.join(run_dir, "analysis-summary.json")
    try:
        with open(out_path, "w") as fh:
            json.dump(summary, fh, indent=2)
    except OSError as exc:
        sys.stderr.write(f"failed to write {out_path}: {exc}\n")
        sys.exit(1)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
