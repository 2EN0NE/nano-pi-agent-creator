#!/usr/bin/env python3
"""compaction-audit — 从会话历史回检压缩方法画像（只出报告，不改配置）。

设计纪律见同目录 SKILL.md：
  * 没有 details.methodId 的记录**不能**按方法归因（只报"方法无关体检"）
  * 回滚检测是启发式的（压缩条目之后存在祖先链不含该条目的条目）
  * 保留率**不能**用来推断损失档

用法：
  python3 audit.py                          # 最近 10 个会话（当前仓库）
  python3 audit.py --recent 20
  python3 audit.py --sessions <dir> --recent 5
  python3 audit.py --decisions               # 改看决策记录（decisions/*.jsonl）
"""

from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import sys
from pathlib import Path


def agent_dir() -> Path:
    """pi 的 agent 目录：跟随 PI_CODING_AGENT_DIR（与插件 `policy.ts` 同判据），否则 ~/.pi/agent。

    插件用 `PI_CODING_AGENT_DIR` 定位 `extensions-data/`，审计脚本不跟随就会在
    自定义 agent 目录（以及 e2e 沙箱）里读不到决策记录。
    """
    env = os.environ.get("PI_CODING_AGENT_DIR", "").strip()
    return Path(env).expanduser() if env else Path.home() / ".pi" / "agent"


def default_sessions_dir(cwd: Path) -> Path:
    """与 pi `getDefaultSessionDirPath` 逐字符一致。

    pi 的规则（dist/core/session-manager.js）：
      ``--`` + （绝对路径去掉**一个**前导分隔符，再把 `[/\\:]` 全部换成 ``-``）+ ``--``
    例：`/Users/x/proj` → `--Users-x-proj--`。
    """
    resolved = cwd.resolve()
    stripped = re.sub(r"^[/\\]", "", str(resolved))
    safe = f"--{re.sub(r'[/\\:]', '-', stripped)}--"
    return agent_dir() / "sessions" / safe


def sibling_session_dirs(cwd: Path, limit: int = 5) -> list[Path]:
    """目录不存在时给出候选：按 cwd 最后一段做前缀匹配，避免"猜不到真实目录名"。"""
    root = agent_dir() / "sessions"
    leaf = cwd.resolve().name
    if not root.is_dir():
        return []
    hits = [p for p in root.iterdir() if p.is_dir() and leaf and leaf in p.name]
    return sorted(hits, key=lambda p: p.stat().st_mtime, reverse=True)[:limit]


def read_jsonl(path: Path) -> list[dict]:
    out: list[dict] = []
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    except OSError:
        # 读不到就当作空（审计是观测设施，不因坏文件中断）
        return out
    return out


