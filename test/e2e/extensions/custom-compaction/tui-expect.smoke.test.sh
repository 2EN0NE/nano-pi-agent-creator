#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# custom-compaction — expect TUI 测试
# 验证：扩展在 TUI 模式加载不崩、/custom-compaction-setting 打开面板、
# 纯横线边框（ADR-0084）由 [REVIEW] 人工确认。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "custom-compaction (expect TUI mode)"

test_it "expect: loads extension in TUI mode without crash" <<'TEST'
  tui_expect_test "custom-compaction" '
    send "/custom-compaction-setting\r"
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

  tui_assert_contains "custom-compaction" "Extension name in TUI output"
  tui_cleanup
TEST

test_it "expect: 设置面板渲染纯横线边框（ADR-0084）" <<'TEST'
  tui_expect_test "custom-compaction" '
    send "/custom-compaction-setting\r"
    wait_for {── custom-compaction}
    sleep 1
    drain_pty 40
  ' 25

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "── custom-compaction" "面板顶边框" || exit 1
  # 逐字符 `grep -F`（非字符类）：多字节字符类在 LC_ALL=C 下按字节比较，`─` 会被误判成方角
  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF -e '╭' -e '╮' -e '╰' -e '╯' -e '┌' -e '┐' -e '└' -e '┘' -e '│'; then
    echo "FAIL: 出现圆角/方角/竖线边框（违反 ADR-0084）"
    strip_ansi <"$TUI_OUTPUT_FILE" | grep -nF -e '╭' -e '╮' -e '╰' -e '╯' -e '┌' -e '┐' -e '└' -e '┘' -e '│' | head -5
    exit 1
  fi
  echo "PASS: 设置面板为纯横线边框"

  tui_cleanup
TEST

test_it "expect: Esc 关闭设置面板后输入路径可用，日志无 ERROR" <<'TEST'
  # wait_for 的标记必须是**覆盖层独有**的（顶边框 `── custom-compaction`）：
  # 用裸 `custom-compaction` 会命中启动横幅 `[Extensions] custom-compaction, mock-llm`，
  # 于是「第二次打开」在面板从未重开时也会通过（空断言）。
  # expect 的 `expect` 是**增量读流**，标记被消费后不会重复命中 → 每次 send 后仍能等到标记
  # 就等于「这次 send 之后确实新画了一帧面板」。
  tui_expect_test "custom-compaction" '
    send "/custom-compaction-setting\r"
    wait_for {── custom-compaction}
    sleep 1
    send "\033"
    sleep 1
    drain_pty 20
    send "/custom-compaction-setting\r"
    wait_for {── custom-compaction}
    sleep 1
    send "\033"
    sleep 1
  ' 30

  # 124：面板/会话未在收尾窗口内退出（本用例只验开关与输入路径，与其它 TUI 用例同口径）
  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  # 二次打开成功 → 覆盖层确实关闭、主输入未被吞。
  # 只数**覆盖层独有**标记；`── custom-compaction` 在面板关闭时不出现在主视图里。
  # 必须用 `grep -o | wc -l`（数**出现次数**）：fullscreen 的帧之间没有换行（靠 CUP 光标定位），
  # 两次打开会落在同一「行」上，`grep -c` 只会数出 1。
  local hits=$(strip_ansi <"$TUI_OUTPUT_FILE" | grep -o "── custom-compaction" | wc -l | tr -d ' ')
  if [[ "$hits" -lt 2 ]]; then
    echo "FAIL: 面板未能二次打开（覆盖层标记出现 $hits 次）"; exit 1
  fi

  local padded log_dir
  padded=$(printf '%03d' "$CASE_INDEX")
  log_dir="$CASE_DIR/${padded}-logs"
  if grep -rqs "\[ERROR\]" "$log_dir"; then
    echo "FAIL: 日志出现 ERROR"; grep -rh "\[ERROR\]" "$log_dir" | head -5; exit 1
  fi
  echo "PASS: 面板可反复开关，且日志无 ERROR"

  tui_cleanup
TEST

