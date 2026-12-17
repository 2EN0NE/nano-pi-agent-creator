#!/usr/bin/env python3
"""bench/metrics.py 的单元测试。

覆盖：轮次 / 工具调用 / token / 成本汇总、plugin_triggered 三态（null / false / true）、
损坏 JSONL 行的容错、非 assistant 记录过滤、patch 字节数、CLI 端到端写盘。

无第三方依赖，秒级可跑：
  python3 bench/test_metrics.py
"""

import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import metrics  # type: ignore  # noqa: E402 — 运行时经 sys.path 注入同目录模块


def _assistant(usage=None, tool_names=(), role="assistant"):
    return {
        "message": {
            "role": role,
            "usage": usage or {},
            "content": [{"type": "toolCall", "name": n} for n in tool_names],
        }
    }


def _usage(input=0, output=0, cache_read=0, cache_write=0, total=0, cost=None) -> dict:
    usage: dict = {
        "input": input,
        "output": output,
        "cacheRead": cache_read,
        "cacheWrite": cache_write,
        "totalTokens": total,
    }
    if cost is not None:
        usage["cost"] = {"total": cost}
    return usage


def _write_cell(cell_dir, records=(), raw_lines=(), patch=None):
    os.makedirs(os.path.join(cell_dir, "session"), exist_ok=True)
    with open(os.path.join(cell_dir, "session", "s.jsonl"), "w") as fh:
        for rec in records:
            fh.write(json.dumps(rec) + "\n")
        for line in raw_lines:
            fh.write(line + "\n")
    if patch is not None:
        os.makedirs(os.path.join(cell_dir, "artifacts"), exist_ok=True)
        with open(os.path.join(cell_dir, "artifacts", "model.patch"), "wb") as fh:
            fh.write(patch)


class MetricsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.cell = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def test_totals_sum_across_assistant_turns(self):
        _write_cell(
            self.cell,
            [
                _assistant(_usage(input=10, output=2, cache_write=5, total=17)),
                _assistant(
                    _usage(input=3, cache_read=7, output=1, total=11, cost=0.25)
                ),
            ],
        )
        result = metrics.build_result(self.cell, 12.5, "m/x", "low", [])
        self.assertEqual(result["turns"], 2)
        self.assertEqual(result["combined_total_tokens"], 28)
        self.assertEqual(result["tokens_fresh_input"], 18)  # input + cacheWrite
        self.assertEqual(result["tokens_cached_input"], 7)
        self.assertEqual(result["tokens_output"], 3)
        self.assertEqual(result["combined_cost_usd"], 0.25)
        self.assertEqual(result["agent_wall_s"], 12.5)

    def test_side_channel_usage_counted_once(self):
        """压缩摘要 / 扩展记账 / 工具内调用同样花钱：口径对齐 pi 的 getSessionStats。"""
        _write_cell(
            self.cell,
            [
                _assistant(_usage(input=10, total=10, cost=0.10)),
                {"type": "compaction", "usage": _usage(input=40, output=5, total=45, cost=0.40)},
                {"type": "branch_summary", "usage": _usage(input=7, total=7, cost=0.07)},
                {"type": "usage", "kind": "warmup", "usage": _usage(input=3, total=3, cost=0.03)},
                _assistant(_usage(input=2, total=2, cost=0.02), role="toolResult"),
            ],
        )
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [])
        # toolResult 不是 agent 轮次
        self.assertEqual(result["turns"], 1)
        self.assertEqual(result["combined_total_tokens"], 67)
        self.assertAlmostEqual(result["combined_cost_usd"], 0.62)

    def test_non_assistant_records_ignored(self):
        _write_cell(
            self.cell,
            [
                _assistant(role="user"),
                {"message": {"role": "tool", "usage": _usage(total=99)}},
                _assistant(_usage(total=5)),
            ],
        )
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [])
        self.assertEqual(result["turns"], 1)
        self.assertEqual(result["combined_total_tokens"], 5)

    def test_corrupt_jsonl_line_skipped(self):
        _write_cell(
            self.cell,
            [_assistant(_usage(total=5))],
            raw_lines=['{"message": {"role": "assist', "not json at all"],
        )
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [])
        self.assertEqual(result["turns"], 1)
        self.assertEqual(result["combined_total_tokens"], 5)

    def test_non_numeric_usage_fields_zeroed(self):
        # usage 字段为字符串/None/非法值时归零而非抛异常（provider 字段类型不定）
        usage = {
            "input": "abc",
            "output": None,
            "cacheRead": "12x",
            "cacheWrite": [1, 2],
            "totalTokens": "  ",
            "cost": "not-a-dict",  # cost 非 dict → 不计成本，也不崩溃
        }
        _write_cell(self.cell, [_assistant(usage)])
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [])
        self.assertEqual(result["combined_total_tokens"], 0)
        self.assertEqual(result["tokens_fresh_input"], 0)
        self.assertEqual(result["tokens_cached_input"], 0)
        self.assertEqual(result["tokens_output"], 0)
        self.assertEqual(result["combined_cost_usd"], 0.0)

    def test_as_int_as_float_fallbacks(self):
        self.assertEqual(metrics._as_int(None), 0)
        self.assertEqual(metrics._as_int(""), 0)
        self.assertEqual(metrics._as_int("oops"), 0)
        self.assertEqual(metrics._as_int("42"), 42)
        self.assertEqual(metrics._as_float(None), 0.0)
        self.assertEqual(metrics._as_float("oops"), 0.0)
        self.assertAlmostEqual(metrics._as_float("1.5"), 1.5)

    def test_triggered_null_without_declared_tools(self):
        _write_cell(self.cell, [_assistant(_usage(total=1), tool_names=["rg"])])
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [])
        self.assertIsNone(result["plugin_triggered"])
        self.assertEqual(result["tool_calls"], 1)

    def test_triggered_false_when_declared_but_unused(self):
        _write_cell(self.cell, [_assistant(_usage(total=1), tool_names=["bash"])])
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", ["rg"])
        self.assertIs(result["plugin_triggered"], False)

    def test_triggered_true_when_declared_tool_called(self):
        _write_cell(
            self.cell,
            [
                _assistant(_usage(total=1), tool_names=["bash"]),
                _assistant(_usage(total=1), tool_names=["ffgrep", "read"]),
            ],
        )
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", ["rg", "ffgrep"])
        self.assertIs(result["plugin_triggered"], True)
        self.assertEqual(result["tool_calls"], 3)

    def test_marker_in_tool_result_does_not_count_as_trigger(self):
        """工具结果里出现标记字面量（例如仓库测试打印它）不是插件触发。"""
        _write_cell(
            self.cell,
            [
                _assistant(_usage(total=1), tool_names=["bash"]),
                {"message": {"role": "toolResult", "content": [{"type": "text", "text": "smart-context:pack="}]}},
            ],
        )
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [], ["smart-context:pack="])
        self.assertIs(result["plugin_triggered"], False)

    def test_marker_in_system_message_counts(self):
        _write_cell(
            self.cell,
            [
                {"message": {"role": "system", "content": [{"type": "text", "text": "<!-- smart-context:pack=model/x -->"}]}},
                _assistant(_usage(total=1)),
            ],
        )
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [], ["smart-context:pack="])
        self.assertIs(result["plugin_triggered"], True)

    def test_triggered_by_prompt_marker_when_no_tool(self):
        """无工具触发的插件（装配器在请求开始时注入）：用提示标记探针判定。"""
        _write_cell(self.cell, [_assistant(_usage(total=1), tool_names=["read"])])
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [], ["smart-context:pack="])
        self.assertIs(result["plugin_triggered"], False)

        # 标记只认 system 消息：工具结果/用户消息里的字面量不算触发
        path = next(iter(__import__("glob").glob(os.path.join(self.cell, "session", "*.jsonl"))))
        with open(path, "a") as fh:
            fh.write('{"type":"message","message":{"role":"system","content":[{"type":"text",'
                     '"text":"<!-- smart-context:pack=model/claude -->"}]}}\n')
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [], ["smart-context:pack="])
        self.assertIs(result["plugin_triggered"], True)

    def test_triggered_by_compaction_entry(self):
        """压缩策略臂：没有工具/标记，只有真的压过一次（compaction 条目）才算触发。"""
        _write_cell(self.cell, [_assistant(_usage(total=1), tool_names=["read"])])
        result = metrics.build_result(
            self.cell, 1.0, "m/x", "low", [], (), True
        )
        self.assertIs(result["plugin_triggered"], False)

        path = next(iter(__import__("glob").glob(os.path.join(self.cell, "session", "*.jsonl"))))
        with open(path, "a") as fh:
            fh.write('{"type":"compaction","usage":{"total":5}}\n')
        result = metrics.build_result(self.cell, 1.0, "m/x", "low", [], (), True)
        self.assertIs(result["plugin_triggered"], True)

    def test_marker_absent_declares_null_only_when_nothing_declared(self):
        _write_cell(self.cell, [_assistant(_usage(total=1))])
        self.assertIsNone(metrics.build_result(self.cell, 1.0, "m/x", "low", [], [])["plugin_triggered"])

    def test_patch_bytes_zero_when_absent(self):
        _write_cell(self.cell, [_assistant(_usage(total=1))])
        self.assertEqual(
            metrics.build_result(self.cell, 1.0, "m/x", "low", [])["patch_bytes"], 0
        )

    def test_patch_bytes_counted(self):
        patch = b"diff --git a/x b/x\n"
        _write_cell(self.cell, [], patch=patch)
        self.assertEqual(
            metrics.build_result(self.cell, 1.0, "m/x", "low", [])["patch_bytes"],
            len(patch),
        )

    @mock.patch("builtins.open", side_effect=PermissionError("denied"))
    def test_read_lines_propagates_non_race_oserror(self, _open):
        # 只吞「glob 后文件被清理」的 FileNotFoundError；权限/EIO 等必须大声失败，
        # 否则 cell 会静默写出 turns=0 的假指标（ADR-0089）。
        with self.assertRaises(PermissionError):
            metrics._read_lines("/nonexistent/session.jsonl")

    def test_cli_writes_result_json(self):
        _write_cell(self.cell, [_assistant(_usage(total=7), tool_names=["todo"])])
        os.environ["TRIGGER_TOOLS"] = "todo"
        os.environ["BENCH_MODEL"] = "deepseek/deepseek-v4-flash"
        try:
            self.assertEqual(metrics.main(["metrics.py", self.cell, "3.5"]), 0)
        finally:
            del os.environ["TRIGGER_TOOLS"]
            del os.environ["BENCH_MODEL"]
        with open(os.path.join(self.cell, "result.json")) as fh:
            written = json.load(fh)
        self.assertEqual(written["model"], "deepseek/deepseek-v4-flash")
        self.assertIs(written["plugin_triggered"], True)
        self.assertEqual(written["thinking_level"], "low")
        self.assertEqual(written["combined_total_tokens"], 7)

    def test_cli_rejects_wrong_arity(self):
        self.assertEqual(metrics.main(["metrics.py", self.cell]), 2)


