#!/usr/bin/env bash
# Real Pi; only the LLM is mocked. A settled marker is emitted by an observer, not the guard.

test_describe "spin-guard extension (expect TUI mode)"

spin_test_start() {
  export PI_JOURNAL=on
  export MOCK_LLM_DUMP_PAYLOAD="$(mktemp "$CASE_DIR/spin-requests.XXXXXX")"
}

spin_test_run() {
  local commands="$1"
  local extra="${2:-}"
  tui_expect_test "pi-logger,pi-journal,continue,spin-guard,mock-llm${extra:+,$extra}" "$commands" 15 110 '' '' \
    "--no-session -e $ROOT_DIR/test/e2e/extensions/spin-guard/helpers/run-settled.ts"
  [[ "$TUI_EXIT_CODE" == 0 ]] || { echo "FAIL: TUI exit=$TUI_EXIT_CODE"; return 1; }
}

spin_test_assert() {
  local expected_requests="$1" counter="${2:-}" hits status
  local -a logs=()
  local file
  for file in "$TUI_TEST_HOME"/.pi/logs/spin-guard_*.log "$TUI_TEST_HOME"/home/.pi/logs/spin-guard_*.log; do
    [[ -f "$file" ]] && logs+=("$file")
  done
  if [[ ${#logs[@]} -eq 0 ]] || ! grep -hF '会话开始 | enabled=' "${logs[@]}"; then
    echo 'FAIL: missing or unreadable spin-guard startup log'
    return 1
  fi
  if hits=$(grep -hF '拦截空转' "${logs[@]}"); then
    :
  else
    status=$?
    [[ "$status" -eq 1 ]] || { echo "FAIL: reading spin-guard logs (grep exit=$status)"; return 1; }
  fi
  [[ $(wc -l <"$MOCK_LLM_DUMP_PAYLOAD") -eq "$expected_requests" ]] || {
    echo "FAIL: expected $expected_requests model requests; got $(wc -l <"$MOCK_LLM_DUMP_PAYLOAD")"
    return 1
  }
  if [[ -n "$counter" ]]; then
    grep -qF "counter=$counter " <<<"$hits" || { echo "FAIL: expected $counter, got $hits"; return 1; }
  else
    [[ -z "$hits" ]] || { echo "FAIL: unexpected hold: $hits"; return 1; }
  fi
}

test_it "expect: 重复读同一区间 → coverage:repeat 拦下并停止 run" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"tool":"read","args":{"path":"a.txt","offset":1,"limit":40}},
    {"tool":"read","args":{"path":"a.txt","offset":1,"limit":40}},
    {"tool":"read","args":{"path":"a.txt","offset":1,"limit":40}},
    {"tool":"read","args":{"path":"a.txt","offset":1,"limit":40}},
    {"text":"UNEXPECTED_NEXT_REQUEST"}
  ]'
  spin_test_run '
    exec sh -c {seq 1 40 > a.txt}
    send "hi\r"
    wait_for {SPIN_TEST_SETTLED_1}
    send_and_wait "/journal\r" {hold[ ]+spin-guard}
  ' || exit 1
  spin_test_assert 4 coverage:repeat || exit 1
  tui_cleanup
TEST

test_it "expect: 碎步读 → coverage:babystep 拦下并停止 run" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"tool":"read","args":{"path":"b.txt","offset":1,"limit":2}},
    {"tool":"read","args":{"path":"b.txt","offset":3,"limit":2}},
    {"tool":"read","args":{"path":"b.txt","offset":5,"limit":2}},
    {"tool":"read","args":{"path":"b.txt","offset":7,"limit":2}},
    {"tool":"read","args":{"path":"b.txt","offset":9,"limit":2}},
    {"tool":"read","args":{"path":"b.txt","offset":11,"limit":2}},
    {"text":"UNEXPECTED_NEXT_REQUEST"}
  ]'
  spin_test_run '
    exec sh -c {seq 1 200 > b.txt}
    send "hi\r"
    wait_for {SPIN_TEST_SETTLED_1}
    send_and_wait "/journal\r" {hold[ ]+spin-guard}
  ' || exit 1
  spin_test_assert 6 coverage:babystep || exit 1
  tui_cleanup
TEST

test_it "expect: 重复失败的 Bash → repeat 拦下并停止 run" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"text":"UNEXPECTED_NEXT_REQUEST"}
  ]'
  spin_test_run '
    send "hi\r"
    wait_for {SPIN_TEST_SETTLED_1}
    send_and_wait "/journal\r" {hold[ ]+spin-guard}
  ' || exit 1
  spin_test_assert 4 repeat || exit 1
  tui_cleanup
TEST

test_it "expect: loop 在 hold 后停止自动续跑" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"signal_loop_success","args":{}}, {"text":"UNEXPECTED_CONTINUATION"}
  ]'
  spin_test_run '
    send "/loop self\r"
    wait_for {SPIN_TEST_SETTLED_1}
    send_and_wait "/journal\r" {hold[ ]+spin-guard}
  ' loop || exit 1
  # /loop uses one request to summarize its breakout condition, in addition to the four run requests.
  spin_test_assert 5 repeat || exit 1
  tui_cleanup
