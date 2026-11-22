#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# review — sinceCommit（锚点提交之后的一切）的 expect TUI 测试
#
# 断言口径（语义级，不是「没报错就算过」）：
#   1. `/review since <sha>` 发出的提示词**真的锚定在那个提交**（payload 里出现
#      `git diff <sha>`，而不是 `git diff HEAD` 或空 diff）；
#   2. 提示词要求覆盖未跟踪文件（`git ls-files --others --exclude-standard`）——
#      这是 `git diff <sha>` 看不见、却最容易漏审的一类；
#   3. 目标列表里真的出现「某提交之后」这一档（面板不是空谈）。
#
# 为什么用 `MOCK_LLM_DUMP_PAYLOAD` 而不是抓屏：模型实际收到的内容才是契约，
# 抓屏只能证明面板画出来了。payload 是文件产物，失败时可事后查看。
#
# 为什么造独立 git 仓库当 cwd：`tui_expect_test` 的沙箱 `git init` 后**没有任何提交**，
# `git log` 为空 → 选择器会走「未找到提交」分支，锚点无从谈起。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "review extension (sinceCommit, expect TUI mode)"

test_it "expect: /review since <sha> 的提示词锚定该提交并要求覆盖未跟踪文件" <<'TEST'
  local repo="$ROOT_DIR/tmp/e2e-review-since-$$"
  rm -rf "$repo"
  mkdir -p "$repo"
  git -C "$repo" init -q --initial-branch main
  printf 'a\n' >"$repo/a.txt"
  git -C "$repo" add -A
  git -C "$repo" -c user.email=e2e@example.com -c user.name=e2e commit -qm "chore: 锚点提交"
  local anchor
  anchor=$(git -C "$repo" rev-parse HEAD)
  # 锚点之后的工作区内容：一个未跟踪文件（证明「之后的一切」不只包含已提交变更）
  printf 'b\n' >"$repo/untracked.txt"

  export MOCK_LLM_RECORD_CONTEXT=1
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  local cmds="
    send \"/review since $anchor\r\"
    sleep 3
    drain_pty 40
  "
  tui_expect_test "pi-logger,review,mock-llm" "$cmds" 40 110 "$repo"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /review since TUI 退出码 $TUI_EXIT_CODE（payload: $MOCK_LLM_DUMP_PAYLOAD）"
    exit 1
  fi

  if [[ ! -s "$MOCK_LLM_DUMP_PAYLOAD" ]]; then
    echo "FAIL: 模型请求 payload 为空——review 提示词根本没发出（$MOCK_LLM_DUMP_PAYLOAD）"
    exit 1
  fi

  local payload
  payload=$(cat "$MOCK_LLM_DUMP_PAYLOAD")

  if [[ "$payload" != *"git diff $anchor"* ]]; then
    echo "FAIL: 提示词未以锚点提交为基准（期望出现 'git diff $anchor'）"
    echo "--- payload 前 800 字符 ---"
    printf '%s\n' "${payload:0:800}"
    exit 1
  fi

  if [[ "$payload" != *"git ls-files --others --exclude-standard"* ]]; then
    echo "FAIL: 提示词没有要求覆盖未跟踪文件（ADR-0121 D2）"
    exit 1
  fi

  if [[ "$payload" != *"$anchor"* ]]; then
    echo "FAIL: 提示词里没有出现锚点 sha $anchor"
    exit 1
  fi

  echo "PASS: 提示词锚定 ${anchor}，且要求覆盖未跟踪文件"
  rm -rf "$repo"
  tui_cleanup
TEST

test_it "expect: 目标列表出现「某提交之后」一档" <<'TEST'
  tui_expect_test "pi-logger,review" '
    send "/review\r"
    sleep 2
    drain_pty 30
    send "\r"
    sleep 2
    drain_pty 30
    send "\033"
    sleep 1
    drain_pty 10
  ' 30 110

  tui_assert_contains "审查目标" "应先进入目标选择器" || exit 1
  tui_assert_contains "某提交之后的代码变更" "目标列表应有 sinceCommit 一档" || exit 1
  tui_assert_contains "对比基分支" "既有目标档位不应缺失" || exit 1

  tui_cleanup
TEST