class ProcessMetricsTest(unittest.TestCase):
    """过程内观测量（ADR-0155 D3）与触发归因（T02）。

    重复读取率的口径必须照 ADR-0155 D3：分子 = 同一 run 内同一路径第 2 次及以后的 read，
    分母 = 该 run 全部 read，不去重、不跨 run。照去重口径算会恒接近 0，正好抹平压缩的代价。
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cell = os.path.join(self.tmp.name, "cell")
        os.makedirs(os.path.join(self.cell, "session"), exist_ok=True)

    def tearDown(self):
        self.tmp.cleanup()

    def _read_call(self, path):
        return {
            "message": {
                "role": "assistant",
                "usage": {},
                "content": [{"type": "toolCall", "name": "read", "arguments": {"path": path}}],
            }
        }

    def _write(self, records):
        with open(os.path.join(self.cell, "session", "s.jsonl"), "w") as fh:
            for rec in records:
                fh.write(json.dumps(rec) + "\n")

    def test_reread_rate_counts_second_and_later_reads(self):
        self._write(
            [self._read_call("a.ts"), self._read_call("a.ts"), self._read_call("a.ts"), self._read_call("b.ts")]
        )
        extra = {}
        metrics.scan_sessions(self.cell, [], (), False, extra)
        self.assertEqual(extra["read_calls"], 4)
        self.assertEqual(extra["reread_calls"], 2)
        self.assertAlmostEqual(extra["reread_rate"], 0.5)

    def test_reread_rate_is_none_without_reads(self):
        self._write([_assistant(_usage(input=10))])
        extra = {}
        metrics.scan_sessions(self.cell, [], (), False, extra)
        self.assertIsNone(extra["reread_rate"])

    def test_peak_context_uses_usage_and_compaction_tokens_before(self):
        self._write(
            [
                _assistant(_usage(input=1_000, cache_read=500)),
                {"type": "compaction", "tokensBefore": 90_000, "summary": "x"},
                _assistant(_usage(input=2_000)),
            ]
        )
        extra = {}
        metrics.scan_sessions(self.cell, [], (), True, extra)
        self.assertEqual(extra["peak_context_tokens"], 90_000)
        self.assertEqual(extra["compaction_count"], 1)

    def test_peak_context_falls_back_to_usage_when_no_compaction(self):
        self._write([_assistant(_usage(input=1_000, cache_read=500, cache_write=500))])
        extra = {}
        metrics.scan_sessions(self.cell, [], (), False, extra)
        self.assertEqual(extra["peak_context_tokens"], 2_000)

    def test_trigger_status_distinguishes_unknown_from_not_triggered(self):
        self._write([_assistant(_usage(input=10))])
        unknown = metrics.build_result(self.cell, 1.0, "m", "low", [], (), False)
        self.assertIsNone(unknown["plugin_triggered"])
        self.assertEqual(unknown["trigger_status"], "unknown")

        not_triggered = metrics.build_result(self.cell, 1.0, "m", "low", ["noop_tool"], (), False)
        self.assertFalse(not_triggered["plugin_triggered"])
        self.assertEqual(not_triggered["trigger_status"], "not-triggered")

    def test_decision_initiators_are_bucketed_policy_vs_host(self):
        decisions = os.path.join(self.cell, metrics.DECISION_REL)
        os.makedirs(decisions, exist_ok=True)
        with open(os.path.join(decisions, "2026-01-01.jsonl"), "w") as fh:
            for initiator, decision in [
                ("policy", "compact"),
                ("policy", "wait"),
                ("pi-threshold", "compact"),
                ("pi-overflow", "wait"),
                ("manual", "compact"),
            ]:
                fh.write(json.dumps({"initiator": initiator, "decision": decision}) + "\n")
        out = metrics.scan_compaction_decisions(self.cell)
        self.assertEqual(out["total"], 5)
        self.assertEqual(out["compacts"], 3)
        self.assertEqual(out["byInitiator"]["policy"], 2)
        self.assertEqual(out["byInitiator"]["host"], 2)
        self.assertEqual(out["byInitiator"]["manual"], 1)

    def test_host_triggered_compaction_never_counts_as_policy(self):
        """宿主阈值触发的压缩不能被记成插件发起——这是最贵的一类假信号。"""
        self._write([{"type": "compaction", "tokensBefore": 50_000, "summary": "x"}])
        decisions = os.path.join(self.cell, metrics.DECISION_REL)
        os.makedirs(decisions, exist_ok=True)
        with open(os.path.join(decisions, "2026-01-01.jsonl"), "w") as fh:
            fh.write(json.dumps({"initiator": "pi-threshold", "decision": "compact"}) + "\n")
        result = metrics.build_result(self.cell, 1.0, "m", "low", [], (), True)
        self.assertEqual(result["compaction_decisions"]["byInitiator"]["policy"], 0)
        self.assertEqual(result["compaction_decisions"]["byInitiator"]["host"], 1)

    def test_peak_context_percent_needs_window(self):
        self._write([{"type": "compaction", "tokensBefore": 70_000, "summary": "x"}])
        with mock.patch.dict(os.environ, {"BENCH_CONTEXT_WINDOW": "200000"}):
            result = metrics.build_result(self.cell, 1.0, "m", "low", [], (), True)
        self.assertEqual(result["peak_context_percent"], 35.0)

    def test_peak_threshold_crossed_needs_both_window_and_target(self):
        self._write([{"type": "compaction", "tokensBefore": 70_000, "summary": "x"}])
        with mock.patch.dict(
            os.environ, {"BENCH_CONTEXT_WINDOW": "200000", "BENCH_PEAK_PERCENT": "35"}
        ):
            hit = metrics.build_result(self.cell, 1.0, "m", "low", [], (), True)
        self.assertTrue(hit["peak_threshold_crossed"])
        with mock.patch.dict(
            os.environ, {"BENCH_CONTEXT_WINDOW": "200000", "BENCH_PEAK_PERCENT": "50"}
        ):
            miss = metrics.build_result(self.cell, 1.0, "m", "low", [], (), True)
        self.assertFalse(miss["peak_threshold_crossed"])
        with mock.patch.dict(os.environ, {"BENCH_CONTEXT_WINDOW": "", "BENCH_PEAK_PERCENT": "35"}):
            unknown = metrics.build_result(self.cell, 1.0, "m", "low", [], (), True)
        self.assertIsNone(unknown["peak_threshold_crossed"])

    def test_peak_context_percent_is_null_without_window(self):
        self._write([{"type": "compaction", "tokensBefore": 70_000, "summary": "x"}])
        with mock.patch.dict(os.environ, {"BENCH_CONTEXT_WINDOW": ""}):
            result = metrics.build_result(self.cell, 1.0, "m", "low", [], (), True)
        self.assertIsNone(result["peak_context_percent"])


class RouterDecisionsTest(unittest.TestCase):
    """票 12：bench 侧读路由决策 jsonl，复算派发分布（print 模式下状态栏不渲染，触发标记判不了）。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.cell = os.path.join(self.tmp, "cell")
        self.home = os.path.join(self.tmp, "home")
        os.makedirs(self.cell)
        d = os.path.join(
            self.home, ".pi", "agent", "extensions-data", "pi-model-router", "runtime", "decisions"
        )
        os.makedirs(d)
        with open(os.path.join(d, "2026-01-01.jsonl"), "w") as fh:
            fh.write(json.dumps({"kind": "dispatch", "tier": "general", "model": "p/m-a"}) + "\n")
            fh.write(json.dumps({"kind": "dispatch", "tier": "cheap", "model": "p/m-b"}) + "\n")
            fh.write(json.dumps({"kind": "paused-by-preset", "tier": "general"}) + "\n")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_aggregates_dispatch_distribution(self):
        out = metrics.scan_router_decisions(self.cell, home_dir=self.home)
        self.assertEqual(out["total"], 3)
        self.assertEqual(out["dispatches"], 2)
        self.assertEqual(out["byKind"], {"dispatch": 2, "paused-by-preset": 1})
        self.assertEqual(out["byModel"], {"p/m-a": 1, "p/m-b": 1})
        self.assertEqual(out["byTier"], {"general": 1, "cheap": 1})

    def test_no_decisions_is_zero_not_missing(self):
        out = metrics.scan_router_decisions(self.cell, home_dir=os.path.join(self.tmp, "empty"))
        self.assertEqual(out["total"], 0)
        self.assertEqual(out["dispatches"], 0)
        self.assertEqual(out["byKind"], {})

    def test_result_carries_router_decisions(self):
        with mock.patch.dict(os.environ, {"BENCH_HOME_ARM": self.home}):
            result = metrics.build_result(self.cell, 1.0, "m", "low", [], (), False)
        self.assertEqual(result["router_decisions"]["dispatches"], 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
