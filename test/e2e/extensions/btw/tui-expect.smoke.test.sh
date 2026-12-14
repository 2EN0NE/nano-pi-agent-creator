#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# btw — expect TUI 测试
# 验证：扩展在 TUI 模式加载不崩、/btw 打开 btw 面板、
# 纯横线边框（ADR-0084）由 [REVIEW] 人工确认。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "btw (expect TUI mode)"

test_it "expect: btw 面板输入后恢复主输入草稿与焦点" <<'TEST'
  local preset
  preset=$(mktemp -d /tmp/btw-draft-home-XXXXXX)
  trap 'rm -rf "$preset"' EXIT
  local helper="$preset/.pi/agent/extensions/btw-draft-probe.ts"
  mkdir -p "$(dirname "$helper")"
  cp "$ROOT_DIR/test/e2e/extensions/btw/helpers/main-draft.ts" "$helper"

  tui_expect_test "btw" '
    puts "STEP_BEGIN 1 打开 btw 面板"
    send "\033g"
    wait_for {── btw}
    # footer 由 dim（Esc 返回）+ accent（Enter 发送）两段拼成，中间夹 ANSI；
    # pty 原文匹配不能跨色段，故分别断言两段。
    wait_for {Esc 返回}
    wait_for {Enter 发送}
    puts "STEP_OK 1"
    puts "STEP_BEGIN 2 btw 面板收取输入"
    send "side-draft-before-escape"
    wait_for {side-draft-before-escape}
    send "\r"
    wait_for {Mock LLM is ready\.}
    puts "STEP_OK 2"
    puts "STEP_BEGIN 3 Esc 归还主焦点"
    send "\033"
    wait_for {保留 btw 线程}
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
  tui_assert_contains 'STEP_OK 3' 'btw 面板草稿未覆盖主草稿，退出后主输入可继续编辑' || exit 1
  tui_cleanup
TEST

test_it "expect: F1 帮助回填 btw 命令但不提交" <<'TEST'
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

test_it "expect: 身份块真的进了 btw 会话的 system prompt（模型侧可见）" <<'TEST'
  # 为什么不用单测：单测只证明纯函数会拼这段文本，证明不了
  # createBtwResourceLoader → ResourceLoader.getAppendSystemPrompt → _rebuildSystemPrompt
  # 这条接线（少接一环，身份块就静默消失）。MOCK_LLM_DUMP_SYSTEM 导出的正是
  # **模型实际收到的 system prompt**，是唯一不靠自证的判据。
  local dump="$ROOT_DIR/tmp/btw-identity-system-$$.txt"
  # tmp/ 是 gitignore 的本地目录，**干净 checkout（CI）里不存在**：mock-llm 用 appendFileSync
  # 写 dump，目录缺失会 ENOENT 并被它吞掉 → 导出为空，报错却指向「请求根本没到模型」。
  # 这里显式建目录，避免把「写不出去」误读成「没请求」（实测 dev CI 因此假红）。
  mkdir -p "$ROOT_DIR/tmp"
  rm -f "$dump"
  # 任一断言 exit 1 也要收尾：dump 留在仓库里污染工作区，export 的 mock 开关会改掉
  # 同文件后续用例的 mock 行为。
  trap 'rm -f "${dump:-}"; unset MOCK_LLM_RECORD_CONTEXT MOCK_LLM_DUMP_SYSTEM' EXIT
  export MOCK_LLM_RECORD_CONTEXT=1 MOCK_LLM_DUMP_SYSTEM="$dump"

  tui_expect_test "btw" '
    send "/btw 身份块探针\r"
    wait_for {Mock LLM is ready\.}
    sleep 1
    puts "STEP_OK identity-request"
    # 退回主输入再让 harness 的 /quit 生效：覆盖层开着时 /quit 会打进面板输入框，
    # pi 永不退出，用例只能以收尾超时收场（也就拿不到 TUI_TEST_HOME）。
    send "\033"
    wait_for {保留 btw 线程}
    send "\r"
    sleep 0.6
    drain_pty 20
  ' 25 100 "" "" "--no-session"

  unset MOCK_LLM_RECORD_CONTEXT MOCK_LLM_DUMP_SYSTEM
  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  tui_assert_contains 'STEP_OK identity-request' 'btw 请求已到达模型' || exit 1

  if [[ ! -s "$dump" ]]; then
    echo "FAIL: system prompt 导出为空——btw 请求根本没到模型（$dump）"
    exit 1
  fi

  # 一行 = 一次请求的**完整** system prompt。身份块在 `<addendum>` 段内，但同一行里还有
  # pi 自己渲染的 `<cwd>` 段（带同一个路径）——对整行 grep 路径的话，连「身份块压根没写
  # cwd」都能过，所以先把 addendum 段切出来，再逐条断言。
  local addendum
  addendum=$(grep -F '# 你针对的会话' "$dump" | head -1 |
    sed -n 's/.*<addendum>\(.*\)<\/addendum>.*/\1/p')
  if [[ -z "$addendum" || "$addendum" != *'# 你针对的会话'* ]]; then
    echo "FAIL: 模型收到的 system prompt 里没有身份块（或不在 <addendum> 段内）"
    echo "--- dump 前 600 字符 ---"
    head -c 600 "$dump"
    exit 1
  fi
  local field
  for field in 'Session ID:' 'Session file:' '- Current working directory:'; do
    if [[ "$addendum" != *"$field"* ]]; then
      echo "FAIL: 身份块缺字段「${field}」"
      exit 1
    fi
  done
  # 注：本 harness 里进程 cwd 与会话 cwd 恒等（pi 以 $TUI_TEST_HOME 启动），所以这条能证明
  # 「身份块写的是会话 cwd」，但区分不出「写的是进程 cwd」——那种分叉要 resume/fork 到别的
  # 目录才会出现，不在本用例的覆盖范围（见 ADR-0159 D1 的 cwd 行说明）。
  if [[ "$addendum" != *"- Current working directory: ${TUI_TEST_HOME}"* ]]; then
    echo "FAIL: 身份块里的 cwd 不是本次会话的 cwd，期望 ${TUI_TEST_HOME}"
    exit 1
  fi
  echo "PASS: 模型收到的 system prompt 带身份块（Session ID + 会话 cwd=${TUI_TEST_HOME}）"
  rm -f "$dump"
  tui_cleanup
TEST

test_it "expect: /btw 打开 btw 面板且边框合规（ADR-0084）" <<'TEST'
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
