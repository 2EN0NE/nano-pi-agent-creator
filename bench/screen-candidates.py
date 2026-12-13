#!/usr/bin/env python3
"""零成本筛查：从历史 bench 结果里找「基线稳定失败」的候选题面，并估预算上界。

T19 的零成本阶段要求先回答两件事，**再决定要不要花钱**：

1. 有没有题面是「基线稳定失败」的？——没有就一定不会有「强模型稳定通过」的对照空间，
   结论直接写「证据不足」，不启动付费对照。
2. 真要跑，预算与耗时上界是多少？——用历史 cell 的实测 cost / wall 外推，
   不用拍脑袋的单价。

口径（避免自我欺骗）：
- **只用真实运行产出的 `result.json`**，不读日志猜测；
- `reward_binary` 缺失（null）的 cell **不计入分母**——它既不算通过也不算失败；
- 默认只看**基线臂**（`none`）；传 `--arm` 可换臂，但「基线稳定失败」的语义只在 none 上成立；
- 稳定失败的判据是「n ≥ min-n 且 fail 率 ≥ min-fail-rate」，两个阈值都可调，
  默认 `min-n=4 / min-fail-rate=1.0`（4 次全败才算稳定）——宽松阈值的候选只能标 `weak`。

用法：
    python3 bench/screen-candidates.py                 # 打印筛查表 + 预算估计
    python3 bench/screen-candidates.py --json          # 机器可读
    python3 bench/screen-candidates.py --pairs 7 --tasks 2   # 改预算外推参数
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import statistics
import sys
from collections.abc import Callable

BENCH_DIR = os.path.dirname(os.path.abspath(__file__))


def collect_cells(results_glob: str) -> list[dict]:
    """读所有 cell 的 result.json，返回扁平记录（跳过 verify-out 镜像目录）。"""
    cells: list[dict] = []
    for path in sorted(glob.glob(results_glob)):
        if "verify-out" in path:
            continue
        parts = path.split(os.sep)
        # .../results/run-<ts>/<arm>/<task>/rep<N>/result.json
        if len(parts) < 5:
            continue
        task = parts[-3]
        arm = parts[-4]
        rep = parts[-2]
        try:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, json.JSONDecodeError):
            continue
        cells.append(
            {
                "path": path,
                "arm": arm,
                "task": task,
                "rep": rep,
                "reward": data.get("reward_binary"),
                "cost": data.get("combined_cost_usd"),
                "tokens": data.get("combined_total_tokens"),
                "wall": data.get("agent_wall_s"),
            }
        )
    return cells


def reward_distribution(
    cells: list[dict], arm: str, min_n: int, min_fail_rate: float
) -> list[dict]:
    """按任务聚合 reward 分布，标出「稳定失败」候选与其强度。"""
    grouped: dict[str, list] = {}
    for cell in cells:
        if cell["arm"] != arm:
            continue
        grouped.setdefault(cell["task"], []).append(cell["reward"])

    out: list[dict] = []
    for task in sorted(grouped):
        rewards = [r for r in grouped[task] if r is not None]
        n = len(rewards)
        if n == 0:
            # 全部 cell 的 reward 都缺失：显式标 unknown，不并入分布
            out.append({"task": task, "n": 0, "pass": 0, "fail": 0, "rate": None, "grade": "unknown"})
            continue
        passed = sum(1 for r in rewards if r == 1)
        failed = n - passed
        fail_rate = failed / n
        if n >= min_n and fail_rate >= min_fail_rate:
            grade = "stable-fail"
        elif n >= min_n and fail_rate >= 0.5:
            grade = "weak-fail"
        elif n >= min_n and fail_rate <= 0.0:
            grade = "stable-pass"
        else:
            grade = "insufficient-n" if n < min_n else "mixed"
        out.append(
            {
                "task": task,
                "n": n,
                "pass": passed,
                "fail": failed,
                "rate": round(fail_rate, 3),
                "grade": grade,
            }
        )
    return out


def budget_estimate(
    cells: list[dict], pairs: int, tasks: int, arms: int = 2
) -> dict:
    """用历史实测外推「N 题 × M 次配对 × A 臂」的金额与耗时上界。

    上界取三种口径（**上界必须是保守的那一个**）：
    - `mean`：历史均值 × cell 数；
    - `p95`：历史 95 分位 × cell 数（应对长尾）；
    - `observed_max`：历史最大单 cell × cell 数（绝对上界，最保守）。
    """
    costs: list[float] = [float(c["cost"]) for c in cells if isinstance(c["cost"], (int, float))]
    walls: list[float] = [float(c["wall"]) for c in cells if isinstance(c["wall"], (int, float))]
    cell_count = pairs * tasks * arms

    def scaled(values: list[float], pick: Callable[[list[float]], float]) -> float | None:
        if not values:
            return None
        return round(pick(values) * cell_count, 4)

    def p95(values: list[float]) -> float:
        ordered = sorted(values)
        idx = min(len(ordered) - 1, int(round(0.95 * (len(ordered) - 1))))
        return ordered[idx]

    return {
        "cells": cell_count,
        "pairs": pairs,
        "tasks": tasks,
        "arms": arms,
        "sample_cells": len(costs),
        "cost_usd": {
            "mean": scaled(costs, statistics.mean),
            "p95": scaled(costs, p95),
            "observed_max": scaled(costs, max),
            "per_cell_mean": round(statistics.mean(costs), 4) if costs else None,
            "per_cell_max": round(max(costs), 4) if costs else None,
        },
        "wall_s": {
            "mean": scaled(walls, statistics.mean),
            "p95": scaled(walls, p95),
            "observed_max": scaled(walls, max),
            "per_cell_mean": round(statistics.mean(walls), 1) if walls else None,
        },
    }


def render_markdown(dist: list[dict], budget: dict, arm: str) -> str:
    lines = [f"### 基线臂 `{arm}` 的 reward 分布（零成本，来自历史 result.json）", ""]
    lines.append("| 任务 | n | pass | fail | fail 率 | 判定 |")
    lines.append("| --- | --- | --- | --- | --- | --- |")
    for row in dist:
        rate = "—" if row["rate"] is None else f"{row['rate']:.0%}"
        lines.append(
            f"| `{row['task']}` | {row['n']} | {row['pass']} | {row['fail']} | {rate} | {row['grade']} |"
        )
    c = budget["cost_usd"]
    w = budget["wall_s"]
    lines += [
        "",
        f"### 预算上界（{budget['tasks']} 题 × {budget['pairs']} 次配对 × {budget['arms']} 臂 = "
        f"{budget['cells']} cell，按历史 {budget['sample_cells']} 个 cell 外推）",
        "",
        "| 口径 | 金额 | 耗时 |",
        "| --- | --- | --- |",
        f"| 历史均值 | ${c['mean']} | {w['mean']}s（≈{round((w['mean'] or 0) / 3600, 2)}h） |",
        f"| 历史 p95 | ${c['p95']} | {w['p95']}s（≈{round((w['p95'] or 0) / 3600, 2)}h） |",
        f"| 历史最大单 cell | ${c['observed_max']} | {w['observed_max']}s（≈{round((w['observed_max'] or 0) / 3600, 2)}h） |",
        "",
        f"单 cell 实测：均值 ${c['per_cell_mean']}，最大 ${c['per_cell_max']}；耗时均值 {w['per_cell_mean']}s。",
    ]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="零成本筛查候选题面并估预算上界")
    ap.add_argument("--results", default=os.path.join(BENCH_DIR, "results", "run-*", "*", "*", "rep*", "result.json"))
    ap.add_argument("--arm", default="none", help="基线臂（默认 none）")
    ap.add_argument("--min-n", type=int, default=4, help="判定「稳定」的最少样本数")
    ap.add_argument("--min-fail-rate", type=float, default=1.0, help="「稳定失败」的 fail 率下界")
    ap.add_argument("--pairs", type=int, default=7, help="每题的配对次数")
    ap.add_argument("--tasks", type=int, default=2, help="参与对照的题数")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    args = ap.parse_args(argv)

    cells = collect_cells(args.results)
    if not cells:
        print(f"没有可用的历史结果：{args.results}", file=sys.stderr)
        return 2

    dist = reward_distribution(cells, args.arm, args.min_n, args.min_fail_rate)
    budget = budget_estimate(cells, args.pairs, args.tasks)

    if args.json:
        print(json.dumps({"arm": args.arm, "distribution": dist, "budget": budget}, ensure_ascii=False, indent=2))
    else:
        print(render_markdown(dist, budget, args.arm))
        candidates = [r["task"] for r in dist if r["grade"] == "stable-fail"]
        print()
        if candidates:
            print(f"稳定失败候选（n≥{args.min_n} 且 fail 率≥{args.min_fail_rate:.0%}）：{', '.join(candidates)}")
        else:
            print(f"**没有**满足 n≥{args.min_n} 且 fail 率≥{args.min_fail_rate:.0%} 的稳定失败题面 → 证据不足。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
