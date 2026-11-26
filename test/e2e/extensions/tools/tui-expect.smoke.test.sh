#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# tools — expect TUI 测试（/tools = preset 的子工具，扩展名是 `preset`）
#
# 历史坑（已修）：用例曾用扩展名 `tools`，tui_copy_extensions 的 fallback 只会把
# `extensions/meta/preset/tools.ts` 这一个**片段文件**拷进沙箱 → `Cannot find module './chain.js'`，
# 于是三条用例都是在「扩展根本没加载」的前提下失败。`/tools` 由 preset 注册，沙箱必须拷整个 preset 目录。
#
# 断言口径：不看「没崩就行」，而看 (1) 面板标题与启用计数、(2) 回车切换后计数确实减一且
# 落 `tools applied` 日志、(3) Esc 关闭后输入路径仍然可用（再开 /preset 面板）。
# 策略链在 harness 里默认关闭（test/e2e/helpers/pi-home-guard.sh），所以「无 preset → 不锁定」是确定前提。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "tools extension (preset /tools subcommand, expect TUI mode)"

test_it "expect: /tools 面板渲染真实工具清单与启用计数" <<'TEST'
  tui_expect_test "pi-logger,preset" '
    send_and_wait "/tools\r" {Enabled tools:}
    drain_pty 40
  ' 30 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /tools TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  tui_assert_contains "Tool Configuration" "面板标题" || exit 1

  # 计数必须是真值：N/M，且 0 < N <= M（占位/空实现会给出 0/0）
  local counts en tot
  counts=$(strip_ansi <"$TUI_OUTPUT_FILE" | grep -oE "Enabled tools: [0-9]+/[0-9]+" | tail -1)
  if [[ -z "$counts" ]]; then
    echo "FAIL: 未见「Enabled tools: N/M」计数行"; exit 1
  fi
  en=${counts#*: }; en=${en%%/*}; tot=${counts##*/}
  if [[ "$en" -le 0 || "$tot" -lt "$en" ]]; then
    echo "FAIL: 计数不合法: $counts"; exit 1
  fi
  echo "PASS: 启用计数 = $counts"

  # 链已关闭 → 不应出现预设锁定标记（出现即说明 preset 状态泄漏进 /tools）
  tui_assert_not_contains "预设锁定" "无 preset 时 /tools 不应被锁定" || exit 1
  # 内置工具在清单里（启用项带 • 前缀；禁用项只有缩进）
  tui_assert_contains "• read" "已启用工具应带选中标记" || exit 1

  tui_cleanup
TEST

test_it "expect: 回车切换工具会改变生效集并落日志" <<'TEST'
  tui_expect_test "pi-logger,preset" '
    send_and_wait "/tools\r" {Enabled tools:}
    drain_pty 20
    send "\r"
    sleep 1
    drain_pty 20
    send "\033"
    sleep 1
    drain_pty 20
  ' 30 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  local before after
  before=$(strip_ansi <"$TUI_OUTPUT_FILE" | grep -oE "Enabled tools: [0-9]+/[0-9]+" | head -1)
  after=$(strip_ansi <"$TUI_OUTPUT_FILE" | grep -oE "Enabled tools: [0-9]+/[0-9]+" | tail -1)
  if [[ -z "$before" || -z "$after" ]]; then
    echo "FAIL: 切换前后缺少计数行（before=$before after=${after}）"; exit 1
  fi
  local b a
  b=${before#*: }; b=${b%%/*}; a=${after#*: }; a=${a%%/*}
  if [[ "$a" -ne $((b - 1)) ]]; then
    echo "FAIL: 回车应关掉 1 个工具（$before → ${after}）"; exit 1
  fi
  echo "PASS: 切换后生效集 $before → $after"

  # 落盘证据：面板写操作与关闭都留了日志（文件驱动，不靠屏幕抖动）
  local padded log_dir
  padded=$(printf '%03d' "$CASE_INDEX")
  log_dir="$CASE_DIR/${padded}-logs"
  if ! grep -rqs "tools applied" "$log_dir"; then
    echo "FAIL: 日志缺 tools applied（切换未写活动集）"; exit 1
  fi
  if ! grep -rqs "tools config closed" "$log_dir"; then
    echo "FAIL: 日志缺 tools config closed（Esc 未走到 onCancel）"; exit 1
  fi
  echo "PASS: 日志记录了 tools applied / tools config closed"

  tui_cleanup
TEST

test_it "expect: Esc 关闭面板后输入路径仍可用（无残留覆盖层）" <<'TEST'
  tui_expect_test "pi-logger,preset" '
    send_and_wait "/tools\r" {Enabled tools:}
    drain_pty 20
    send "\033"
    sleep 1
    drain_pty 20
    send_and_wait "/preset\r" {选择预设}
    drain_pty 40
  ' 40 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  # Esc 之后还能用斜杠命令打开另一个面板 → 覆盖层已关、主输入未被吞
  tui_assert_contains "选择预设" "Esc 后 /preset 面板应正常打开" || exit 1
  echo "PASS: Esc 关闭 /tools 后命令面板仍可用"

  tui_cleanup
TEST
