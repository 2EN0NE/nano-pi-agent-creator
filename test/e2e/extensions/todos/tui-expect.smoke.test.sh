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

# ──────────────────────────────────────────────────────────────────────────────
# 完成判定（ADR-0162）：judge 模式走真实 classifier 传输路径，只替换外部模型
# （test/e2e/helpers/fake-todo-judge.ts 注册一个假判定模型 provider）。
#
# 为什么必须 TUI：判定只在有人值守时启用（isAttended = ctx.hasUI + 未开免确认），
# `-p` 打印模式 hasUI=false，判定会被跳过——那是被测行为的一部分。
# ──────────────────────────────────────────────────────────────────────────────

# preset_judge_home <目录> <todos 配置 JSON> [ui-decision 配置 JSON]
preset_judge_home() {
  local dir="$1"
  local judge_config="$2"
  local gate_config="${3:-}"
  mkdir -p "$dir/.pi/agent/extensions-data/todos"
  printf '%s\n' "$judge_config" >"$dir/.pi/agent/extensions-data/todos/config.json"
  if [[ -n "$gate_config" ]]; then
    mkdir -p "$dir/.pi/agent/extensions-data/ui-decision"
    printf '%s\n' "$gate_config" >"$dir/.pi/agent/extensions-data/ui-decision/config.json"
  fi
}

# seed_judge_todo <cwd> <session-id>：预置一条属于该会话的未完成待办
seed_judge_todo() {
  local cwd="$1"
  local session="$2"
  mkdir -p "$cwd/.pi/todos"
  cat >"$cwd/.pi/todos/c0ffee11.md" <<TODOEOF
{
  "id": "c0ffee11",
  "title": "跑一遍 e2e",
  "tags": [],
  "status": "open",
  "created_at": "2026-12-01T00:00:00.000Z",
  "assigned_to_session": "$session",
  "project_id": "project"
}

跑一遍 e2e 并确认退出码。
TODOEOF
  git -C "$cwd" init -q 2>/dev/null || true
}

test_it "expect: judge 命中 → 判定模型直接写完成并留痕（ADR-0162 D3/D4）" <<'TEST'
  local cwd="$CASE_DIR/judge-cwd"
  local preset="$CASE_DIR/judge-preset"
  seed_judge_todo "$cwd" "e2e-judge"
  preset_judge_home "$preset" '{"completionJudge":"judge","completionJudgeThreshold":0.9,"completionJudgeProvider":"fake-judge","completionJudgeId":"fake-1"}'

  export FAKE_JUDGE_PROBABILITY=0.95
  export FAKE_JUDGE_MARK="$CASE_DIR/judge-calls.txt"

  # 等「效果」而不是等固定秒数：判定是异步的（含 3s 硬超时），固定 sleep 在机器忙时
  # 会在写盘前杀进程，表现为「模型被调过一次但文件没变」的假红（实测过）。
  tui_expect_test "pi-logger,todos,mock-llm-completion,fake-todo-judge" '
    send "hi\r"
    wait_for {All done}
    wait_for {判定模型已完成}
    sleep 1
    drain_pty 30
  ' 40 110 "$cwd" "$preset" "--session-id e2e-judge"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  local todo_file="$cwd/.pi/todos/c0ffee11.md"
  grep -q '"status": "done"' "$todo_file" || { echo "FAIL: 待办未被自动完成"; sed -n '1,12p' "$todo_file"; exit 1; }
  grep -q '"resolved_by": "policy"' "$todo_file" || { echo "FAIL: 缺 resolved_by=policy"; exit 1; }
  grep -q '"resolved_at":' "$todo_file" || { echo "FAIL: 缺 resolved_at（GC 口径依赖）"; exit 1; }
  grep -q 'auto-done: fake-judge/fake-1' "$todo_file" || { echo "FAIL: 正文缺自动完成注释"; exit 1; }
  [[ -s "$FAKE_JUDGE_MARK" ]] || { echo "FAIL: 判定模型一次都没被调用"; exit 1; }
  grep -rqs "judge auto-resolved" "$cwd/.pi/logs" || { echo "FAIL: 日志缺 judge auto-resolved"; exit 1; }
  echo "PASS: 判定命中 → 文件留痕 + 日志可查"

  tui_cleanup
TEST

test_it "expect: judge 未达阈值 → 静默（不写完成，也不退回提醒）" <<'TEST'
  local cwd="$CASE_DIR/judge-low-cwd"
  local preset="$CASE_DIR/judge-low-preset"
  seed_judge_todo "$cwd" "e2e-judge-low"
  preset_judge_home "$preset" '{"completionJudge":"judge","completionJudgeThreshold":0.9,"completionJudgeProvider":"fake-judge","completionJudgeId":"fake-1"}'

  export FAKE_JUDGE_PROBABILITY=0.3
  export FAKE_JUDGE_MARK="$CASE_DIR/judge-low-calls.txt"

  tui_expect_test "pi-logger,todos,mock-llm-completion,fake-todo-judge" '
    send "hi\r"
    wait_for {All done}
    sleep 6
    drain_pty 30
  ' 40 110 "$cwd" "$preset" "--session-id e2e-judge-low"

  local todo_file="$cwd/.pi/todos/c0ffee11.md"
  grep -q '"status": "done"' "$todo_file" && { echo "FAIL: 不该自动完成却写了 done"; exit 1; }
  [[ -s "$FAKE_JUDGE_MARK" ]] || { echo "FAIL: 前置过滤命中时应调用模型"; exit 1; }
  if grep -rqs "completion hint sent" "$cwd/.pi/logs"; then
    echo "FAIL: 未达阈值应当静默，却退回了提醒"
    exit 1
  fi
  echo "PASS: 未达阈值 → 不写、不提醒"

  tui_cleanup
TEST

test_it "expect: 总控停用 → 零请求、零自动写入（ADR-0162 D5）" <<'TEST'
  local cwd="$CASE_DIR/judge-gate-cwd"
  local preset="$CASE_DIR/judge-gate-preset"
  seed_judge_todo "$cwd" "e2e-judge-gate"
  preset_judge_home "$preset" \
    '{"completionJudge":"judge","completionJudgeThreshold":0.9,"completionJudgeProvider":"fake-judge","completionJudgeId":"fake-1"}' \
    '{"epoch":"e2e-epoch","capabilities":{"todos:completion-judge":{"allowed":false,"generation":"g1"}}}'

  export FAKE_JUDGE_PROBABILITY=0.95
  export FAKE_JUDGE_MARK="$CASE_DIR/judge-gate-calls.txt"

  tui_expect_test "pi-logger,ui-decision,todos,mock-llm-completion,fake-todo-judge" '
    send "hi\r"
    wait_for {All done}
    sleep 6
    drain_pty 30
  ' 40 110 "$cwd" "$preset" "--session-id e2e-judge-gate"

  local todo_file="$cwd/.pi/todos/c0ffee11.md"
  grep -q '"status": "done"' "$todo_file" && { echo "FAIL: 总控停用仍自动完成"; exit 1; }
  if [[ -s "$FAKE_JUDGE_MARK" ]]; then
    echo "FAIL: 总控停用后仍在调用判定模型"
    exit 1
  fi
  grep -rqs "ui-decision disabled" "$cwd/.pi/logs" || { echo "FAIL: 日志未记录总控停用导致跳过"; exit 1; }
  echo "PASS: 总控停用 → 零请求、零写入、留痕可查"

  tui_cleanup
TEST
