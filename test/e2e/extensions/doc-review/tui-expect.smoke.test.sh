#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# doc-review — expect TUI 测试（真实 pi + 脚本化 mock-llm）
#
# 链路：`/doc-review --type technical-article --path <fixture>`
#   → 单遍评审（第 1 次 LLM 请求：带 [P0] 的块评审；第 2 次：合成结论）
#   → 代码解析条目、数 P0 → 报告作为 custom entry 渲染在会话里
#
# 断言口径：不看「有没有画面」，而看
#   (1) 报告卡片出现且结论是「阻塞（P0 ×1，P1 ×1）」；
#   (2) 快照目录 pass-0.md 真的落盘（ADR-0080）；
#   (3) 状态栏 / 日志没有停在中间态（退出码 0）。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "doc-review extension (expect TUI mode)"

test_it "expect: 单遍评审产出带行号的报告并留快照" <<'TEST'
  fixture_dir="$ROOT_DIR/tmp/e2e-doc-review"
  mkdir -p "$fixture_dir"
  fixture="$fixture_dir/article-$$.md"
  cat >"$fixture" <<'DOC'
# 分段缓存的收益

我们在 3 台机器上把平均延迟从 120ms 降到 24ms，降低 80%。

## 实现

核心是把热点 key 预热到本地写缓冲，再批量落盘。

## 结论