# ── Test 4: Invisible continue 完整链路（P0）──────────────────
# 验证「压缩成功 → 发送隐形 marker → context hook 过滤 → LLM 零文本 → 新 turn 恢复」。
#
# 为什么用 TUI 模式（pi -a）而非 --no-session：
#   ctx.compact() 是 fire-and-forget，--no-session 下 pi 处理完 prompt 立即退出，
#   摘要→onComplete 异步链来不及完成（日志只见 "Proactive compaction triggered"，
#   无 onComplete/onError）。TUI 交互模式 pi 不退出，压缩能完整跑完。
#
# 为什么发 12 个 prompt：Pi 的 prepareCompaction 用 keepRecentTokens=20000 从后往前
# 累积找切分点。单条超长 user 消息会把切分点顶到第一条消息，messagesToSummarize 为空
# （"Nothing to compact"）。多条 user 消息（每条 <20000 tokens）累积 >20000 后，
# 切分点落在中间，才有可摘要的历史。
test_it "expect: invisible continue full chain (marker filtered, zero text)" <<'TEST'
  export MOCK_LLM_RECORD_CONTEXT=1
  local TH=$(mktemp -d /tmp/cc-inv-XXXXXX)

  # 手动搭沙箱（复用 tui 辅助，避免 tui_expect_test 在 spawn 前无法注入 config）
  # 隐形 marker 的过滤已集中到 pi-eventlog（ADR-0108），沙箱必须带上它，否则 marker 不会被过滤
  tui_copy_extensions "$TH/.pi/extensions" "custom-compaction,pi-eventlog,pi-logger,mock-llm"
  mkdir -p "$TH/.pi/logs"
  tui_setup_sandbox_home "$TH"

  # 配置：autoContinue + injectContinueText=false（隐形 continue）+ 1% 阈值
  mkdir -p "$HOME/.pi/agent/extensions-data/custom-compaction"
  printf '%s' '{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":1},"mechanism":{"type":"summarize"},"prompt":"","autoContinue":true,"injectContinueText":false,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}}' \
    > "$HOME/.pi/agent/extensions-data/custom-compaction/config.json"

  # 12 个 prompt（每个 ~2750 tokens），积累多轮消息供压缩切分
  local n
  for n in $(seq 1 12); do
    {
      printf 'Prompt %s: ' "$n"
      for _ in $(seq 1 100); do
        printf 'The quick brown fox jumps over the lazy dog while the slow turtle reads ancient scrolls in the morning light. '
      done
    } > "$TH/prompt$n.txt"
  done

  # 生成 expect 脚本：逐条发送 prompt，等待压缩 + 隐形 continue 跑完
  export TH
  {
    echo '#!/usr/bin/env expect'
    echo 'set timeout 120'
    echo 'log_user 1'
    echo 'set stty_init "cols 80 rows 24"'
    echo 'cd $env(TH)'
    echo 'spawn pi -a'
    # 就绪：读走输出直到静默 1s，**且**已见 alt screen（`[?1049h`）。
    # 两个条件缺一不可（见 docs/e2e-performance.md §2.1「就绪门」）：
    #   ① 不要写「状态栏正则就绪」——本路径实测永不匹配；
    #   ② alt-screen 是必要条件——静默若落在 `[?1049h` 之前，首条 prompt 会被 pi 丢掉
    #      （CI 上表现为整例坐满超时的两态红）。
    #   ③ body 必须多行写——单行会被 expect 当成单个 glob 模式，超时动作也不跑。
    echo 'set __saw_alt 0'
    echo 'set __deadline [expr {[clock seconds] + 30}]'
    echo 'while {[clock seconds] < $__deadline} {'
    echo '  set timeout 1'
    echo '  expect {'
    echo '    -re {\x1b\[\?1049h} { set __saw_alt 1; exp_continue }'
    echo '    -re {.+} { exp_continue }'
    echo '    timeout { if {$__saw_alt} { break } }'
    echo '  }'
    echo '}'
    echo 'if {!$__saw_alt} { puts "\[tui-warn\] 就绪门超时：30s 内未见 alt-screen，后续 prompt 可能被丢弃"; flush stdout }'
    echo 'set timeout 120'
    echo 'sleep 1'
    for n in $(seq 1 12); do
      echo "send \"[exec cat \$env(TH)/prompt$n.txt]\\r\""
      echo 'sleep 4'
    done
    echo 'sleep 15'
    echo 'send "/quit\r"'
    echo 'sleep 2'
    echo 'expect {'
    echo '  eof { }'
    echo '  timeout { exit 124 }'
    echo '}'
  } > "$TH/test.exp"
  chmod +x "$TH/test.exp"

  set +e
  expect "$TH/test.exp" > "$TH/tui.log" 2>&1
  set -e

  # 日志落点与 smoke 的 find_cc_log 一致：cwd($TH) 与隔离 HOME 两个位置
  local ext_log=$(ls -t "$TH"/.pi/logs/custom-compaction_*.log "$HOME"/.pi/logs/custom-compaction_*.log 2>/dev/null | grep -vE '_lab_|_config_' | head -1)
  echo "=== Log: $ext_log ==="
  [ -n "$ext_log" ] && grep -E "Compaction completed|Auto-continue|invisible marker" "$ext_log" || echo "(no ext log)"

  local P=0 F=0
  # 1. 压缩成功 + 隐形 marker 发送（确定性，非 REVIEW）
  if [ -n "$ext_log" ] && grep -q "Auto-continue: sending invisible marker" "$ext_log" 2>/dev/null; then
    P=$((P+1)); echo "[PASS] invisible marker sent after compaction"
  else
    F=$((F+1)); echo "[FAIL] invisible marker not sent (compaction did not complete)"
  fi
  # 2. LLM 零文本：全程无 marker 泄漏、无空 user 消息（context hook 过滤生效）
  if grep -qE "\[mock-llm-context\].*(has-invisible-marker=true|empty-user=true)" "$TH/tui.log" 2>/dev/null; then
    F=$((F+1)); echo "[FAIL] invisible marker leaked into LLM context"
  else
    P=$((P+1)); echo "[PASS] LLM context contains no invisible marker leak"
  fi
  # 3. 新 turn 恢复（mock-llm 被多次调用：用户 prompts + 压缩摘要 + 继续 turn）
  local calls=$(grep -ac "mock-llm-context" "$TH/tui.log" 2>/dev/null || echo 0)
  echo "[INFO] mock-llm call count=$calls"
  if [ "$calls" -ge 5 ] 2>/dev/null; then
    P=$((P+1)); echo "[PASS] multiple turns observed (>=5 calls)"
  else
    F=$((F+1)); echo "[FAIL] too few mock-llm calls (continue turn did not fire)"
  fi

  rm -rf "$TH"
  exit $F
TEST
