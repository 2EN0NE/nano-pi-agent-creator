#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# btw — expect TUI 测试
# 验证：扩展在 TUI 模式加载不崩、/btw 打开侧边对话覆盖层、
# 纯横线边框（ADR-0084）由 [REVIEW] 人工确认。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "btw (expect TUI mode)"

test_it "expect: 侧聊输入后恢复主输入草稿与焦点" <<'TEST'
  local preset
  preset=$(mktemp -d /tmp/btw-draft-home-XXXXXX)
  trap 'rm -rf "$preset"' EXIT
  local helper="$preset/.pi/agent/extensions/btw-draft-probe.ts"
  mkdir -p "$(dirname "$helper")"
  cp "$ROOT_DIR/test/e2e/extensions/btw/helpers/main-draft.ts" "$helper"

  tui_expect_test "btw" '
    puts "STEP_BEGIN 1 打开侧聊"
    send "\033g"
    wait_for {── btw}
    # footer 由 dim（Esc 返回）+ accent（Enter 发送）两段拼成，中间夹 ANSI；
    # pty 原文匹配不能跨色段，故分别断言两段。
    wait_for {Esc 返回}
    wait_for {Enter 发送}
    puts "STEP_OK 1"
    puts "STEP_BEGIN 2 侧聊收取输入"
    send "side-draft-before-escape"
    wait_for {side-draft-before-escape}
    send "\r"
    wait_for {Mock LLM is ready\.}
    puts "STEP_OK 2"
    puts "STEP_BEGIN 3 Esc 归还主焦点"
    send "\033"
    wait_for {保留侧边线程}
    send "\r"
    sleep 0.6
    drain_pty 20
    send -- "-still-focused"
    wait_for {main-draft-before-btw-still-focused}
    puts "STEP_OK 3"
    send "\025"
    sleep 0.3
    drain_pty 20
  ' 15 80 "" "$preset" "--no-session"

  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  tui_assert_contains 'STEP_OK 3' '侧聊草稿未覆盖主草稿，退出后主输入可继续编辑' || exit 1
  tui_cleanup
TEST

test_it "expect: F1 帮助回填侧聊命令但不提交" <<'TEST'
  tui_expect_test "btw" '
    send "/btw\r"
    wait_for {F1 帮助}
    send "draft-question?"
    wait_for {draft-question\?}
    send "\033OP"
    wait_for {Enter 回填}
    send "\033"
    wait_for {draft-question\?}
    send "\033OP"
    wait_for {Enter 回填}
    send "\r"
    wait_for {/btw }
    send -- "visible-unsent"
    wait_for {/btw visible-unsent}
    send "\025"
    sleep 0.3
    puts "STEP_OK btw-help-draft"
  ' 15 80 "" "" "--no-session"
  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  tui_assert_contains 'STEP_OK btw-help-draft' '命令回到可编辑的主输入' || exit 1
  tui_cleanup
TEST

test_it "expect: loads extension in TUI mode without crash" <<'TEST'
  tui_expect_test "btw" '
    send "/btw\r"
    sleep 3
    send "\x1b"
    sleep 1
  ' 15

  if [[ "$TUI_EXIT_CODE" -eq 0 ]] || [[ "$TUI_EXIT_CODE" -eq 124 ]]; then
    echo "PASS: TUI mode exited cleanly (code=$TUI_EXIT_CODE)"
  else
    echo "FAIL: TUI mode exited with code $TUI_EXIT_CODE (expected 0 or 124)"
    exit 1
  fi

  tui_cleanup
TEST

test_it "expect: /btw 打开侧边覆盖层且边框合规（ADR-0084）" <<'TEST'
  tui_expect_test "btw" '
    send "/btw\r"
    wait_for {── btw}
    sleep 1
    send "\033"
    sleep 1
  ' 25

  # 124 = 覆盖层未在收尾窗口内退出（Esc 只关覆盖层，仍留在会话里），与既有用例同口径
  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "── btw" "覆盖层顶边框" || exit 1
  # 纯横线范式：面板区域不得出现竖线/方角边框（树形 connector 只出现在列表里，btw 无列表）
  # 逐字符 `grep -F`：`grep -E '[┌┐└┘│]'` 在 LC_ALL=C 下按**字节**比较，
  # `─`(E2 94 80) 与 `┌`(E2 94 8C) 共享前缀 E2 94 → 合法纯横线边框会被判成方角（假红）。
  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF -e '┌' -e '┐' -e '└' -e '┘' -e '│'; then
    echo "FAIL: 覆盖层出现方角/竖线边框（违反 ADR-0084 纯横线范式）"
    strip_ansi <"$TUI_OUTPUT_FILE" | grep -nF -e '┌' -e '┐' -e '└' -e '┘' -e '│' | head -5
    exit 1
  fi
  echo "PASS: /btw 覆盖层使用纯横线边框，Esc 可退出"

  tui_cleanup
TEST
