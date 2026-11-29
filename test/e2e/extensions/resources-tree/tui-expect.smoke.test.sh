#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# resources-tree — expect TUI 测试（真实 Pi + 仅 mock LLM，ADR-0124 验收）
#
# 断言口径：不看「没崩就行」，而看真实请求之后：
#   1. Context 列给出「section 数 + ~k」（结构取自请求侧 transcript）
#   2. 第二行点名最大 section（project_context），而不是文件个数
#   3. Tools 列给出「a/t + ~k」（工具声明成本来自 toolsAdded）
#   4. 结构拿不到时的 `Context —` 占位必须消失（证明走的是真实数据）
#   5. 日志里有每请求一条 `prompt composition` 摘要（可在面板外复核数字）
#
# 已知边界：expansion（展开视图）需要用户按 Ctrl+Shift+Z，本用例只覆盖折叠行；
# 展开行的 section 明细由 vitest snapshot 覆盖。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "resources-tree extension (expect TUI mode, ADR-0124)"

test_it "expect: 真实请求后折叠行显示 prompt 结构与工具成本" <<'TEST'
  # 启动头断言需要「磁盘上确有 context 文件」，但不能依赖沙箱恰好落在仓库内
  # （那会读到仓库根的 AGENTS.md，把 TUI_SANDBOX_ROOT 指到仓库外就假红）：
  # 用第 6 参数 preset_home_dir 预置沙箱 HOME 里的全局 AGENTS.md 作为夹具。
  local preset_home="$ROOT_DIR/tmp/e2e-resources-tree/preset-home-$$"
  mkdir -p "$preset_home/.pi/agent"
  printf '# resources-tree e2e context fixture\n' >"$preset_home/.pi/agent/AGENTS.md"
  # 预置一个技能：`Skills ~k` 量的是 `sections.skills`（技能清单文本），没有技能时
  # 该 section 不存在、成本按口径就该省略 —— 要验成本就必须先有技能。
  mkdir -p "$preset_home/.pi/agent/skills/demo-skill"
  cat >"$preset_home/.pi/agent/skills/demo-skill/SKILL.md" <<'SKILL'
---
name: demo-skill
description: resources-tree e2e 技能清单成本夹具
---

# demo
SKILL

  tui_expect_test "pi-logger,resources-tree" '
    send "hi\r"
    sleep 8
    drain_pty 60
  ' 45 140 "" "$preset_home"

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: resources-tree TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  # 1) Context 列：section 数 + ~k（`Context 8 ~26k`）
  tui_assert_matches 'Context [0-9]+ ' "折叠行应给出 section 数与 token 估算" || exit 1
  tui_assert_matches 'Context [0-9]+ ~' "Context 单元格缺少 ~k 估算" || exit 1

  # 2) 最大 section 被点名（结构真读到了，而不是 0）
  tui_assert_contains "project_context" "第二行应点出最大 section" || exit 1

  # 3) 工具声明成本
  tui_assert_matches 'Tools [0-9]+/[0-9]+ ~' "Tools 单元格缺少声明成本" || exit 1

  # 3b) 技能清单成本 + 从属标记（ADR-0124 D7：`Skills 12/45 ~1.2k⊂`）。
  #     上面已预置 demo 技能，故 `skills` section 必然存在、成本必然显示。
  #     标记必须**绑在数字上**断言：`demo-skill` 会被 pi 启动横幅的 `[Skills]` 分组命中
  #     （折叠态 widget 从不渲染技能名），而本修订的验收口径就是「数字必带标记」，
  #     所以正则该把两者一起绑。
  #     `~k` 有两种形态（`~153` / `~1.2k`），故 `k?`。
  tui_assert_matches 'Skills [1-9][0-9]*/[1-9][0-9]* ~[0-9.]+k?⊂' \
    "Skills 单元格缺少技能清单成本或从属标记" || exit 1

  # 4) 占位态必须消失：断言语义是「**最终**渲染状态有结构」，不是「某个字节窗口里没有占位」。
  #    两步走，避免把单元格格式锁死在正则里：
  #    a. 取**最后一次出现**的 `Context` 单元格（`[Context Files]` 靠前导 `[` 排除）；
  #       Context 的全部合法形态：`Context —`、`Context 2 ~210`、`Context 8+1 ~26k`、
  #       `Context 8* ~26k`、`Context F* ~26k` —— 只按「单元格」抓，不枚举形态。
  #    b. 再判断这个单元格是否是占位。
  #    不能用 `tail -40` 行窗口：1.6 起差分渲染让整段流更短（同一用例 1.5.2 = 48 行 / 1.6 = 42 行），
  #    tail 会跨进首帧，把早已被覆盖的 `Context —` 重新算进来 → 假红。
  local last_ctx_cell
  last_ctx_cell=$(extract_visible_text "$TUI_OUTPUT_FILE" \
    | grep -oE '(^|[^[])Context [^│]*' \
    | sed -E 's/^[^C]//; s/[[:space:]]+$//' \
    | tail -1)
  if [[ -z "$last_ctx_cell" ]]; then
    echo "FAIL: 输出里找不到 Context 单元格"; exit 1
  fi
  if [[ "$last_ctx_cell" == 'Context —' ]]; then
    echo "FAIL: 请求后最后一次渲染仍是无结构占位（$last_ctx_cell）"; exit 1
  fi
  echo "PASS: 最后一屏已替换为真实结构"

  # 4b) 启动头用两组分区（磁盘发现，与运行期组成分开），并列出预置的 AGENTS.md
  tui_assert_contains "Context Files" "启动头应有 [Context Files] 分组" || exit 1
  tui_assert_contains "AGENTS.md" "启动头应列出磁盘上生效的 AGENTS.md" || exit 1

  # 5) 每请求一条摘要日志（面板数字可在面板外复核）
  local log_file
  log_file=$(ls "$TUI_TEST_HOME/.pi/logs/resources-tree_"*.log 2>/dev/null | head -1) || true
  if [[ -z "${log_file:-}" ]]; then
    log_file=$(ls "$TUI_TEST_HOME/home/.pi/logs/resources-tree_"*.log 2>/dev/null | head -1) || true
  fi
  if [[ -z "${log_file:-}" ]]; then
    echo "FAIL: 未找到 resources-tree 日志"; find "$TUI_TEST_HOME" -name "*.log" 2>/dev/null | head -5; exit 1
  fi
  if ! grep -q "prompt composition" "$log_file"; then
    echo "FAIL: 日志里没有 prompt composition 摘要"; tail -20 "$log_file"; exit 1
  fi
  # 摘要必须带 forced 分级字段（none/markers/opaque），否则面板无法解释接管态
  if ! grep -qE 'forced=(none|markers|opaque)' "$log_file"; then
    echo "FAIL: 摘要缺少 forced 级别"; tail -20 "$log_file"; exit 1
  fi
  echo "PASS: 日志摘要 = $(grep -oE 'sections=[0-9]+ sectionTokens=[0-9]+' "$log_file" | tail -1)"

  rm -rf "$preset_home"
  tui_cleanup
TEST
