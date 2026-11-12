#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# pi-shortcuts — expect TUI 测试
# 验证：扩展在 TUI 模式加载不崩、/shortcuts 打开快捷键编辑器、
# 纯横线边框（ADR-0084）由 [REVIEW] 人工确认。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "pi-shortcuts (expect TUI mode)"

test_it "expect: loads extension in TUI mode without crash" <<'TEST'
  tui_expect_test "pi-logger,pi-config,pi-shortcuts" '
    send "/shortcuts\r"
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

test_it "expect: /shortcuts 打开配置面板且边框合规（ADR-0084）" <<'TEST'
  tui_expect_test "pi-logger,pi-config,pi-shortcuts" '
    send "/shortcuts\r"
    sleep 3
    drain_pty 40
  ' 25

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  # 面板/编辑器必须真的打开：SettingsList 的底栏提示或配置项标题
  tui_assert_contains "快捷键" "面板应出现快捷键相关文案" || exit 1
  # 逐字符 `grep -F`（非字符类）：多字节字符类在 LC_ALL=C 下按字节比较，`─` 会被误判成 `┌`
  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF -e '┌' -e '┐' -e '└' -e '┘'; then
    echo "FAIL: 面板出现方角边框（违反 ADR-0084 纯横线范式）"
    strip_ansi <"$TUI_OUTPUT_FILE" | grep -nF -e '┌' -e '┐' -e '└' -e '┘' | head -5
    exit 1
  fi
  echo "PASS: /shortcuts 面板打开且无方角边框"

  tui_cleanup
TEST
