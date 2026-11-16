#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# quit 扩展 — expect TUI 测试
#
# quit 的契约是「退出时打印会话总结卡片」：卡片内容必须真反映本轮会话
# （工具调用计数、模型分桶、费用总计），而不只是「进程没崩」。
# 退出码单独判定：`/quit` 必须 0 退出（124 = 卡死，不算通过）。
#
# 注：`tui-integration.test.exp`（旧的裸 expect 脚本）已删除——它只验证 expect 基建本身，
# 且就绪判据是 fullscreen 之前的状态栏正则，pi ≥1.0 起长期失败；基建覆盖由
# test/e2e/helpers/tui-functions.sh + 各模块的 tui_expect_test 用例承担。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "quit extension (expect TUI mode)"

test_it "expect: /quit 打印总结卡片并干净退出" <<'TEST'
  tui_expect_test "pi-logger,quit" '
    sleep 1
  ' 20 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /quit 应以 0 退出（实际 ${TUI_EXIT_CODE}）"; exit 1
  fi

  tui_assert_contains "Session Summary  会话总结卡片" "卡片标题" || exit 1
  tui_assert_contains "交互摘要 Interaction" "交互摘要段" || exit 1
  tui_assert_contains "性能 Performance" "性能段" || exit 1
  tui_assert_contains "模型使用 Model Usage" "模型用量段" || exit 1
  tui_assert_contains "分支费用 Branch Costs" "分支费用段" || exit 1
  tui_assert_contains "总计费用" "费用总计行" || exit 1

  tui_cleanup
TEST

test_it "expect: 卡片里的工具调用计数反映本轮真实调用" <<'TEST'
  # 脚本化 mock：真实发起一次 bash 调用，让增量累加器真的记账
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"bash","args":{"command":"echo quit-e2e","timeout":10}},{"text":"done"}]'

  tui_expect_test "pi-logger,quit,mock-llm" '
    send "go\r"
    sleep 4
    drain_pty 40
  ' 30 110

  unset MOCK_LLM_TOOL_SCRIPT

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /quit 应以 0 退出（实际 ${TUI_EXIT_CODE}）"; exit 1
  fi
  tui_assert_contains "工具调用: 1 次 · 1 成功 · 0 失败 · 成功率 (100%)" \
    "工具调用计数应为 1/1/0/100%" || exit 1

  tui_cleanup
TEST

test_it "expect: 模型用量按 provider/model 归桶" <<'TEST'
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"bash","args":{"command":"echo bucket","timeout":10}},{"text":"done"}]'

  tui_expect_test "pi-logger,quit,mock-llm" '
    send "go\r"
    sleep 4
    drain_pty 40
  ' 30 110

  unset MOCK_LLM_TOOL_SCRIPT

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /quit 应以 0 退出（实际 ${TUI_EXIT_CODE}）"; exit 1
  fi
  # 分桶键是 `${provider}/${model}`（口径对齐内置 footer 的 responseModel 优先级）
  tui_assert_contains "mock-llm/mock-model-1" "模型分桶应显示 provider/model" || exit 1

  tui_cleanup
TEST

test_it "expect: 重命名后的会话名出现在退出卡片上" <<'TEST'
  # session-namer 辅助扩展在 session_start 调 pi.setSessionName()，
  # 等价于用户在会话选择器里按 app.session.rename 重命名（session_info 条目）。
  export E2E_SESSION_NAME='quit-e2e-renamed'

  tui_expect_test "pi-logger,quit,mock-llm,session-namer" '
    sleep 1
  ' 20 110

  unset E2E_SESSION_NAME

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /quit 应以 0 退出（实际 ${TUI_EXIT_CODE}）"; exit 1
  fi
  tui_assert_contains "会话名称: quit-e2e-renamed" "卡片应显示重命名后的会话名" || exit 1

  tui_cleanup
TEST

test_it "expect: 未重命名的会话不显示会话名称行" <<'TEST'
  tui_expect_test "pi-logger,quit,mock-llm" '
    sleep 1
  ' 20 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /quit 应以 0 退出（实际 ${TUI_EXIT_CODE}）"; exit 1
  fi
  tui_assert_contains "Session Summary  会话总结卡片" "卡片标题（确认卡片真的打印了）" || exit 1
  tui_assert_not_contains "会话名称" "未重命名时不应出现会话名称行" || exit 1

  tui_cleanup
TEST
