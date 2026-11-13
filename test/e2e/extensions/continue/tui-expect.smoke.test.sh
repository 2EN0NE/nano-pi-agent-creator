#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# continue 扩展 — expect TUI 测试（隐形续跑 + 事件条目）
#
# 契约（ADR-0107 / ADR-0108，替换 pi-invisible-continue）：
#   ① `/continue` 触发一次真实 turn，但**模型收到的上下文里没有新增文本**
#      （marker 是空 content + display:false，被 pi-eventlog 的中央过滤摘掉）
#   ② 会话里留下**一条** `resume` 事实，派生归类为 `human/plugin`
#   ③ `/eventlog` 把 ①② 读回来（只读面证明事实层可用）
#   ④ 快捷键与命令产出不同的 channel（本用例只覆盖命令面，快捷键由单测钉）
#
# 为什么必须 TUI：`/continue` 是交互命令，且 `-p` 打印模式处理完 prompt 立即退出，
# 无法观察「命令触发的新 turn」。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "continue extension (expect TUI mode)"

test_it "expect: /continue 隐形续跑 + 事件条目 + 归类 human/plugin" <<'TEST'
  # 打开事实写入（沙箱默认 off，见 pi-home-guard.sh）；记录每次请求的模型上下文
  export PI_EVENTLOG=on
  export MOCK_LLM_RECORD_CONTEXT=1

  tui_expect_test "pi-logger,pi-eventlog,continue,mock-llm" '
    send "hi\r"
    sleep 5
    drain_pty 40
    send "/continue\r"
    sleep 5
    drain_pty 40
    send "/eventlog\r"
    sleep 3
    drain_pty 40
  ' 45 110

  local P=0 F=0

  # ① 无文本泄漏：marker 若未被过滤，会变成一条空 user 消息
  if grep -q "empty-user=true" "$TUI_OUTPUT_FILE" 2>/dev/null; then
    F=$((F+1)); echo "[FAIL] 隐形 marker 泄漏进模型上下文（empty-user=true）"
  else
    P=$((P+1)); echo "[PASS] 模型上下文无隐形 marker 泄漏"
  fi

  # ① 续跑真的发生了：用户 1 次 prompt + 续跑 1 次 = 至少 2 次 provider 调用
  local calls=$(grep -ac "mock-llm-context" "$TUI_OUTPUT_FILE" 2>/dev/null || echo 0)
  echo "[INFO] mock-llm call count=$calls"
  if [ "$calls" -ge 2 ] 2>/dev/null; then
    P=$((P+1)); echo "[PASS] /continue 触发了一次新的 provider 调用"
  else
    F=$((F+1)); echo "[FAIL] /continue 未触发新 turn（call count=$calls）"
  fi

  # ②③ 事实层 + 只读面：/eventlog 读回本条事实并派生 human/plugin
  if tui_assert_contains "本会话事件条目" "eventlog 只读面"; then
    P=$((P+1))
  else
    F=$((F+1))
  fi
  if tui_assert_contains "human/plugin" "归类应为 human/plugin（人敲命令、插件执行）"; then
    P=$((P+1))
  else
    F=$((F+1))
  fi

  tui_cleanup

  echo "[RESULT] $P passed, $F failed"
  [ "$F" -eq 0 ] || exit 1
TEST