#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# prompt-editor — expect TUI 测试
# 迁移自 tui.smoke.test.sh (script+heredoc → expect)
# ──────────────────────────────────────────────────────────────────────────────

test_describe "prompt-editor extension (expect TUI mode)"

test_it "expect: /prompt command triggers without crash" <<'TEST'
  tui_expect_test "pi-logger,prompt-editor" '
    send "/prompt\r"
    sleep 3
  ' 15

  if [[ "$TUI_EXIT_CODE" -eq 0 ]] || [[ "$TUI_EXIT_CODE" -eq 124 ]]; then
    echo "PASS: /prompt TUI exited cleanly (code=$TUI_EXIT_CODE)"
  else
    echo "FAIL: /prompt TUI exited with code $TUI_EXIT_CODE (expected 0 or 124)"
    exit 1
  fi

  tui_assert_contains "prompt" "Prompt-editor extension should appear in output"
  tui_cleanup
TEST

test_it "expect: shows prompt-editor in TUI extension list" <<'TEST'
  tui_expect_test "pi-logger,prompt-editor" '
    send "/prompt\r"
    sleep 3
  ' 15

  tui_assert_contains "pi-logger" "pi-logger should be in extension list"
  tui_assert_contains "prompt-editor" "prompt-editor should be in extension list"

  local padded=$(printf '%03d' "$CASE_INDEX")
  local log_dir="$CASE_DIR/${padded}-logs"
  if [[ -d "$log_dir" ]]; then
    local log_files=$(find "$log_dir" -name "*.log" -type f 2>/dev/null | head -5)
    if [[ -n "$log_files" ]]; then
      echo "PASS: Log files exist:"
      echo "$log_files"
    else
      echo "WARN: No log files found in $log_dir"
    fi
  else
    echo "WARN: No logs directory captured"
  fi

  tui_cleanup
TEST

test_it "expect: /prompt 打开组装面板并列出组件" <<'TEST'
  tui_expect_test "pi-logger,prompt-editor" '
    send "/prompt\r"
    wait_for {preset · instructions}
    sleep 1
    send "\033"
    sleep 1
  ' 25

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "preset · instructions" "面板标题（ADR-0139 的 插件名 · 面板名）" || exit 1
  # 组件列表非空：至少要渲染出「详情/预览」之外的已知组件名（AGENTS.md 恒在）
  tui_assert_contains "AGENTS" "组件列表应列出已加载组件" || exit 1
  echo "PASS: /prompt 面板渲染标题与组件列表，Esc 可退出"

  tui_cleanup
TEST

# 注：方向键响应（含应用模式 \x1bOB/\x1bOA 序列）由 headless 测试覆盖：
#   test/vitest/extensions/prompt-editor.keys.test.ts
# 原因：expect 裸 PTY 环境下 pi-tui 对 theme 渲染组件的移动后重绘存在调度限制
#       （doRender 不触发），屏幕断言不可靠；headless 直接驱动 handleInput 更可靠。