def estimate_tokens(text: str) -> int:
    """粗估：4 字符 ≈ 1 token（与 pi 的 estimateTokens 同量级，仅作数量级参考）"""
    return max(1, len(text) // 4)


def ancestor_ids(entries: list[dict], leaf_id: str | None) -> set[str]:
    """从 leaf 沿 parentId 回溯到根"""
    by_id = {e.get("id"): e for e in entries if e.get("id")}
    seen: set[str] = set()
    cur: str | None = leaf_id
    while cur and cur in by_id and cur not in seen:
        seen.add(cur)
        nxt = by_id[cur].get("parentId")
        cur = nxt if isinstance(nxt, str) and nxt else None
    return seen


def audit_session(entries: list[dict]) -> dict:
    compactions = [i for i, e in enumerate(entries) if e.get("type") == "compaction"]
    actions: list[dict] = []
    for idx in compactions:
        entry = entries[idx]
        cid = entry.get("id")
        tokens_before = entry.get("tokensBefore") or 0
        summary = entry.get("summary") or ""
        # 压缩**之后**的 journal 条目是续写，不是压缩产物（append-only）。
        # 产出上下文的真实口径 = summary + 保留窗口（firstKeptEntryId 到本条压缩之前），
        # 否则长会话会把后续几十万 token 算进"压缩后大小"，得出负的节省比例。
        first_kept = entry.get("firstKeptEntryId")
        kept_start = idx
        if isinstance(first_kept, str):
            for j in range(idx):
                if entries[j].get("id") == first_kept:
                    kept_start = j
                    break
        kept_window = entries[kept_start:idx]
        kept_tokens = sum(
            estimate_tokens(json.dumps(e.get("message", ""), ensure_ascii=False)) for e in kept_window
        )
        after = estimate_tokens(summary) + kept_tokens
        # 1 - 压缩后 / 压缩前 = 省掉的比例（不是"保留率"——名称曾与语义相反）
        saved_ratio = (1 - after / tokens_before) if tokens_before else None
        kept_after = list(entries[idx + 1 :])

        # 回滚迹象：压缩之后存在条目，其祖先链不含该压缩条目
        rollback = False
        for later in kept_after:
            leaf = later.get("id")
            if leaf and cid and cid not in ancestor_ids(entries, leaf):
                rollback = True
                break

        details = entry.get("details") or {}
        method_id = details.get("methodId") if isinstance(details, dict) else None
        actions.append(
            {
                "id": cid,
                "tokensBefore": tokens_before,
                "savedRatio": saved_ratio,
                "rollback": rollback,
                "methodId": method_id,
            }
        )

    # 连续压缩：相邻两次压缩之间没有 assistant 消息
    consecutive = 0
    for a, b in zip(compactions, compactions[1:], strict=False):
        between = entries[a + 1 : b]
        if not any(e.get("message", {}).get("role") == "assistant" for e in between if isinstance(e.get("message"), dict)):
            consecutive += 1

    return {"actions": actions, "consecutive": consecutive}


def print_report(results: list[dict]) -> None:
    actions = [a for r in results for a in r["actions"]]
    if not actions:
        print("没有找到压缩条目（该范围内未发生压缩）。")
        return

    total = len(actions)
    rolled = sum(1 for a in actions if a["rollback"])
    consecutive = sum(r["consecutive"] for r in results)
    attributed = [a for a in actions if a["methodId"]]

    print("方法无关体检")
    print(
        f"  compactions: {total}   回滚迹象: {rolled} ({rolled * 100 // max(total, 1)}%)"
        f"   连续压缩: {consecutive}   无归属: {total - len(attributed)}"
    )

    if attributed:
        print("按方法（有 details.methodId 的那些）")
        groups: dict[str, list[dict]] = {}
        for a in attributed:
            groups.setdefault(str(a["methodId"]), []).append(a)
        for method, rows in sorted(groups.items()):
            rets = [r["savedRatio"] for r in rows if r["savedRatio"] is not None]
            med = f"{statistics.median(rets) * 100:.0f}%" if rets else "n/a"
            rb = sum(1 for r in rows if r["rollback"])
            print(f"  {method:16} n={len(rows)}  节省比例中位 {med}   回滚 {rb}/{len(rows)}")
    else:
        print("按方法：无归属数据（压缩条目没有 details.methodId）——先补归属才能按方法评估。")

    candidates = [a for a in attributed if a["rollback"]]
    if candidates:
        print("候选不符项（需人工确认，回滚检测是启发式的）")
        for a in candidates:
            ret = f"{a['savedRatio'] * 100:.0f}%" if a["savedRatio"] is not None else "n/a"
            print(f"  - {a['methodId']}：节省比例 {ret}，出现回滚迹象（压缩 {a['id']}）")
            print("    建议：核对摘要是否真的保留了声明的内容；确认后调整 profile 或 prompt")


def audit_decisions(path: Path) -> None:
    records: list[dict] = []
    if path.is_dir():
        for f in sorted(path.glob("*.jsonl"))[-3:]:
            records.extend(read_jsonl(f))
    else:
        records = read_jsonl(path)

    if not records:
        print("没有决策记录。")
        return

    def reason(r: dict) -> str:
        return str(r.get("reason", ""))

    # 一次压缩落两条记录：进入评估时的预判（`row:*` / `fallback:*` / `gate:*`）与结果记录
    # （`reason="done:<method>"`）。混在一起统计会把压缩次数算成两倍，故分开口径。
    # 宿主保底（`host:native`，ADR-0133 D6）既不是插件决策也不是 `done:*` 结果：单列一桶，
    # 否则会把“Pi 自己压了一次”算进 `decision: compact`。
    baseline = [r for r in records if reason(r).startswith("baseline:")]
    results = [r for r in records if reason(r).startswith("done:")]
    host = [r for r in records if reason(r) == "host:native"]
    decisions = [
        r
        for r in records
        if not reason(r).startswith("baseline:")
        and not reason(r).startswith("done:")
        and reason(r) != "host:native"
    ]
    print(
        f"决策记录：{len(decisions)} 条（不含基线/结果/宿主保底），"
        f"结果记录 {len(results)} 条，宿主保底 {len(host)} 条，基线 {len(baseline)} 条，来源 {path}"
    )
    by_kind: dict[str, int] = {}
    by_gate: dict[str, int] = {}
    by_group: dict[str, int] = {}
    skipped: dict[str, int] = {}
    advisor_used = 0
    for r in decisions:
        by_kind[str(r.get("decision"))] = by_kind.get(str(r.get("decision")), 0) + 1
        by_gate[str(r.get("gate"))] = by_gate.get(str(r.get("gate")), 0) + 1
        group = r.get("group")
        if group:
            by_group[str(group)] = by_group.get(str(group), 0) + 1
        for s in r.get("skipped") or []:
            if isinstance(s, dict):
                skipped[str(s.get("reason"))] = skipped.get(str(s.get("reason")), 0) + 1
        if (r.get("advisor") or {}).get("used"):
            advisor_used += 1
    print(f"  decision: {by_kind}")
    print(f"  gate: {by_gate}")
    if by_group:
        print(f"  模型组: {by_group}")
    if skipped:
        # 跳过原因是 ADR-0133 D5 的可观测出口：分不清“未启用 / 不可用 / 证据未知”就修不对规则。
        print(f"  跳过原因: {skipped}")
    print(f"  判定模型参与: {advisor_used}/{len(decisions)}")
    if results:
        effective = sum(1 for r in results if (r.get("outcome") or {}).get("effective"))
        unknown = sum(1 for r in results if not r.get("outcome"))
        print(
            f"  压缩结果: 有效 {effective} / 无效 {len(results) - effective - unknown} / 无指标 {unknown}"
            "（无指标 = adapter / 直通，判定不了有效性）"
        )
    if host:
        # 宿主发起的事实由 `hostResult` 描述（没有 outcome，也不继承插件计划）。
        by_initiator: dict[str, int] = {}
        for r in host:
            by_initiator[str(r.get("initiator"))] = by_initiator.get(str(r.get("initiator")), 0) + 1
        failed = [r for r in host if (r.get("hostResult") or {}).get("error")]
        from_ext = sum(1 for r in host if (r.get("hostResult") or {}).get("fromExtension"))
        print(f"  宿主保底: {by_initiator} · 失败 {len(failed)} · 扩展提供摘要 {from_ext}")
        for r in failed[-5:]:
            print(f"    - {r.get('initiator')}: {(r.get('hostResult') or {}).get('error')}")
    failures = [r for r in decisions if r.get("failure")]
    if failures:
        print(f"  失败的压缩尝试: {len(failures)}")
        for r in failures[-5:]:
            f = r["failure"]
            print(f"    - {f.get('methodId')} attempt {f.get('attempt')}: {f.get('error')}")


def main() -> int:
    parser = argparse.ArgumentParser(description="回检压缩方法画像（只出报告）")
    parser.add_argument("--recent", type=int, default=10, help="最近 N 个会话（默认 10）")
    parser.add_argument("--sessions", type=Path, default=None, help="会话目录")
    parser.add_argument("--decisions", action="store_true", help="改看决策记录")
    parser.add_argument("--cwd", type=Path, default=Path.cwd(), help="用于推断会话目录的 cwd")
    args = parser.parse_args()

    if args.decisions:
        base = agent_dir() / "extensions-data" / "custom-compaction" / "decisions"
        if not base.exists():
            # "读不到"与"没压过"必须可区分：后者才是"没有决策记录。"
            print(f"决策记录目录不存在：{base}", file=sys.stderr)
            print(
                "（插件尚未运行过，或 PI_CODING_AGENT_DIR 指向了其它 agent 目录）",
                file=sys.stderr,
            )
            return 2
        audit_decisions(base)
        return 0

    sessions = args.sessions or default_sessions_dir(args.cwd)
    if not sessions.is_dir():
        print(f"会话目录不存在：{sessions}", file=sys.stderr)
        candidates = sibling_session_dirs(args.cwd)
        if candidates:
            print("可能的目录（按修改时间）：", file=sys.stderr)
            for c in candidates:
                print(f"  {c}", file=sys.stderr)
            print("用 --sessions <dir> 指定。", file=sys.stderr)
        return 2
    files = sorted(sessions.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)[: args.recent]
    if not files:
        print(f"没有会话文件：{sessions}", file=sys.stderr)
        return 2
    results = [audit_session(read_jsonl(f)) for f in files]
    print(f"扫描 {len(files)} 个会话（{sessions}）\n")
    print_report(results)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
