#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# project-subpath-context — expect TUI 测试（ADR-0115 D5 + ADR-0152 D6）
#
# print 模式的 smoke 用例证明「模型收到了什么」；这里证明**人**能看到什么：
# `/subpath` 在真实 pi 进程里注册成功，并在 TUI 下打开面板（ADR-0152 D6）。
#
# 边界（历史坑）：ADR-0152 之后 `/subpath` 在 TUI 下**不再**输出 `formatRegistryReport()`
# 那段文本（`当前无子路径上下文` 等），而是打开 `ui.custom` 面板。旧用例仍在
# `wait_for {sub/AGENTS.md}` / `{当前无子路径上下文}` 上等文本 → 面板开着不退出，
# 一直等到 expect 硬上限（300s），把整个模块的耗时预算打爆。判据因此改为：
#   ① 面板确实打开（顶框嵌英文名）；② 面板**反映注册表真值**（`subctx:N 已加载`，N 是后代段已加载数，
#      对应状态栏 `| subctx:P/D` 斜杠后的 D，见 ADR-0152「修订」）；
#   ③ 已加载分区能列出文件名与「已发」标记（enter 进二级页）；④ 空注册表如实报 0。
# 收尾统一 `send "\033"` 关面板，再由 harness 的两段式退出送 `/quit`。
#
# 时序依据：mock-llm 的 MOCK_LLM_TOOL_SCRIPT 先发 `read sub/a.ts`，工具执行后
# 插件把 sub/AGENTS.md 注入该工具结果；`/subpath` 随后读同一份注册表。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "project-subpath-context extension (expect TUI mode)"

test_it "expect: /subpath 面板列出已加载的后代上下文" <<'TEST'
  MOCK_LLM_TOOL_SCRIPT='[{"tool":"read","args":{"path":"sub/a.ts"}},{"text":"fixture ready"}]' \
    tui_expect_test "project-subpath-context" '
    exec sh -c {mkdir -p sub && printf "CANARY-SUB-RULE\n" > sub/AGENTS.md && printf "x\n" > sub/a.ts}
    send "read sub/a.ts\r"
    sleep 3
    drain_pty 40
    send "/subpath\r"
    sleep 3
    drain_pty 40
    # 进二级页看「已加载 → 文件」：面板首屏只给计数，文件名要 enter 进去看
    send "\033\[B"
    sleep 0.4
    send "\033\[B"
    sleep 0.4
    send "\r"
    sleep 1.5
    drain_pty 40
    # 关面板（二级→一级→关），再由 harness 收尾送 /quit
    send "\033"
    sleep 0.5
    send "\033"
    sleep 0.5
    drain_pty 20
  ' 40

  [[ "$TUI_EXIT_CODE" -eq 0 || "$TUI_EXIT_CODE" -eq 124 ]] || {
    echo "FAIL: /subpath 面板用例异常退出 code=${TUI_EXIT_CODE}"
    exit 1
  }
  # ① 面板打开（顶框）而不是回退成文本报告（启动日志里的 [Extensions] 行不含 `── ` 前缀）
  tui_assert_contains "── project-subpath-context" "面板顶框应嵌英文名" || exit 1
  # ② 面板读的是真注册表：1 份已加载、0 份未发
  tui_assert_contains "subctx:1 已加载 · 1 已注入" "面板状态区应显示已加载/已注入计数（与状态栏同口径）" || exit 1
  # ③ 二级页列出文件名与「已发」标记
  tui_assert_contains "sub/AGENTS.md" "/subpath 应列出已加载的后代上下文文件" || exit 1
  tui_assert_contains "已发" "该文件应标记为已发（其正文已进入某条工具结果）" || exit 1
  # ④ 常驻边界说明（ADR-0152 D4：必须写在 TUI 里，不能只躺 README）
  tui_assert_contains "AGENTS.md 的祖先加载归 pi 原生" "面板首屏应常驻已做边界说明" || exit 1

  tui_cleanup
TEST

test_it "expect: /subpath 面板如实报告空注册表" <<'TEST'
  tui_expect_test "project-subpath-context" '
    send "/subpath\r"
    sleep 3
    drain_pty 40
    send "\033"
    sleep 0.5
    drain_pty 20
  ' 30

  [[ "$TUI_EXIT_CODE" -eq 0 || "$TUI_EXIT_CODE" -eq 124 ]] || {
    echo "FAIL: /subpath 空注册表用例异常退出 code=${TUI_EXIT_CODE}"
    exit 1
  }
  tui_assert_contains "尚无子路径上下文" "未访问任何后代文件时面板应如实报告空态" || exit 1
  tui_assert_contains "0 文件 / 0 技能" "已加载分区应显示 0 文件 / 0 技能" || exit 1
  # 面板取代了文本报告：旧文案不应再作为回退出现在 TUI 里
  tui_assert_not_contains "当前无子路径上下文" "TUI 下应走面板，不再输出文本报告" || exit 1

  tui_cleanup
TEST
