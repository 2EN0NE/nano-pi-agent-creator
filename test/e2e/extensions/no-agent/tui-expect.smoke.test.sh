#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# no-agent-confirm — TUI 端到端（ADR-0161）
#
# 单段生效：带 `--no-agent-confirm` 即生效（没有 arm，也没有专用面板）。
# 五条用例互为锁：
#   ① 正向（声明式默认值 → 真的不弹）＋② 反向（没带 flag 仍弹）＋③ 救援（`/no-agent off` 后恢复弹框）
#   ④ **对抗**（绕过 selector 直调 `ctx.ui.confirm` → 收口立即返回，且跳过计数 +1）
#   ⑤ 反向的对抗（`/no-agent off` 后同一扩展真的弹框 → 收口可关，不是焊死的）
# ④/⑤ 是针对 ADR-0161 D3「共享 ctx.ui 只包一处」的端到端证据：①②③ 全走 `noAgentDefault`
# 声明路径，收口整体失效时它们照样全绿，不能作为证据。
# 仅 mock LLM（CI 注入 mock-llm），其余 Pi API 全走真实路径；`/new` 不需要模型调用。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "no-agent-confirm (expect TUI mode)"

# shellcheck disable=SC2034 # 两个变量在引号 heredoc（'TEST'）内被引用，shellcheck 不解析其内容
EXT_LIST="selector,confirm-destructive,dirty-repo-guard,pi-logger,no-agent-rogue-dialog"
# shellcheck disable=SC2034
FLAG="--no-agent-confirm"

test_it "生效期: /new 不弹确认框，并留下 skip-with-default 日志" <<'TEST'
  tui_expect_test "$EXT_LIST" '
    send "/new\r"
    sleep 4
  ' 60 80 "" "" "$FLAG"

  local logs_dir
  logs_dir="$(dirname "$TUI_OUTPUT_FILE")/.pi/logs"

  tui_assert_not_contains "Clear session" "生效期不应出现 Clear session 对话框"
  tui_assert_contains "no-agent" "状态栏应显示 | no-agent"

  if grep -q "skip-with-default kind=showConfirm title=Clear session?" "$logs_dir"/no-agent_*.log 2>/dev/null; then
    echo "PASS: 日志记录了 skip-with-default（采用声明式默认放行）"
  else
    echo "FAIL: 未在 $logs_dir 找到 skip-with-default 记录"
    tail -20 "$logs_dir"/no-agent_*.log 2>/dev/null
    tui_cleanup
    exit 1
  fi

  tui_cleanup
TEST

test_it "未带 flag: /new 仍弹确认框（反向保护）" <<'TEST'
  tui_expect_test "$EXT_LIST" '
    send "/new\r"
    sleep 4
  ' 60 80

  tui_assert_contains "Clear session" "未带 flag 时应仍弹出 Clear session 确认框"
  echo "PASS: 未带 flag 时确认框仍在（保护未失效）"

  tui_cleanup
TEST

test_it "救援: /no-agent off 后 /new 重新需要人工确认（收口可关）" <<'TEST'
  tui_expect_test "$EXT_LIST" '
    send "/no-agent off\r"
    sleep 2
    send "/new\r"
    sleep 4
  ' 60 80 "" "" "$FLAG"

  tui_assert_contains "Clear session" "/no-agent off 后必须恢复人工确认"
  echo "PASS: /no-agent off 后确认框恢复（不是焊死的）"

  local logs_dir
  logs_dir="$(dirname "$TUI_OUTPUT_FILE")/.pi/logs"
  if grep -q "suspend" "$logs_dir"/no-agent_*.log 2>/dev/null; then
    echo "PASS: 日志记录了 suspend"
  else
    echo "FAIL: 未找到 suspend 记录"
    tui_cleanup
    exit 1
  fi

  tui_cleanup
TEST

# ══════════════════════════════════════════════════════════════════════════════
# 对抗用例（ADR-0161 D3 / 验证方式）：证明收口本身，而不是声明式默认值
# ══════════════════════════════════════════════════════════════════════════════

test_it "对抗: 生效期直调 ctx.ui.confirm 立即返回，且跳过计数 +1（收口兜底）" <<'TEST'
  tui_expect_test "$EXT_LIST" '
    send "/rogue-dialog\r"
    sleep 3
    send "/no-agent\r"
    sleep 2
  ' 60 80 "" "" "$FLAG"

  # 立即返回 = 没人按键也拿到了结果；挂起的话这里永远等不到这行
  tui_assert_contains "rogue-confirm-returned=false" "生效期 confirm 应直接返回 false"
  tui_assert_not_contains "ROGUE CONFIRM" "对话框不应真的渲染出来（收口已拦下）"
  # 跳过计数由收口（而不是调用点）累加：证明拦住它的是共享 ctx.ui 上的那把闸
  tui_assert_contains "本会话已跳过 1 次" "收口应记一次跳过"
  echo "PASS: 收口拦下了绕过 selector 的直接调用"

  tui_cleanup
TEST

test_it "对抗反向: /no-agent off 后同一扩展真的弹框（收口可关）" <<'TEST'
  tui_expect_test "$EXT_LIST" '
    send "/no-agent off\r"
    sleep 2
    send "/rogue-dialog\r"
    wait_for {ROGUE CONFIRM}
    # 在对话框仍打开时观察 1s：扩展若提前返回会打印 rogue-confirm-returned。
    # 不能等 tui_expect_test 收尾后再查全文——收尾会用 ESC 取消弹框，届时扩展正常
    # 返回并打印该标记，把「真的挂住了」的断言误判成失败（CI 2 核上必然踩到）。
    set __saved_timeout $timeout
    set timeout 1
    expect {
      -re {rogue-confirm-returned} { puts "FAIL_MARKER reason=early-return"; flush stdout; exit 1 }
      timeout { puts "STEP_OK still-blocked"; flush stdout }
    }
    set timeout $__saved_timeout
  ' 60 80 "" "" "$FLAG"

  tui_assert_contains "ROGUE CONFIRM" "/no-agent off 后同一扩展必须真的弹出对话框"
  tui_assert_contains "STEP_OK still-blocked" "对话框未应答前不应返回（证明真的挂住了）"
  echo "PASS: 收口是可关的，不是焊死的"

  tui_cleanup
TEST
