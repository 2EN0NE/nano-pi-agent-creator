#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# project-subpath-context — expect TUI 测试（ADR-0115 D5 的可观测面）
#
# print 模式的 smoke 用例证明"模型收到了什么"；这里证明**人**能看到什么：
# `/subpath` 在真实 pi 进程里注册成功，且能报告「哪些文件已发/未发」。
#
# 时序依据：mock-llm 的 MOCK_LLM_TOOL_SCRIPT 先发 `read sub/a.ts`，工具执行后
# 插件把 sub/AGENTS.md 注入该工具结果；`/subpath` 随后读同一份注册表。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "project-subpath-context extension (expect TUI mode)"

test_it "expect: /subpath lists the loaded descendant context file" <<'TEST'
  MOCK_LLM_TOOL_SCRIPT='[{"tool":"read","args":{"path":"sub/a.ts"}},{"text":"fixture ready"}]' \
    tui_expect_test "project-subpath-context" '
    exec sh -c {mkdir -p sub && printf "CANARY-SUB-RULE\n" > sub/AGENTS.md && printf "x\n" > sub/a.ts}
    send "read sub/a.ts\r"
    wait_for {fixture ready}
    sleep 1
    send "/subpath\r"
    wait_for {sub/AGENTS.md}
    sleep 1
  ' 60

  tui_assert_contains "sub/AGENTS.md" "/subpath 应列出已加载的后代上下文文件"
  tui_assert_contains "已发" "该文件应标记为已发（其正文已进入某条工具结果）"
  tui_cleanup
TEST

test_it "expect: /subpath reports an empty registry honestly" <<'TEST'
  tui_expect_test "project-subpath-context" '
    send "/subpath\r"
    wait_for {当前无子路径上下文}
    sleep 1
  ' 45

  tui_assert_contains "当前无子路径上下文" "未访问任何后代文件时应明确报告空注册表"
  tui_cleanup
TEST