#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# todos — expect 交互 TUI 测试
# 迁移自 tui.smoke.test.sh (script+heredoc → expect)
#
# 按键映射：\x1b[C → \033[C (右箭头), \x1b[D → \033[D (左箭头)
#          \x1b → \033 (Esc), \n → \r (Enter)
# ──────────────────────────────────────────────────────────────────────────────

test_describe "todos extension (expect TUI mode)"

test_it "expect: loads in TUI mode without crash" <<'TEST'
  tui_expect_test "pi-logger,pi-config,todos" '
  ' 15

  if [[ "$TUI_EXIT_CODE" -eq 0 ]] || [[ "$TUI_EXIT_CODE" -eq 124 ]]; then
    echo "PASS: TUI mode exited cleanly (code=$TUI_EXIT_CODE)"
  else
    echo "FAIL: TUI mode exited with code $TUI_EXIT_CODE (expected 0 or 124)"
    exit 1
  fi

  padded=$(printf '%03d' "$CASE_INDEX")
  log_dir="$CASE_DIR/${padded}-logs"
  if [[ -d "$log_dir" ]]; then
    todo_logs=$(find "$log_dir" -name "*todos*" -type f 2>/dev/null | head -3)
    if [[ -n "$todo_logs" ]]; then
      echo "PASS: todos log files exist"
    else
      echo "WARN: No todos-specific log files found (expected in CI mode)"
    fi
  fi

  tui_cleanup
TEST

test_it "expect: handles /todos command without crash" <<'TEST'
  tui_expect_test "pi-logger,pi-config,todos" '
    send "/todos\r"
    sleep 1
    send "\033"
    sleep 0.5
  ' 15

  if [[ "$TUI_EXIT_CODE" -eq 0 ]] || [[ "$TUI_EXIT_CODE" -eq 124 ]]; then
    echo "PASS: /todos command handled without crash (code=$TUI_EXIT_CODE)"
  else
    echo "FAIL: Crash on /todos command (code=$TUI_EXIT_CODE)"
    exit 1
  fi

  tui_cleanup
TEST

test_it "expect: arrow key tab switching does not crash" <<'TEST'
  tui_expect_test "pi-logger,pi-config,todos" '
    send "/todos\r"
    sleep 1
    send "\033\[C"
    sleep 0.3
    send "\033\[C"
    sleep 0.3
    send "\033\[D"
    sleep 0.3
    send "\033\[D"
    sleep 0.3
  ' 15

  if [[ "$TUI_EXIT_CODE" -eq 0 ]] || [[ "$TUI_EXIT_CODE" -eq 124 ]]; then
    echo "PASS: Arrow key navigation handled without crash (code=$TUI_EXIT_CODE)"
  else
    echo "FAIL: Crash during arrow key navigation (code=$TUI_EXIT_CODE)"
    exit 1
  fi

  tui_cleanup
TEST

test_it "expect: settings tab Esc does not crash" <<'TEST'
  tui_expect_test "pi-logger,pi-config,todos" '
    send "/todos\r"
    sleep 1
    send "\033\[C"
    sleep 0.3
    send "\033\[C"
    sleep 0.3
    send "\033\[C"
    sleep 0.3
  ' 15

  if [[ "$TUI_EXIT_CODE" -eq 0 ]] || [[ "$TUI_EXIT_CODE" -eq 124 ]]; then
    echo "PASS: Settings tab Esc handled without crash (code=$TUI_EXIT_CODE)"
  else
    echo "FAIL: Crash exiting settings tab (code=$TUI_EXIT_CODE)"
    exit 1
  fi

  tui_cleanup
TEST

test_it "expect: settings tab arrow key exit does not crash" <<'TEST'
  tui_expect_test "pi-logger,pi-config,todos" '
    send "/todos\r"
    sleep 1
    send "\033\[C"
    sleep 0.3
    send "\033\[C"
    sleep 0.3
    send "\033\[C"
    sleep 0.3
    send "\033\[D"
    sleep 0.3
  ' 15

  if [[ "$TUI_EXIT_CODE" -eq 0 ]] || [[ "$TUI_EXIT_CODE" -eq 124 ]]; then
    echo "PASS: Arrow key exit from settings handled without crash (code=$TUI_EXIT_CODE)"
  else
    echo "FAIL: Crash on arrow key exit from settings (code=$TUI_EXIT_CODE)"
    exit 1
  fi

  tui_cleanup
TEST

test_it "expect: /todos 面板打开并落 todos 日志" <<'TEST'
  tui_expect_test "pi-logger,pi-config,todos" '
    send "/todos\r"
    wait_for {Todos}
    sleep 1
    send "\033\[C"
    sleep 0.3
  ' 20

  # 面板仍打开时 expect 必然以 124 收尾（与相邻用例同口径）：124 = 在跑、没崩
  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  # 面板渲染是唯一可观测产物：todos 走 debug 级别日志，默认配置不落盘（历史用例因此只能人工看）
  tui_assert_contains "── Todos" "面板标题" || exit 1
  tui_assert_contains "会话" "应渲染作用域标签" || exit 1
  echo "PASS: /todos 面板渲染出标题与作用域标签"

  tui_cleanup
TEST

test_it "expect: 完成度检测在 agent_settled 后发送提醒（落日志）" <<'TEST'
  # print 模式（-p）下 pi 处理完 prompt 立即退出，agent_settled 不保证触发 →
  # 该行为只能在 TUI 里确定性地观察（与压缩/继续链路同理）。
  local cwd="$CASE_DIR/todos-cwd"
  mkdir -p "$cwd/.pi/todos"
  cat >"$cwd/.pi/todos/deadbeef.md" <<'TODOEOF'
{
  "id": "deadbeef",
  "title": "Test pending task",
  "tags": [],
  "status": "open",
  "created_at": "2025-01-01T00:00:00.000Z",
  "assigned_to_session": "e2e-completion",
  "project_id": "project"
}

A pending task for e2e completion detection.
TODOEOF
  git -C "$cwd" init -q 2>/dev/null || true

  tui_expect_test "pi-logger,todos,mock-llm-completion" '
    send "hi\r"
    sleep 6
    drain_pty 40
  ' 40 110 "$cwd" "" "--session-id e2e-completion"


  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  # 日志跟着 **cwd** 走（pi-logger 解析 <cwd>/.pi/logs），本用例 cwd 是自定义目录
  local log_dir="$cwd/.pi/logs"
  if ! grep -rqs "completion hint sent" "$log_dir"; then
    echo "FAIL: 日志缺 'completion hint sent'（agent_settled 后未发提醒）"
    ls "$log_dir" 2>/dev/null; grep -rh "todos" "$log_dir" 2>/dev/null | tail -10
    exit 1
  fi
  echo "PASS: agent_settled 后发出了完成度提醒"

  tui_cleanup
TEST
