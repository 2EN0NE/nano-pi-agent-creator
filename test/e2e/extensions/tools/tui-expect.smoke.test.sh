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
    send_and_wait "/tools\r" {已启用工具}
    drain_pty 40
  ' 30 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /tools TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  tui_assert_contains "preset · 工具" "面板标题" || exit 1

  # 计数必须是真值：N/M，且 0 < N <= M（占位/空实现会给出 0/0）
  local counts nums en tot
  counts=$(strip_ansi <"$TUI_OUTPUT_FILE" | grep -oE "已启用工具：[0-9]+/[0-9]+" | tail -1)
  if [[ -z "$counts" ]]; then
    echo "FAIL: 未见「已启用工具：N/M」计数行"; exit 1
  fi
  nums=${counts#*：}
  en=${nums%%/*}; tot=${nums##*/}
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
    send_and_wait "/tools\r" {已启用工具}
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
  before=$(strip_ansi <"$TUI_OUTPUT_FILE" | grep -oE "已启用工具：[0-9]+/[0-9]+" | head -1)
  after=$(strip_ansi <"$TUI_OUTPUT_FILE" | grep -oE "已启用工具：[0-9]+/[0-9]+" | tail -1)
  if [[ -z "$before" || -z "$after" ]]; then
    echo "FAIL: 切换前后缺少计数行（before=$before after=${after}）"; exit 1
  fi
  local b a
  b=${before#*：}; b=${b%%/*}; a=${after#*：}; a=${a%%/*}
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

test_it "expect: /tools 的 F1 帮助在真实 Pi 里可达，回填关闭也不丢留痕（SPEC-0003 C6）" <<'TEST'
  # SPEC-0003 C6 要求「真实 Pi 验证确认 F1 可达且无冲突」才允许显示 `F1 帮助`。
  # headless 用例只能证明「没被键位占用」（f1HelpAvailable 的判据），证明不了终端真的把
  # F1 送到 pi；这里用真实 PTY 按 xterm F1（\033OP）走完整链路：
  # 打开面板 → F1 开帮助 → Enter 回填（关面板）→ 主输入仍可用。
  # 回填关闭必须走与 Esc 相同的收尾（`finishPanel`），否则日志里没有
  # 「tools config closed」——这条断言就是该回归的守门人（Esc 路径由相邻用例覆盖）。
  # 不断言 footer 里的 `F1 帮助` 字样：启动时的「Update Available」横幅会把面板底部挤出
  # 24 行视口（pi 不写视口外的行），该字样在 PTY 里时有时无，属渲染裁剪而非行为差异。
  tui_expect_test "pi-logger,preset" '
    send_and_wait "/tools\r" {已启用工具}
    sleep 0.5
    drain_pty 30
    send "\033OP"
    wait_for {Enter 回填}
    drain_pty 30
    sleep 0.3
    drain_pty 30
    send "\r"
    sleep 1
    drain_pty 30
    send "\025"
    sleep 0.3
    drain_pty 20
    send_and_wait "/preset\r" {选择预设}
    drain_pty 40
  ' 40 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "preset · 工具 · 帮助" "F1 应真的打开帮助面板" || exit 1
  tui_assert_contains "Enter 回填" "帮助面板应给出回填键位" || exit 1
  tui_assert_contains "选择预设" "回填关面板后命令仍可用" || exit 1

  # 留痕：帮助回填关闭也必须走到收尾（`tools config closed`）。
  local padded log_dir
  padded=$(printf '%03d' "$CASE_INDEX")
  log_dir="$CASE_DIR/${padded}-logs"
  if ! grep -rqs "tools config closed" "$log_dir"; then
    echo "FAIL: 帮助回填关闭未走收尾路径（日志缺 tools config closed）"; exit 1
  fi
  echo "PASS: F1 帮助真实可达，且回填关闭走了同一收尾路径"

  tui_cleanup
TEST

test_it "expect: Esc 关闭面板后输入路径仍可用（无残留覆盖层）" <<'TEST'
  tui_expect_test "pi-logger,preset" '
    send_and_wait "/tools\r" {已启用工具}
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

test_it "expect: 锁定项给出并列选项，临时突破即时生效、落证据，重新激活后不复活（ADR-0181 D1/D2/D3）" <<'TEST'
  # 预置用户级 preset：plan 声明 tools 白名单（4 项）→ /tools 维度被锁定。
  # 用户级 config 只有 plan 一套 → 无「切换预设」候选，选项确定为 [临时突破, 取消]，
  # 用例不必赌首项顺序（有候选时回车会选到「切换预设」）。
  local preset_home="$ROOT_DIR/.pi/tmp/preset-e2e-gov-home-$$"
  mkdir -p "$preset_home/.pi/agent/extensions-data/preset"
  cat >"$preset_home/.pi/agent/extensions-data/preset/config.json" <<'JSON'
{ "plan": { "tools": ["read", "grep", "find", "ls"] } }
JSON

  tui_expect_test "pi-logger,preset" '
    send_and_wait "/preset plan\r" {已激活}
    drain_pty 20
    send_and_wait "/tools\r" {已启用工具}
    drain_pty 20
    send "\r"
    wait_for {临时突破}
    drain_pty 20
    send "\r"
    wait_for {已临时突破}
    sleep 1
    drain_pty 30
    send "\033"
    sleep 1
    drain_pty 20
    send_and_wait "/preset plan\r" {已激活}
    drain_pty 20
    send_and_wait "/tools\r" {已启用工具}
    drain_pty 40
  ' 60 110 "" "$preset_home"

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  # ① D1：锁定时必须给出并列选项（三个选项的名字都出自 preset 的治理入口），并说明锁定来源
  tui_assert_contains "临时突破" "锁定时应给出「临时突破」选项" || exit 1
  tui_assert_contains "取消" "锁定时应给出「取消」选项" || exit 1
  tui_assert_contains "来源：用户级配置" "锁定提示应说明锁定来源（D1）" || exit 1

  # ② D2：临时突破立即可用——面板计数从 4 项白名单掉到 3 项
  if ! strip_ansi <"$TUI_OUTPUT_FILE" | grep -qE "已启用工具：3/"; then
    echo "FAIL: 临时突破未即时生效（未见「已启用工具：3/」）"
    strip_ansi <"$TUI_OUTPUT_FILE" | grep -oE "已启用工具：[0-9]+/[0-9]+" | head -5
    exit 1
  fi
  echo "PASS: 临时突破即时生效（白名单 4 → 3）"

  # ③ D2：重新激活预设（= 换一次激活，`/reload`/重启同理）后不得复活（最后一帧计数回到 4/）
  local final_count
  final_count=$(strip_ansi <"$TUI_OUTPUT_FILE" | grep -oE "已启用工具：[0-9]+/" | tail -1)
  if [[ "$final_count" != "已启用工具：4/" ]]; then
    echo "FAIL: 重新激活预设后临时突破仍在生效（最后计数=$final_count，期望 已启用工具：4/）"; exit 1
  fi
  echo "PASS: 重新激活后临时突破已回退"

  # ④ D3：人工确认的临时突破必须落一条偏好证据（按会话去重、独立于策略文件）
  local evidence="$TUI_TEST_HOME/home/.pi/agent/extensions-data/preset/preference-evidence.json"
  if [[ ! -f "$evidence" ]]; then
    echo "FAIL: 未记录偏好证据文件：$evidence"; exit 1
  fi
  node -e '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const r = data.records ?? [];
    if (r.length !== 1) {
      console.error("FAIL: 期望 1 条证据（浏览/取消不计证据），实际 " + r.length);
      process.exit(1);
    }
    const rec = r[0];
    if (rec.source !== "named-preset" || rec.preset !== "plan" || rec.dimension !== "tools") {
      console.error("FAIL: 证据字段不符: " + JSON.stringify(rec));
      process.exit(1);
    }
    if (!Array.isArray(rec.sessions) || rec.sessions.length !== 1) {
      console.error("FAIL: 证据未按会话去重: " + JSON.stringify(rec.sessions));
      process.exit(1);
    }
    console.log("PASS: 偏好证据（" + rec.item + " " + rec.direction + "）");
  ' "$evidence" || exit 1

  # ⑤ 留痕：临时突破走 preset 日志，供事后审计
  local padded log_dir
  padded=$(printf '%03d' "$CASE_INDEX")
  log_dir="$CASE_DIR/${padded}-logs"
  if ! grep -rqs "preset temporary override" "$log_dir"; then
    echo "FAIL: 日志缺 preset temporary override"; exit 1
  fi
  echo "PASS: 日志记录了 preset temporary override"

  rm -rf "$preset_home"
  tui_cleanup
TEST