TEST

test_it "expect: goal 在 hold 后暂停自动续跑" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"bash","args":{"command":"exit 2"}},
    {"tool":"update_goal","args":{"status":"complete"}}, {"text":"UNEXPECTED_CONTINUATION"}
  ]'
  spin_test_run '
    send "/goal verify the task\r"
    wait_for {SPIN_TEST_SETTLED_1}
    send_and_wait "/journal\r" {hold[ ]+spin-guard}
  ' goal || exit 1
  spin_test_assert 4 repeat || exit 1
  tui_cleanup
TEST

test_it "expect: 正常读多个不同文件 → 零干预" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"tool":"read","args":{"path":"f1.txt","offset":1,"limit":50}},
    {"tool":"read","args":{"path":"f2.txt","offset":1,"limit":50}},
    {"tool":"read","args":{"path":"f3.txt","offset":1,"limit":50}},
    {"tool":"read","args":{"path":"f4.txt","offset":1,"limit":50}},
    {"text":"done"}
  ]'
  spin_test_run '
    exec sh -c {for i in 1 2 3 4; do seq 1 50 > f$i.txt; done}
    send "hi\r"
    wait_for {SPIN_TEST_SETTLED_1}
  ' || exit 1
  spin_test_assert 5 || exit 1
  tui_cleanup
TEST

test_it "expect: 纯文本复述零干预，下一次动手仅拦单次调用" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"text":"任务已完成。"}, {"text":"任务已完成。"}, {"text":"任务已完成。"},
    {"tool":"read","args":{"path":"t.txt","offset":1,"limit":20}}, {"text":"done"}
  ]'
  spin_test_run '
    exec sh -c {seq 1 20 > t.txt}
    send "hi\r"
    wait_for {SPIN_TEST_SETTLED_1}
    send "/continue\r"
    wait_for {SPIN_TEST_SETTLED_2}
    send "/continue\r"
    wait_for {SPIN_TEST_SETTLED_3}
    send "/continue\r"
    wait_for {SPIN_TEST_SETTLED_4}
    send_and_wait "/journal\r" {hold[ ]+spin-guard}
  ' || exit 1
  spin_test_assert 5 stall || exit 1
  tui_cleanup
TEST

test_it "expect: 独立问答不阻断下一条用户消息的首个工具" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"text":"one"}, {"text":"two"}, {"text":"three"},
    {"tool":"write","args":{"path":"out.txt","content":"x"}}, {"text":"done"}
  ]'
  spin_test_run '
    send "question one\r"
    wait_for {SPIN_TEST_SETTLED_1}
    send "question two\r"
    wait_for {SPIN_TEST_SETTLED_2}
    send "question three\r"
    wait_for {SPIN_TEST_SETTLED_3}
    send "write out.txt\r"
    wait_for {SPIN_TEST_SETTLED_4}
  ' || exit 1
  spin_test_assert 5 || exit 1
  [[ -f "$TUI_TEST_HOME/out.txt" ]] || exit 1
  tui_cleanup
TEST

test_it "expect: 实际执行一次 write → stall 归零" <<'TEST'
  spin_test_start
  export MOCK_LLM_TOOL_SCRIPT='[
    {"text":"任务已完成。"}, {"text":"任务已完成。"},
    {"tool":"write","args":{"path":"out.txt","content":"x"}},
    {"tool":"read","args":{"path":"out.txt","offset":1,"limit":1}}, {"text":"done"}
  ]'
  spin_test_run '
    send "hi\r"
    wait_for {SPIN_TEST_SETTLED_1}
    send "/continue\r"
    wait_for {SPIN_TEST_SETTLED_2}
    send "/continue\r"
    wait_for {SPIN_TEST_SETTLED_3}
  ' || exit 1
  spin_test_assert 5 || exit 1
  [[ -f "$TUI_TEST_HOME/out.txt" ]] || exit 1
  tui_cleanup
TEST

test_it "expect: journal 关闭 → 不拦截" <<'TEST'
  spin_test_start
  export PI_JOURNAL=off
  export MOCK_LLM_TOOL_SCRIPT='[
    {"tool":"read","args":{"path":"a.txt","offset":1,"limit":4}},
    {"tool":"read","args":{"path":"a.txt","offset":1,"limit":4}},
    {"tool":"read","args":{"path":"a.txt","offset":1,"limit":4}},
    {"tool":"read","args":{"path":"a.txt","offset":1,"limit":4}},
    {"text":"done"}
  ]'
  spin_test_run '
    exec sh -c {seq 1 4 > a.txt}
    send "hi\r"
    wait_for {SPIN_TEST_SETTLED_1}
  ' || exit 1
  spin_test_assert 5 || exit 1
  tui_cleanup
TEST
