#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# skills — expect TUI 测试（/skills = preset 的子工具，扩展名是 `preset`）
#
# 断言口径：面板必须**列出真实技能**（不是空壳），开关必须改变 enabled 计数、
# 并且在 pi-logger 日志里留下 `Skills: enabled/disabled <name>`；启动时 `Skills: initialized, N skills enabled`
# 必须可读。为此沙箱预置一个 demo 技能（`preset_home_dir` 镜像 $HOME 结构，落盘在隔离 HOME 内）。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "skills extension (expect TUI mode)"

# 造一个预置技能目录（镜像 ${HOME}）：tui_expect_test 会把内容拷进隔离 HOME。
make_skills_home() {
	local home="$1"
	mkdir -p "$home/.pi/agent/skills/demo-skill"
	cat >"$home/.pi/agent/skills/demo-skill/SKILL.md" <<'SKILL'
---
name: demo-skill
description: e2e 演示技能
---

# demo
SKILL
	echo "$home"
}

test_it "expect: /skills 面板列出真实技能，开关改变 enabled 计数并落日志" <<'TEST'
  local preset_home
  preset_home="$(make_skills_home "$CASE_DIR/skills-home")"

  tui_expect_test "pi-logger,preset" '
    send "/skills\r"
    wait_for {preset · 技能}
    sleep 2
    drain_pty 20
    send "\r"
    sleep 1
    drain_pty 40
    send "\033"
    sleep 1
    drain_pty 20
  ' 30 110 "" "$preset_home"


  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  # 面板真的列了技能（不是「没有已加载的技能」空态）
  tui_assert_contains "preset · 技能" "面板标题" || exit 1
  tui_assert_contains "demo-skill" "面板应列出预置技能" || exit 1

  # 面板行内必须带「已启用」标记（• 前缀）：说明面板读的是真实启用集，不是空列表
  tui_assert_contains "• demo-skill" "面板行应带已启用标记" || exit 1

  local padded log_dir
  padded=$(printf '%03d' "$CASE_INDEX")
  log_dir="$CASE_DIR/${padded}-logs"

  # 启动时技能清单真的进了 overlay（数量可复算：沙箱只预置 1 个技能）
  if ! grep -rqs "Skills: initialized, 1 skills enabled" "$log_dir"; then
    echo "FAIL: 日志缺 'Skills: initialized, 1 skills enabled'"
    grep -rh "Skills:" "$log_dir" | tail -5
    exit 1
  fi
  # 回车真的走了写路径：初始只有 1 个技能且已启用 → 第一次回车是「禁用」
  if ! grep -rqs "Skills: disabled demo-skill" "$log_dir"; then
    echo "FAIL: 日志缺 'Skills: disabled demo-skill'（回车未触发写操作）"
    grep -rh "Skills:" "$log_dir" | tail -5
    exit 1
  fi
  echo "PASS: 面板列出 demo-skill（• 启用标记），回车写入 disabled 状态并落日志"

  tui_cleanup
TEST

test_it "expect: skills 启动日志可见且无 ERROR" <<'TEST'
  local preset_home
  preset_home="$(make_skills_home "$CASE_DIR/skills-home2")"

  tui_expect_test "pi-logger,preset" '
    send "/skills\r"
    sleep 2
    drain_pty 20
    send "\033"
    sleep 1
  ' 25 110 "" "$preset_home"


  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  local padded log_dir
  padded=$(printf '%03d' "$CASE_INDEX")
  log_dir="$CASE_DIR/${padded}-logs"
  if ! grep -rqs "Skills: session started" "$log_dir"; then
    echo "FAIL: 日志缺 'Skills: session started'"; ls "$log_dir" 2>/dev/null; exit 1
  fi
  if grep -rqs "\[ERROR\]" "$log_dir"; then
    echo "FAIL: 日志出现 ERROR"
    grep -rh "\[ERROR\]" "$log_dir" | head -5
    exit 1
  fi
  echo "PASS: skills 启动日志可见，且无 ERROR 级日志"

  tui_cleanup
TEST