所有场景下该方案都能降低 80% 延迟。
DOC

  # mock-llm 顺序脚本：第 1 步 = 块评审输出，第 2 步 = 合成结论
  export MOCK_LLM_TOOL_SCRIPT='[{"text":"### 块 1（L1-9）\n- [P0] L3 · 收益口径与数据矛盾：文中 120→24ms 是 80% 但结论写成所有场景 · 补基线限定\n- [P1] L9 · 结论缺前提：仅 3 台机器验证过\n跨块备注：无"},{"text":"全局裁决：单机验证被写成通用结论。\n结论：阻塞"}]'

  tui_expect_test "pi-logger,doc-review" "
    send \"/doc-review --type technical-article --path $fixture\r\"
    expect {
      -re {doc-review 报告} { }
      timeout { puts \"FAIL: 报告卡片未在超时内出现\"; exit 3 }
    }
    drain_pty 200
  " 120 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: doc-review TUI exited with code $TUI_EXIT_CODE"
    exit 1
  fi

  tui_assert_contains "doc-review 报告" "报告卡片未出现" || exit 1
  tui_assert_contains "阻塞（P0 ×1，P1 ×1）" "代码统计的阻塞计数不对" || exit 1
  tui_assert_contains "L3" "发现条目没有行号" || exit 1
  # 评审结束后状态栏必须留着「停在评审分支（新会话）」的提示：否则用户看不出自己在分支上、
  # 也不知道要 /end-doc-review 返回。分段断言：前半说明「在分支/新会话」，后半给出返回命令。
  tui_assert_contains "评审分支（新会话）" "状态栏没有说明当前在评审分支（新会话）" || exit 1
  tui_assert_contains "/end-doc-review 返回" "状态栏没有给出返回命令" || exit 1

  sandbox=$(dirname "$TUI_OUTPUT_FILE")
  snaps=("$sandbox"/tmp/.doc-review/*/pass-0.md)
  if [[ ! -f "${snaps[0]:-}" ]]; then
    echo "FAIL: 未找到快照 pass-0.md（ADR-0080）"
    ls -R "$sandbox/tmp" 2>/dev/null | head -20
    exit 1
  fi
  echo "PASS: 快照 $(wc -c <"${snaps[0]}") 字节"

  tui_cleanup
  rm -f "$fixture"
TEST

test_it "expect: 超出块数上限 → 只问一次确认，取消则一块都不发" <<'TEST'
  # 这条**不再是拒绝**（10MB 纯文本是正常诉求）：超上限只弹一次确认，问要不要把本次上限提上去。
  # 构造：2100 个单字符行（≈4.2KB 字符数低于分块阈值 → 不问策略屏；行数超 2000 → 需 2 块）
  # + 沙箱 HOME 预置 maxChunks=1 → 直达 runReview 的确认对话框，不必走完整向导。
  fixture="$ROOT_DIR/tmp/e2e-doc-review/needs-two-$$.md"
  mkdir -p "$(dirname "$fixture")"
  yes x | head -2100 >"$fixture"
  preset_home="$ROOT_DIR/tmp/e2e-doc-review/preset-home-$$"
  mkdir -p "$preset_home/.pi/agent/extensions-data/doc-review"
  printf '{"maxChunks": 1}\n' >"$preset_home/.pi/agent/extensions-data/doc-review/config.json"

  tui_expect_test "pi-logger,doc-review" "
    send \"/doc-review --type technical-article --path $fixture\\r\"
    expect {
      -re {默认上限 1 块} { }
      timeout { puts \"FAIL: 未出现大文稿确认\"; exit 3 }
    }
    # Esc = 取消确认（select 返回 undefined）
    send \"\\033\"
    expect {
      -re {已取消本次评审} { }
      timeout { puts \"FAIL: 取消后没有提示\"; exit 3 }
    }
    drain_pty 200
  " 60 110 "" "$preset_home"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: doc-review TUI exited with code $TUI_EXIT_CODE"
    exit 1
  fi

  tui_assert_contains "需约 2 块" "确认文案没写清需要多少块" || exit 1
  tui_assert_contains "默认上限 1 块" "确认文案没写清默认上限" || exit 1
  tui_assert_contains "已取消本次评审" "取消确认后没有告知用户" || exit 1
  tui_assert_not_contains "流程状态不完整" "确认被取消后仍继续走完了流程" || exit 1
  # 确认之前不得开始评审：不应该产出报告卡（也不应该有任何 LLM 轮次）
  tui_assert_not_contains "doc-review 报告" "确认被取消后仍跑了评审" || exit 1

  tui_cleanup
  rm -rf "$fixture" "$preset_home"
TEST

test_it "expect: --path 不可读时明确报错，不再往下问后序屏" <<'TEST'
  missing="$ROOT_DIR/tmp/e2e-doc-review/definitely-missing-$$.md"
  rm -f "$missing"

  tui_expect_test "pi-logger,doc-review" "
    send \"/doc-review --type technical-article --path $missing\\r\"
    expect {
      -re {不是可读文件} { }
      timeout { puts \"FAIL: 未出现不可读提示\"; exit 3 }
    }
    drain_pty 200
  " 60 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: doc-review TUI exited with code $TUI_EXIT_CODE"
    exit 1
  fi

  tui_assert_contains "不是可读文件" "缺少不可读提示" || exit 1
  # 回归：曾出现读失败后清空 path 又跳过目标屏，最后报「流程状态不完整」
  tui_assert_not_contains "流程状态不完整" "读失败后仍继续走完了流程" || exit 1

  tui_cleanup
TEST

test_it "expect: 无 CLI 参数的向导主路径（类型屏→目标屏→PathInput→策略屏按能力裁剪）" <<'TEST'
  # 之前 3 条用例全带 --type/--path，把交互链整段跳过了；而「策略屏按能力裁剪」这类行为
  # **只有把向导串起来才成立**（headless 单测直接挂载面板，绕过了 ctx.ui.custom 与真实按键派发）。
  fixture_dir="$ROOT_DIR/tmp/e2e-doc-review"
  mkdir -p "$fixture_dir"
  fixture="$fixture_dir/wizard-$$.md"
  # 纯文本（无 markdown 标题层）+ 超过默认分块阈值 8000 字符 → 必然出现策略屏，且只提供均分 / Agent
  for i in $(seq 1 300); do
    printf '第 %d 段：这是一段没有任何 markdown 标题的纯文本，用来验证策略屏按能力裁剪选项。\n\n' "$i"
  done >"$fixture"

  tui_expect_test "pi-logger,doc-review" "
    send \"/doc-review\r\"
    expect {
      -re {文稿评审类型} { }
      timeout { puts \"FAIL: 类型屏未出现\"; exit 3 }
    }
    send \"\r\"
    expect {
      -re {评审目标} { }
      timeout { puts \"FAIL: 目标屏未出现\"; exit 3 }
    }
    send \"\r\"
    expect {
      -re {文稿路径} { }
      timeout { puts \"FAIL: 路径输入面板未出现（PathInputPanel）\"; exit 3 }
    }
    # 面板初值是 cwd + '/'，先 ctrl+u 清空，再手打绝对路径（不走 tab 补全，也不进沙箱 cwd）
    send \"\\025\"
    sleep 0.3
    send \"$fixture\r\"
    expect {
      -re {分块策略} { }
      timeout { puts \"FAIL: 策略屏未出现\"; exit 3 }
    }
    drain_pty 200
    # Esc 逐级回退（策略 → 目标 → 类型），第三次在第一屏取消整个命令。
    # 每一步都必须等到**下一屏真的渲染出来**再发下一个 Esc：覆盖层是重建出来的，
    # 重建窗口内到达的 Esc 会被丢掉（实测固定 sleep 0.6 只生效一步，剩下两个 Esc 丢失，
    # 随后 /quit 又被遗留的选择器吞掉 → 坐满超时）。
    send \"\\033\"
    expect {
      -re {评审目标} { }
      timeout { puts \"FAIL: 策略屏 Esc 没有回到目标屏\"; exit 3 }
    }
    send \"\\033\"
    expect {
      -re {文稿评审类型} { }
      timeout { puts \"FAIL: 目标屏 Esc 没有回到类型屏\"; exit 3 }
    }
    send \"\\033\"
    expect {
      -re {已取消} { }
      timeout { puts \"FAIL: 第一屏 Esc 没有取消命令\"; exit 3 }
    }
    drain_pty 100
  " 120 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: doc-review TUI exited with code $TUI_EXIT_CODE"
    exit 1
  fi

  tui_assert_contains "分块策略" "向导没有走到策略屏" || exit 1
  tui_assert_contains "本文没有可用的标题" "策略屏没有给出按能力裁剪的说明" || exit 1
  tui_assert_not_contains "按 markdown 标题分" "纯文本文稿仍提供了「按标题分」选项" || exit 1
  tui_assert_contains "已取消" "第一屏 Esc 没有取消整个命令" || exit 1
  # 一路上没有任何 LLM 轮次：取消不该留下报告卡或「流程状态不完整」
  tui_assert_not_contains "doc-review 报告" "取消后仍产出了报告卡" || exit 1
  tui_assert_not_contains "流程状态不完整" "回退/取消路径落到了状态不完整分支" || exit 1

  tui_cleanup
  rm -f "$fixture"
TEST
