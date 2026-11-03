#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# btw — expect TUI 测试
# 验证：扩展在 TUI 模式加载不崩、/btw 打开侧边对话覆盖层、
# 纯横线边框（ADR-0023）由 [REVIEW] 人工确认。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "btw (expect TUI mode)"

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

test_it "expect: /btw 打开侧边覆盖层且边框合规（ADR-0023）" <<'TEST'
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
    echo "FAIL: 覆盖层出现方角/竖线边框（违反 ADR-0023 纯横线范式）"
    strip_ansi <"$TUI_OUTPUT_FILE" | grep -nF -e '┌' -e '┐' -e '└' -e '┘' -e '│' | head -5
    exit 1
  fi
  echo "PASS: /btw 覆盖层使用纯横线边框，Esc 可退出"

  tui_cleanup
TEST
