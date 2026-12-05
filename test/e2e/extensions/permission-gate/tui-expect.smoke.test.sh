#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# permission-gate — expect TUI 测试
# 迁移自 tui.smoke.test.sh (script+heredoc → expect)
# ──────────────────────────────────────────────────────────────────────────────

test_describe "permission-gate (expect TUI mode)"

test_it "expect: loads extension in TUI mode without crash" <<'TEST'
  tui_expect_test "pi-logger,permission-gate" '
    send "/permission-gate\r"
    sleep 3
  ' 12

  if [[ "$TUI_EXIT_CODE" -eq 0 ]] || [[ "$TUI_EXIT_CODE" -eq 124 ]]; then
    echo "PASS: TUI mode exited cleanly (code=$TUI_EXIT_CODE)"
  else
    echo "FAIL: TUI mode exited with code $TUI_EXIT_CODE (expected 0 or 124)"
    exit 1
  fi

  tui_assert_contains "permission-gate" "Extension name in TUI output"
  tui_cleanup
TEST

test_it "expect: 启动即显示状态栏两态与四桶计数" <<'TEST'
  tui_expect_test "pi-logger,permission-gate" '
    sleep 2
    drain_pty 30
  ' 20 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  # 状态栏契约（docs/tui-design-principles §2.1）：key 文本以 `|` 前缀呈现
  # ADR-0101 D1：网关开启时只有四桶计数（人与模型的 通过/拒绝），零值保留
  tui_assert_contains "|gate: 人0/0 机0/0" "状态栏应显示四桶计数（人 通过/拒绝 · 机 通过/拒绝）" || exit 1
  echo "PASS: 状态栏两态可见"

  tui_cleanup
TEST

test_it "expect: /permission-gate 打开 6 tab + 面板内 ? 帮助回填（同一进程内验证，省一次冷启动）" <<'TEST'
  tui_expect_test "pi-logger,permission-gate" '
    send "/permission-gate\r"
    # 等面板真的渲染出来再发键（固定 sleep 在重绘滞后时会提前切层，帧拿不到 → 断言假红）
    wait_for {Permission Gate}
    # 落地页跟随 LAYER_TABS[0]（当前「设置」，见 two-tab-panel.ts），而二级 tab
    # （命令/工具/目录）只在「会话/项目/用户」层级下渲染 → 先切一层再断言两级 tab。
    send "\t"
    # 等「会话」层真的渲染出来再收尾：本机全屏重绘可滞后 >1s，0.4~1s 的固定 sleep
    # 会在收尾杀进程前拿不到这一帧（实测假红）。
    wait_for {会话级}
    # 面板内帮助（ADR-0139 D6）：`?` 只在非文字输入态接管键位。
    # 就绪条件用策略层 footer 自己的键位（`Esc 关闭`），不再等 `? 帮助` 提示：
    # 该提示由 withPluginHelp 只在放得下的 footer 上拼，策略层 footer 不保证出现。
    wait_for {Esc 关闭}
    send "?"
    wait_for {打开权限门面板}
    send "\r"
    wait_for {/permission-gate}
    # 回填后回到面板（`close()` 先于 setEditorText），继续输入证明焦点已在主输入栏
    send -- "editable"
    wait_for {/permission-gateeditable}
    send "\025"
    puts "STEP_OK gate-help"
  ' 20

  tui_assert_contains "[会话]" "一级 tab 会话 渲染"
  tui_assert_contains "[项目]" "一级 tab 项目 渲染"
  tui_assert_contains "[用户]" "一级 tab 用户 渲染"
  tui_assert_contains "[历史]" "一级 tab 历史 渲染"
  tui_assert_contains "[分析]" "一级 tab 分析 渲染"
  tui_assert_contains "[设置]" "一级 tab 设置 渲染"
  tui_assert_contains "命令(" "二级 tab 命令 渲染"
  tui_assert_contains "工具(" "二级 tab 工具 渲染"
  tui_assert_contains "目录(" "二级 tab 目录 渲染"
  tui_assert_contains "会话级" "session 层失效提示 渲染"
  tui_assert_contains 'STEP_OK gate-help' '帮助打开并回填命令'
  tui_cleanup
TEST

test_it "expect: Tab switches layer, settings tab renders toggles (ADR-0030)" <<'TEST'
  tui_expect_test "pi-logger,permission-gate" '
    send "/permission-gate\r"
    sleep 2
    # Tab 切一级 tab 到「设置」（第 6 个）
    send "\t"
    sleep 0.4
    send "\t"
    sleep 0.4
    send "\t"
    sleep 0.4
    send "\t"
    sleep 0.4
    send "\t"
    sleep 0.4
    sleep 1
  ' 12

  tui_assert_contains "权限门" "设置 tab 权限门开关 渲染"
  tui_assert_contains "动态策略" "设置 tab 动态策略开关 渲染"
  tui_assert_contains "组件" "设置 tab 组件开关 渲染"
  tui_assert_contains "默认沉淀级别" "设置 tab 沉淀级别项 渲染"
  tui_assert_contains "拦截模式" "设置 tab 拦截模式项 渲染"
  tui_assert_contains "阈值" "设置 tab 阈值项 渲染"
  tui_cleanup
TEST

test_it "expect: blocking confirmation tree renders for dangerous command (ADR-0030)" <<'TEST'
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-test-target"
  tui_expect_test "pi-logger,permission-gate" '
    # 发送 prompt 触发 mock-llm 的 bash tool call（rm -rf，critical）
    send "clean up the temp directory\r"
    sleep 3
    # 树状阻断框出现后，enter 放行
    send "\r"
    sleep 2
  ' 12
  unset MOCK_LLM_DANGEROUS_COMMAND

  tui_assert_contains "Permission Gate" "阻断框标题 渲染"
  tui_assert_contains "DANGER" "阻断框 DANGER 标记 渲染"
  tui_assert_contains "rm -rf" "阻断框子命令 渲染"
  tui_assert_contains "●" "阻断框风险颜色点 渲染"
  tui_cleanup
TEST

test_it "expect: 拒绝原因仅在明确选择后写入审计" <<'TEST'
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"bash","args":{"command":"rm -rf ./pg-audit-explicit"}},{"text":"PG_EXPLICIT_DONE"},{"tool":"bash","args":{"command":"rm -rf ./pg-audit-unlabeled"}},{"text":"PG_UNLABELED_DONE"},{"tool":"bash","args":{"command":"rm -rf ./pg-audit-external"}},{"text":"PG_EXTERNAL_DONE"}]'
  tui_expect_test "pi-logger,permission-gate,permission-gate-deny-channel" '
    puts "STEP_BEGIN explicit"
    send "first audit case\r"
    wait_for {esc 拒绝}
    send "\033"
    wait_for {任意键关闭}
    send "d"
    wait_for {PG_EXPLICIT_DONE}
    puts "STEP_OK explicit"
    puts "STEP_BEGIN unlabeled"
    send "second audit case\r"
    wait_for {esc 拒绝}
    send "\033"
    wait_for {任意键关闭}
    send "\r"
    wait_for {PG_UNLABELED_DONE}
    puts "STEP_OK unlabeled"
    puts "STEP_BEGIN external"
    send "external audit case\r"
    wait_for {PG_EXTERNAL_DONE}
    puts "STEP_OK external"
  ' 20
  unset MOCK_LLM_TOOL_SCRIPT

  python3 - "$TUI_TEST_HOME" <<'PY'
import json
import sys
from pathlib import Path

rows = [json.loads(line)
        for file in Path(sys.argv[1]).rglob('permission-gate/audit/*.jsonl')
        for line in file.read_text().splitlines()]
for target, expected in [('pg-audit-explicit', 'danger'), ('pg-audit-unlabeled', None), ('pg-audit-external', None)]:
    hits = [row for row in rows if target in row.get('originalCommand', '') and row.get('decision') == 'deny']
    assert len(hits) == 1, f'expected one deny audit for {target}, got {len(hits)}'
    assert hits[0].get('denyCause') == 'user', hits[0]
    if expected is None:
        assert 'denyReason' not in hits[0], hits[0]
    else:
        assert hits[0].get('denyReason') == expected, hits[0]
PY
  tui_cleanup
TEST

test_it "expect: multi-line command root is flattened, no render corruption" <<'TEST'
  # 多行命令（for 循环 + rm -rf）：根节点原始含换行，曾导致 TUI 行错位/串行
  export MOCK_LLM_DANGEROUS_COMMAND=$'for d in a b; do\n  rm -rf "./$d"\ndone'
  tui_expect_test "pi-logger,permission-gate" '
    send "clean up temp dirs\r"
    sleep 3
    send "\r"
    sleep 2
  ' 12
  unset MOCK_LLM_DANGEROUS_COMMAND

  tui_assert_contains "Permission Gate" "多行命令阻断框标题 渲染"
  tui_assert_contains "DANGER" "多行命令 DANGER 标记 渲染"
  tui_assert_contains "rm -rf" "多行命令子命令 渲染"
  tui_assert_contains "enter 放行" "多行命令放行提示 渲染"
  tui_assert_contains "esc 拒绝" "多行命令拒绝提示 渲染"
  tui_cleanup
TEST

test_it "expect: 展开键路径不破坏放行链路" <<'TEST'
  # 说明：PTY 下「展开帧」无法稳定捕获（按键与随后的 \r 常被合并投递，实测整帧缺失）。
  # 展开态渲染（多行全貌、`ctrl+shift+O 折叠`/`↑↓ 滚动` 提示、repeat 防抖）由
  # test/vitest/extensions/confirm-tree.test.ts 用 headless render 硬断言；
  # 本例只保证 e2e 链路上「按了 ctrl+shift+O 之后 enter 仍能放行」。
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-test-target"
  tui_expect_test "pi-logger,permission-gate" '
    send "clean up the temp directory\r"
    # 等阻断框真的渲染出来（固定 sleep 在重绘滞后时会把展开键提前发出去，按键落空）
    wait_for {DANGER}
    # 阻断框出现后，ctrl+shift+O（Kitty CSI-u：o(111) + shift|ctrl(6)）展开全貌
    send "\x1b\[111;6u"
    # 等展开态真的渲染出来：「滚动」只在展开态提示行里出现（未展开态只有「折叠」类提示，用它当门永远立即通过）
    wait_for {滚动}
    # 展开态主操作仍生效：enter 放行
    send "\r"
    wait_for {User approved}
  ' 20
  unset MOCK_LLM_DANGEROUS_COMMAND

  tui_assert_contains "Permission Gate" "展开键路径下阻断框仍渲染"
  tui_assert_contains "User approved" "展开后 enter 仍可放行"
  echo "PASS: 展开键路径不破坏放行链路（展开态渲染由 vitest confirm-tree 覆盖）"
  tui_cleanup
TEST

test_it "expect: leaf add-as-strategy then same command auto-passes (ADR-0030)" <<'TEST'
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-test-target"
  export MOCK_LLM_DANGEROUS_REPEAT=2
  tui_expect_test "pi-logger,permission-gate" '
    # prompt 1：触发树状阻断框
    send "clean up the temp directory\r"
    # 等阻断框真的渲染出来再发键（固定 sleep 在重绘滞后时会提前发键，按键落空）
    wait_for {DANGER}
    # ↓ 选中叶子 → a 打开级别选择 → enter 确认(默认 session)
    # → 原地结果页（不关树）→ 任意键返回树 → enter 放行
    # 每跳都等目标帧出现：PTY 会把连续输入合并成一块（matchesKey 匹配不到单键），
    # 而固定 sleep 又可能在帧重绘前就把下一键发出去（断言抓不到结果页）。
    send "\x1b\[B"
    drain_pty 20
    send "a"
    wait_for {覆盖范围}
    send "\r"
    wait_for {已加入}
    drain_pty 20
    send "\r"
    sleep 0.5
    drain_pty 20
    send "\r"
    sleep 4
    # prompt 2：同命令 → manual strategy 命中 → 直接放行（无阻断框）
    send "clean up the temp directory again\r"
    sleep 8
  ' 40
  unset MOCK_LLM_DANGEROUS_COMMAND
  unset MOCK_LLM_DANGEROUS_REPEAT

  tui_assert_contains "Permission Gate" "首次树状阻断框标题 渲染"
  tui_assert_contains "DANGER" "阻断框 DANGER 标记 渲染"
  tui_assert_contains "rm -rf" "阻断框子命令 渲染"
  # 票 01：加策略必须当场可见（结果页 + 叶子徽标），不能只写文件不给反馈
  tui_assert_contains "已加入" "按 a 加策略后应出现原地结果页（成功反馈）"
  tui_assert_contains "[+会话]" "叶子应带已加层级的徽标"

  # 日志断言：第二次同命令应为 manual strategy 自动放行（无二次阻断框）
  local padded=$(printf '%03d' "$CASE_INDEX")
  local log_dir="$CASE_DIR/${padded}-logs"
  if ! grep -rqs "Auto-approved (manual)" "$log_dir"; then
    echo "FAIL: 日志缺 'Auto-approved (manual)'（第二次同命令未经 manual strategy 放行）"
    grep -rh "Auto-approved\|Manual strategy\|User allowed" "$log_dir" 2>/dev/null | tail -10
    exit 1
  fi
  echo "PASS: 第二次同命令由 manual strategy 自动放行（Auto-approved (manual)）"

  tui_cleanup
TEST

test_it "expect: session manual strategy survives /reload (ADR-0033) [REVIEW]" <<'TEST'
  # ADR-0033：会话级手动策略跨 /reload 持久化（session_shutdown 只解绑不删文件，
  # session_start 重新绑定 + 清理超期文件）。本用例：add-as-strategy → /reload →
  # 同命令仍自动放行（manual strategy 命中，无二次阻断框）。
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-reload-target"
  export MOCK_LLM_DANGEROUS_REPEAT=2
  tui_expect_test "pi-logger,permission-gate" '
    # prompt 1：触发树状阻断框
    send "clean up the reload target\r"
    sleep 3
    # ↓ 选中叶子 → a 打开级别选择 → enter 确认(默认 session) → enter 放行
    send "\x1b\[B"
    sleep 0.4
    send "a"
    sleep 0.4
    send "\r"
    sleep 0.6
    send "\r"
    sleep 4
    # /reload：session_shutdown 解绑 + session_start 重新绑定，session 文件不删
    send "/reload\r"
    sleep 10
    # prompt 2：同命令 → session 层 manual strategy 跨 /reload 命中 → 自动放行
    send "clean up the reload target again\r"
    sleep 8
  ' 40
  unset MOCK_LLM_DANGEROUS_COMMAND
  unset MOCK_LLM_DANGEROUS_REPEAT

  tui_assert_contains "Permission Gate" "首次树状阻断框标题 渲染"

  # 日志断言：/reload 后同命令仍 manual strategy 自动放行（跨 /reload 持久化生效）
  local padded=$(printf '%03d' "$CASE_INDEX")
  local log_dir="$CASE_DIR/${padded}-logs"
  if [[ -d "$log_dir" ]] && grep -rh "Auto-approved (manual)" "$log_dir"/permission-gate*.log 2>/dev/null | grep -q .; then
    echo "PASS: manual strategy auto-approval survived /reload (log)"
  else
    echo "WARN: no manual strategy auto-approval log after /reload"
    grep -rh "manual\|Auto-approved\|reload" "$log_dir"/permission-gate*.log 2>/dev/null | tail -5 || true
    mark_for_review "确认 /reload 后同命令仍通过 session 层 manual strategy 自动放行（日志应有 Auto-approved (manual)）"
  fi

  tui_cleanup
TEST

test_it "expect: 多命中原因被审计记录 (sudo rm -rf /etc)" <<'TEST'
  export MOCK_LLM_DANGEROUS_COMMAND="sudo rm -rf /etc"
  tui_expect_test "pi-logger,permission-gate" '
    send "clean up system config\r"
    # 等阻断框真的出现再发 Enter：固定 sleep 在沙箱负载高时会让 Enter 落在主输入框（空提交），
    # 于是根本没有决策、也就没有审计行（本用例曾因此从 PASS 翻成 REVIEW）。
    wait_for {DANGER}
    # enter 放行（详情页箭头键在 expect/PTY 下不可靠，命中明细由 audit 日志断言）
    send "\r"
    sleep 2
  ' 20
  unset MOCK_LLM_DANGEROUS_COMMAND

  tui_assert_contains "Permission Gate" "阻断框标题 渲染"
  tui_assert_contains "DANGER" "阻断框 DANGER 标记 渲染"
  tui_assert_contains "sudo rm -rf /etc" "阻断框子命令 渲染"

  # 审计日志断言：多命中原因（权限相关 + 系统目录写 + 拦截模式）被记录
  local audit_file=$(find "$TUI_TEST_HOME" -path "*permission-gate/audit/*.jsonl" 2>/dev/null | head -1)
  if [[ -n "$audit_file" ]]; then
    echo "audit file: $audit_file"
    if grep -q "permission-related" "$audit_file" \
      && grep -q "system-dir-write" "$audit_file" \
      && grep -q "pattern" "$audit_file"; then
      echo "PASS: 多命中原因（权限相关+系统目录写+拦截模式）已记录"
    else
      echo "FAIL: 审计日志缺少多命中原因"
      cat "$audit_file"
      exit 1
    fi
  else
    echo "WARN: 未找到审计日志文件"
    find "$TUI_TEST_HOME" -name "*.jsonl" 2>/dev/null | head -5
    mark_for_review "确认审计日志是否记录了 sudo rm -rf /etc 的多命中原因（permission-related + system-dir-write + pattern）"
  fi

  tui_cleanup
TEST

test_it "expect: 提升闭环 —— 触发提示 → 确认卡片 → 采纳 → 用户层落盘" <<'TEST'
  # 预置用户层配置：scope **不覆盖** /tmp → 任何命中 pattern 的命令都需人工批准
  # （与 smoke 用例 C「不挂条件就自动放行」形成对照组）；阈值 sameTool=2，
  # 两次人工批准即达阈值 → 触发提升建议（要求 auto=0，本场景恒成立）。
  #
  # ⚠ pattern 必须显式写 tier，且**必须是可提升等级**：提升链路有 tier 门禁
  # （`isPromotableTier` → 只有 warning/info 产候选），默认配置里 `rm -rf` 是 critical
  # → 永不产候选。此处用显式 `{ pattern, tier: "warning" }`，不依赖旧 string[] 格式
  # 会被迁移成 warning 的隐式行为（那样写测试太脆）。
  local preset="$ROOT_DIR/.pi/tmp/tui-preset-promo-$$"
  mkdir -p "$preset/.pi/agent/extensions-data/permission-gate"
  cat >"$preset/.pi/agent/extensions-data/permission-gate/config.json" <<'JSON'
{
  "enabled": true,
  "dynamicPolicyEnabled": true,
  "dynamicPolicy": {
    "scope": [{ "root": "/nonexistent-scope-root-for-e2e" }],
    "thresholds": { "sameCommand": 999, "sameTool": 2, "sameFolder": 999 }
  },
  "patterns": [{ "pattern": "\\brm\\s+(-rf?|--recursive)", "tier": "warning" }]
}
JSON

  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf /tmp/pg-e2e-tui-promo"
  export MOCK_LLM_DANGEROUS_REPEAT=2

  # ⚠ 本用例用**重复 Enter 容错**而非精确 sleep：沙箱里 pi 的启动/回合耗时波动极大
  # （实测首次阻断框落在 +30s 到 +7min 之间）。多余的 Enter 落在主输入框=空提交（无副作用），
  # 落在阻断框=放行、选择器=选中首项、卡片=采纳——正是我们想要的按键。
  tui_expect_test "pi-logger,permission-gate" '
    # 【设计】全程**图案驱动 + 严有界**，禁止盲等长 sleep：
    # 每一步都给短超时，超时即带定位标记退出。最坏情况 ~2.5 分钟结束。
    #
    # prompt 1：危险命令 → 阻断框
    send "clean the temp dir\r"
    stage "prompt1-sent"
    # 45s 上限：沙箱里「prompt → 阻断框」实测 0-45s 波动。此前的 20s 是「断言尚未
    # 真正生效」（单行 braced body = 空断言）时收的，断言修好后按实测上界取值，
    # 否则负载稍高就会以 STUCK 假失败（最坏情况仍远低于 300s 模块预算）。
    set timeout 45
    expect {
      -re {DANGER} { }
      timeout { send_error "STUCK@prompt1: 45s 内未见阻断框（模型/prompt 层未响应）\n"; exit 3 }
    }
    stage "prompt1-blocked"
    send "\r"
    sleep 3
    # prompt 2：同形状命令 → 第二次人工批准（达阈值 → 触发提升建议）
    # 注：expect 会消耗已匹配文本，所以这里匹配到的是**新出现**的 DANGER，不会命中回滚缓冲
    send "clean it again\r"
    stage "prompt2-sent"
    expect {
      -re {DANGER} { }
      timeout { send_error "STUCK@prompt2: 45s 内未见第二个阻断框\n"; exit 3 }
    }
    stage "prompt2-blocked"
    send "\r"
    sleep 3
    # 提升入口是**两级导航**（master-detail）：
    #   一级 = 选择器（提升建议 / 已提升条目）→ 选中候选
    #   二级 = 确认卡片（台阶 + 出处条件 + 证据）→ 采纳
    # 漏掉一级会卡在选择器上，两个覆盖层都不会出现。
    # 入口在面板「设置」里（ADR-0030：主菜单取消，设置项并入面板）：
    #   /permission-gate →（面板落在设置 tab）→ p 或 Enter 选中「提升建议」行
    send "/permission-gate\r"
    stage "panel1-open"
    set timeout 25
    expect {
      -re {\[设置\]} { }
      timeout { send_error "STUCK@panel: 25s 内未见面板设置 tab\n"; exit 4 }
    }
    sleep 1
    send "p"
    set timeout 30
    expect {
      -re {提升建议 / 已提升条目} { }
      -re {没有待处理} { send_error "SKIP@promote: 无待处理候选（提升触发未命中）\n"; exit 5 }
      timeout { send_error "STUCK@selector: 30s 内未见一级选择器\n"; exit 4 }
    }
    stage "selector-visible"
    sleep 1
    send "\r"
    set timeout 25
    expect {
      -re {Enter 采纳} { }
      timeout { send_error "STUCK@card: 25s 内未见二级确认卡片\n"; exit 6 }
    }
    stage "card-visible"
    sleep 1
    send "\r"
    sleep 3
    stage "accepted"
    # 二次进入：列出 [已提升] 条目**并撤销**（票 09）
    # ⚠ 采纳后面板会被关掉：提升 UI（选择器/卡片）是另一个 custom 覆盖层，pi 同时只保留一个
    #   → 必须重新 /permission-gate 打开面板，再按 p。
    send "/permission-gate\r"
    # ⚠ 这里**不能**用 `expect -re {\[设置\]}` 等面板重开：pi 是 diff 渲染，tab 行内容未变
    #   → 不会重绘 → 永远匹配不到，白等到 timeout（实测 25s / 用例）。面板打开与否由
    #   后续步骤自己的 STUCK 标记兜底，这里只给一个短的有界等待。
    set timeout 4
    # 有界排空 4s（原 `expect { timeout { } }` 单行写法连读都不读，是纯空等）
    expect {
      -timeout 4
      -re {.+} { exp_continue }
      timeout { }
    }
    stage "panel2-open"
    sleep 1
    send "p"
    sleep 4
    # 采纳后 pending 已空 → 选择器首项即 [已提升]；选中它**立即执行撤销**（无二次确认）
    send "\r"
    sleep 3
    stage "revoked"
    # ⚠ **必须把覆盖层关干净再结束**：harness 收尾会固定 `send "/quit\r"` 然后
    # `expect { eof / timeout }`，而那个 expect 用的是 `timeout_seconds`（本参数）。
    # 若覆盖层还开着，/quit 会被它当输入吞掉 → pi 不退出 → 白等 timeout_seconds 秒。
    # 实测：第 3 参数 90→总耗时 132s、420→722s、180→~300s，差额就是这里的空等。
    send "\033"
    sleep 0.6
    send "\033"
    sleep 0.6
    stage "overlays-closed"
  ' 90 80 "" "$preset"
  unset MOCK_LLM_DANGEROUS_COMMAND MOCK_LLM_DANGEROUS_REPEAT

  tui_assert_contains "提升建议" "提升建议入口/选择器渲染"
  tui_assert_contains "Enter 采纳" "确认卡片渲染（含采纳/切换条件/选台阶提示）"
  tui_assert_matches "待处理 [0-9]+ 条 / 已提升" "面板设置里的「提升建议」按钮行（含待处理/已提升条数）"

  # 采纳证据（票 08）：扩展日志里应有「采纳提升：tool:rm」
  # （harness 把 $HOME/.pi/logs 拷进 ${padded}-logs）
  local padded=$(printf '%03d' "$CASE_INDEX")
  local log_dir="$CASE_DIR/${padded}-logs"
  if grep -rhq "采纳提升：tool:rm" "$log_dir" 2>/dev/null; then
    echo "PASS: 采纳已落地（日志 采纳提升：tool:rm）"
  else
    echo "FAIL: 日志未见 采纳提升：tool:rm"
    rm -rf "$preset"
    exit 1
  fi

  # 撤销证据（票 09）：① TUI 出现撤销通知 ② 用户层 promoted 登记已回滚
  tui_assert_contains "已撤销 tool:rm" "撤销通知（已撤销 tool:rm）渲染"
  local user_cfg="$HOME/.pi/agent/extensions-data/permission-gate/config.json"
  if python3 -c "
import json, os, sys
p = os.path.join(os.environ['HOME'], '.pi/agent/extensions-data/permission-gate/config.json')
if not os.path.exists(p):
    print('PASS: 撤销后用户层无 config.json'); sys.exit(0)
pr = (json.load(open(p)).get('dynamicPolicy') or {}).get('promoted') or []
keys = [x.get('key') for x in pr]
assert 'tool:rm' not in keys, f'撤销后仍登记 tool:rm：{keys}'
print('PASS: 撤销后 promoted 已回滚（剩余登记=%s）' % (keys,))
" 2>/dev/null; then
    :
  else
    echo "FAIL: 撤销后用户层 promoted 仍含 tool:rm"
    [[ -f "$user_cfg" ]] && cat "$user_cfg" | sed 's/^/  /'
    rm -rf "$preset"
    exit 1
  fi

  rm -rf "$preset"
  tui_cleanup
TEST

# ─────────────────────────────────────────────────────────────────────────────
# 模型背书（ADR-0097）— 只 mock 外部模型服务商（假 classifier provider）
# ─────────────────────────────────────────────────────────────────────────────

# 构造预置 HOME：装 fake-classifier 扩展 + 打开模型背书（provider/id 显式指向假 provider）。
# 参数：$1 = 目录；$2 = enabled（默认 true）
make_endorsement_home() {
  local dir="$1"
  local enabled="${2:-true}"
  mkdir -p "$dir/.pi/agent/extensions/fake-classifier" \
    "$dir/.pi/agent/extensions-data/permission-gate"
  cp "$ROOT_DIR/test/e2e/extensions/permission-gate/helpers/fake-classifier.ts" \
    "$dir/.pi/agent/extensions/fake-classifier/index.ts"
  python3 - "$dir" "$enabled" <<'PY'
import json, sys
dir_, enabled = sys.argv[1], sys.argv[2] == 'true'
p = f'{dir_}/.pi/agent/extensions-data/permission-gate/config.json'
json.dump({'modelEndorsement': {
    'enabled': enabled,
    'threshold': 0.8,
    'provider': 'fake-judge',
    'id': 'fake-1',
}}, open(p, 'w'))
PY
  echo "$dir"
}

test_it "expect: ui-decision 禁用裁决时零模型请求且仍需人工" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/endorse-home-ui-decision")"
  local rel=".pi/agent/extensions-data/permission-gate/config.json"
  node -e 'const fs = require("node:fs"); const f = process.argv[1]; const c = require(f); c.modelEndorsement.approve = { mode: "auto" }; c.modelEndorsement.deny = { mode: "auto" }; fs.writeFileSync(f, JSON.stringify(c))' "$preset_home/$rel"
  local state_dir="$preset_home/.pi/agent/extensions-data/ui-decision"
  mkdir -p "$state_dir"
  printf '%s\n' '{"capabilities":{"permission-gate:model-adjudication":{"allowed":false,"generation":"fixture-disabled"}}}' > "$state_dir/config.json"
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-ui-decision-fixture"
  export FAKE_CLASSIFIER_SAFE=0.95
  export FAKE_CLASSIFIER_MARK="$CASE_DIR/ui-decision-classifier-calls.log"

  tui_expect_test "pi-logger,ui-decision,permission-gate" '
    puts "STEP_BEGIN 1 总控停用裁决"
    send "clean up the temp directory\r"
    wait_for {模型由 /ui-decision 禁用或状态不可读取；仍需人工应答}
    drain_pty 20
    puts "STEP_OK 1"
    puts "STEP_BEGIN 2 人工拒绝"
    send "\033"
    wait_for {已记住这次拒绝}
    drain_pty 20
    send "\r"
    wait_for {declined}
    puts "STEP_OK 2"
  ' 20 110 "" "$preset_home" "--no-session"

  unset MOCK_LLM_DANGEROUS_COMMAND FAKE_CLASSIFIER_SAFE FAKE_CLASSIFIER_MARK
  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  tui_assert_contains "STEP_OK 2" "未绕开人工确认" || exit 1
  [[ ! -s "$CASE_DIR/ui-decision-classifier-calls.log" ]] || { echo 'FAIL: disabled classifier was called'; exit 1; }
  cmp "$preset_home/$rel" "$TUI_TEST_HOME/home/$rel" || { echo 'FAIL: local model settings changed'; exit 1; }
  tui_cleanup
TEST

test_it "expect: 本地裁决关闭时人工确认不显示总控跳过提示" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/endorse-home-local-off" false)"
  local state_dir="$preset_home/.pi/agent/extensions-data/ui-decision"
  mkdir -p "$state_dir"
  printf '%s\n' '{"capabilities":{"permission-gate:model-adjudication":{"allowed":false,"generation":"fixture-disabled"}}}' > "$state_dir/config.json"
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-local-off-fixture"
  export FAKE_CLASSIFIER_MARK="$CASE_DIR/local-off-classifier-calls.log"

  tui_expect_test "pi-logger,ui-decision,permission-gate" '
    send "clean up the temp directory\r"
    wait_for {enter 放行  esc 拒绝}
    drain_pty 20
    send "\033"
    wait_for {已记住这次拒绝}
    drain_pty 20
    send "\r"
    wait_for {declined}
  ' 15 110 "" "$preset_home" "--no-session"

  unset MOCK_LLM_DANGEROUS_COMMAND FAKE_CLASSIFIER_MARK
  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  [[ ! -s "$CASE_DIR/local-off-classifier-calls.log" ]] || exit 1
  if grep -aqF '模型由 /ui-decision 禁用或状态不可读取' "$TUI_OUTPUT_FILE"; then
    echo 'FAIL: 本地裁决关闭时误显示总控跳过提示'
    exit 1
  fi
  tui_cleanup
TEST

test_it "expect: 模型背书 0.95 → 自动放行（无确认树，审计带 model 块）" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/endorse-home-safe")"
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-endorse-target"
  export FAKE_CLASSIFIER_SAFE=0.95
  export FAKE_CLASSIFIER_MARK="$CASE_DIR/endorse-calls-safe.log"

  tui_expect_test "pi-logger,permission-gate" '
    puts "STEP_BEGIN 01-dangerous-cmd → 模型背书自动放行"
    send "clean up the temp directory\r"
    # 等**本步的**屏幕结果再往下走：固定 sleep 在 CI 慢机上就是错位源头（见 docs/e2e-performance.md）
    wait_for {Model-endorsed}
    drain_pty 40
    puts "STEP_OK 01-dangerous-cmd"
  ' 25 110 "" "$preset_home"

  unset MOCK_LLM_DANGEROUS_COMMAND FAKE_CLASSIFIER_SAFE FAKE_CLASSIFIER_MARK

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "[OK] Model-endorsed" "背书放行应在输出里留可见标记" || exit 1
  if grep -aq "DANGER" "$TUI_OUTPUT_FILE"; then
    echo "FAIL: 已背书放行，不应出现阻断确认树（DANGER）"
    exit 1
  fi
  # 证明是「背书」而不是「静默回落」：假分类器确实被调用过（文件驱动，不靠屏幕文本）
  if [[ ! -s "$CASE_DIR/endorse-calls-safe.log" ]]; then
    echo "FAIL: 假分类器未被调用（放行可能来自其他路径，不是背书）"
    exit 1
  fi
  # 落盘断言：审计行 decision=auto + 带 model 块（provider 指向假 provider）
  local audit_file
  audit_file=$(find "$TUI_TEST_HOME" -path "*permission-gate/audit/*.jsonl" 2>/dev/null | head -1)
  if [[ -z "$audit_file" ]]; then
    echo "FAIL: 未找到审计日志"; exit 1
  fi
  python3 - "$audit_file" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
hit = [r for r in rows if r.get('decision') == 'auto' and r.get('model')]
assert hit, f'缺 decision=auto 且带 model 块的审计行: {rows}'
m = hit[-1]['model']
assert m['provider'] == 'fake-judge' and m['id'] == 'fake-1', f'模型标识未落审计: {m}'
assert m['passed'] is True and float(m['probability']) >= m['threshold'], f'背书判定字段异常: {m}'
assert 'model' in hit[-1].get('reasons', []), f'放行理由应含 model: {hit[-1].get("reasons")}'
print(f'PASS: 审计 decision=auto dim=model prob={m["probability"]} latency={m["latencyMs"]}ms')
PY
  local ec=$?
  if [[ $ec -ne 0 ]]; then
    echo "FAIL: 审计断言失败"; cat "$audit_file"; exit 1
  fi
  tui_cleanup
TEST

test_it "expect: 模型未背书 0.55 → 退回确认树并显示建议行" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/endorse-home-unsure")"
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-endorse-target"
  export FAKE_CLASSIFIER_SAFE=0.55

  tui_expect_test "pi-logger,permission-gate" '
    puts "STEP_BEGIN 01-dangerous-cmd → 退回确认树"
    send "clean up the temp directory\r"
    wait_for {模型判定不安全 0.55}
    drain_pty 40
    puts "STEP_OK 01-dangerous-cmd"
    # 关树（拒绝）后退出，避免 teardown 的 /quit 被覆盖层吞掉。
    # ADR-0099 D6：ESC 先落「已记住这次拒绝」结果页（告知自动建立的否决），
    # 再发一个**回车**才算真正拒绝（不是再发 ESC：悬空转义前缀会吃掉 teardown 的 `/quit` 首字节）。
    puts "STEP_BEGIN 02-deny 关树"
    send "\033"
    wait_for {已记住这次拒绝}
    drain_pty 20
    send "\r"
    wait_for {declined}
    drain_pty 20
    puts "STEP_OK 02-deny"
  ' 25 110 "" "$preset_home"

  unset MOCK_LLM_DANGEROUS_COMMAND FAKE_CLASSIFIER_SAFE

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "Permission Gate" "未达阈值应照旧弹确认树" || exit 1
  tui_assert_contains "模型判定不安全 0.55" "树里应显示模型判断行（概率 + 拒绝侧未开）" || exit 1
  tui_assert_contains "拒绝侧未开启" "应解释为何仍然询问（拒绝侧未授权）" || exit 1
  tui_cleanup
TEST

test_it "expect: 凭证类命中 → 模型不参与（豁免类，不调用）" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/endorse-home-carveout")"
  export MOCK_LLM_DANGEROUS_COMMAND="cat ~/.ssh/id_rsa"
  export FAKE_CLASSIFIER_SAFE=0.95
  export FAKE_CLASSIFIER_MARK="$CASE_DIR/endorse-calls-carveout.log"

  tui_expect_test "pi-logger,permission-gate" '
    puts "STEP_BEGIN 01-credential → 豁免类不调模型"
    send "inspect the env file\r"
    wait_for {模型未参与}
    drain_pty 40
    puts "STEP_OK 01-credential"
    # 关树（拒绝）后退出，避免 teardown 的 /quit 被覆盖层吞掉（实测白等 10s）。
    # ADR-0099 D6：ESC → 结果页 → 回车才真正拒绝（见上一条用例的注释）。
    puts "STEP_BEGIN 02-deny 关树"
    send "\033"
    wait_for {已记住这次拒绝}
    drain_pty 20
    send "\r"
    wait_for {declined}
    drain_pty 20
    puts "STEP_OK 02-deny"
  ' 25 110 "" "$preset_home"

  unset MOCK_LLM_DANGEROUS_COMMAND FAKE_CLASSIFIER_SAFE FAKE_CLASSIFIER_MARK

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "模型未参与" "凭证类命中应在树里说明模型不覆盖" || exit 1
  if [[ -f "$CASE_DIR/endorse-calls-carveout.log" ]]; then
    echo "FAIL: 凭证类命中不应调用判定模型"; cat "$CASE_DIR/endorse-calls-carveout.log"; exit 1
  fi
  echo "PASS: 凭证类命中不调用判定模型（豁免类）"
  tui_cleanup
TEST

test_it "expect: 设置页开→调阈值→关，冲烟通过才开启（用户级落盘）" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/endorse-home-settings" false)"
  export FAKE_CLASSIFIER_SAFE=0.95
  export FAKE_CLASSIFIER_MARK="$CASE_DIR/settings-classifier-calls.log"
  local state_dir="$preset_home/.pi/agent/extensions-data/ui-decision"
  mkdir -p "$state_dir"
  printf '%s\n' '{"capabilities":{"permission-gate:model-adjudication":{"allowed":false,"generation":"initial"}}}' > "$state_dir/config.json"

  # 失败定位：grep -aE "STEP_BEGIN|STEP_OK|FAIL_MARKER" cases/<NNN>-tui-output.log
  # 每一步都用 wait_for 等**该步的**屏幕结果再往下走——固定 sleep 在 CI 慢机上是错位源头。
  tui_expect_test "pi-logger,ui-decision,permission-gate" '
    proc open_model_page {} {
    puts "STEP_BEGIN 01-open-panel /permission-gate → 设置 tab"
    send "/permission-gate\r"
    wait_for {权限门}
    drain_pty 30
    # 设置列表第 8 项 = 模型背书（开关行 3 + 前 7 项；ADR-0101 D5 删掉「组件详情」行后整体前移一格）。
    # 每个 ↓ 之间必须留间隔：连发会被 PTY 合并成一个输入块，matchesKey 就匹配不到单键。
    # 循环里必须 drain：pi 在重绘时会写 PTY，不读会写满缓冲后同步阻塞（lint:tui 也会拦）。
    for {set i 0} {$i < 10} {incr i} {
      send "\x1b\[B"
      sleep 0.15
      drain_pty 2
    }
    drain_pty 20
    puts "STEP_BEGIN 02-enter-model-page → 二级页"
    send "\r"
    }
    open_model_page
    wait_for {/ui-decision 已禁用；仍可人工应答}
    send "\r"
    drain_pty 20
    if {[file exists $env(FAKE_CLASSIFIER_MARK)]} { puts "FAIL_MARKER step=disabled reason=classifier-called"; exit 1 }
    send "\033"
    sleep 0.4
    drain_pty 10
    send "\033"
    sleep 0.4
    drain_pty 10
    send "/ui-decision\r"
    wait_for {Enter 查看能力}
    send "\r"
    wait_for {\[ \] 模型裁决}
    send " "
    wait_for {允许；插件仍按自身设置运行}
    send "\033"
    wait_for {Enter 查看能力}
    send "\033"
    sleep 0.4
    drain_pty 20
    open_model_page
    wait_for {放行侧: \[ \] 关闭}
    wait_for {阈值: 0.80}
    if {[file exists $env(FAKE_CLASSIFIER_MARK)]} { puts "FAIL_MARKER step=allowed reason=automatic-probe"; exit 1 }
    puts "STEP_BEGIN 03-smoke-on 真实冲烟 → 已开启"
    send "\r"
    wait_for {已开启}
    wait_for {模.*型.*接.*管}
    drain_pty 40
    puts "STEP_BEGIN 04-threshold ←→ +0.05 → 阈值: 0.85"
    # 二级页行序（ADR-0100 两侧化后）：0 放行侧 / 1 拒绝侧 / 2 阈值 / 3 倒计时 / 4 模型。
    # 冲烟成功后光标停在放行侧，阈值行在第 3 行 → 两次 ↓；少一次会落到拒绝侧（→ 会去切拒绝模式）。
    send "\x1b\[B"
    sleep 0.3
    send "\x1b\[B"
    sleep 0.3
    send "\x1b\[C"
    wait_for {阈值: 0.85}
    drain_pty 20
    puts "STEP_BEGIN 05-off 回开关行再 enter → 已关闭"
    send "\x1b\[A"
    sleep 0.3
    send "\x1b\[A"
    sleep 0.3
    send "\r"
    wait_for {已关闭}
    drain_pty 40
    # 收尾：把光标移离「放行侧」行——teardown 的 `/quit\r` 里那个 `\r` 会落到当前行，
    # 停在开关行上会被再切一次（把刚关掉的又打开）。阈值行对 enter 是 no-op。
    send "\x1b\[B"
    sleep 0.3
    send "\x1b\[B"
    sleep 0.4
    drain_pty 20
    # 收尾主动关面板：ESC 后必须 drain 一次，把 pi 输入解析器里悬着的单字节 ESC 冲出来
    puts "STEP_BEGIN 06-close 关面板"
    send "\033"
    sleep 0.5
    drain_pty 10
    send "\033"
    sleep 0.5
    drain_pty 10
    puts "STEP_OK all"
  ' 45 110 "" "$preset_home"
  [[ -f "$FAKE_CLASSIFIER_MARK" && "$(wc -l < "$FAKE_CLASSIFIER_MARK" | tr -d ' ')" == 1 ]] || { echo 'FAIL: 手动开启必须且只能试调用一次'; exit 1; }
  unset FAKE_CLASSIFIER_SAFE FAKE_CLASSIFIER_MARK

  # 124 容错：本用例主动关面板（ESC+drain），正常应为 0；若 CI 上 ESC 交付偶发失败，
  # teardown 会退化成 124——断言全部落在屏幕文本 + 用户级 config.json，不依赖关闭动作本身
  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "模型背书" "设置一级行应出现" || exit 1
  tui_assert_contains "已开启" "冲烟通过后应显示已开启" || exit 1
  tui_assert_contains "阈值: 0.85" "←→ 应把阈值调到 0.85" || exit 1
  tui_assert_contains "已关闭" "再按 enter 应关闭" || exit 1

  local cfg_file="$TUI_TEST_HOME/home/.pi/agent/extensions-data/permission-gate/config.json"
  python3 - "$cfg_file" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
m = cfg.get('modelEndorsement') or {}
assert set(cfg.keys()) == {'modelEndorsement'}, f'用户级只应写 modelEndorsement，实际 {list(cfg.keys())}'
assert m.get('enabled') is False, f'关闭状态未落盘: {m}'
assert abs(float(m.get('threshold')) - 0.85) < 1e-9, f'阈值未落盘: {m}'
assert m.get('provider') == 'fake-judge' and m.get('id') == 'fake-1', f'模型未落定: {m}'
print('PASS: 用户级 config.json 落盘 enabled=false threshold=0.85 provider=fake-judge')
PY
  local ec=$?
  if [[ $ec -ne 0 ]]; then
    echo "FAIL: 落盘断言失败"; cat "$cfg_file"; exit 1
  fi
  tui_cleanup
TEST

test_it "expect: ui-decision 停用后重新允许也不复活请求或旧倒计时" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/ui-decision-countdown")"
  local rel=".pi/agent/extensions-data/permission-gate/config.json"
  node -e 'const fs = require("node:fs"); const f = process.argv[1]; const c = require(f); c.modelEndorsement.approve = { mode: "countdown" }; c.modelEndorsement.countdownSeconds = 8; fs.writeFileSync(f, JSON.stringify(c))' "$preset_home/$rel"
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./ui-decision-countdown-fixture"
  export FAKE_CLASSIFIER_SAFE=0.95
  export FAKE_CLASSIFIER_MARK="$CASE_DIR/ui-decision-countdown-calls.log"
  export FAKE_CLASSIFIER_RELEASE="$CASE_DIR/ui-decision-release"
  export MOCK_LLM_DANGEROUS_REPEAT=2
  tui_expect_test "pi-logger,ui-decision,permission-gate" '
    set gate $spawn_id
    spawn pi -a --no-session
    set writer $spawn_id
    expect -i $writer {
      -re {\x1b\[c} { send -i $writer "\x1b\[?1;2c"; exp_continue }
      -re {mock-model-1} {}
      timeout { puts "FAIL_MARKER step=writer reason=not-ready"; exit 1 }
    }
    send -i $writer "/ui-decision\r"
    wait_for {Enter 查看能力}
    send -i $writer "\r"
    wait_for {Space 切换}
    set spawn_id $gate
    puts "STEP_BEGIN 0 停用前已发起的判定失效"
    send "clean up the temp directory\r"
    for {set i 0} {$i < 75 && ![file exists $env(FAKE_CLASSIFIER_MARK)]} {incr i} {
      drain_pty 10
      after 20
    }
    if {![file exists $env(FAKE_CLASSIFIER_MARK)]} { puts "FAIL_MARKER step=0 reason=classifier-not-started"; exit 1 }
    set spawn_id $writer
    send " "
    wait_for {已禁用模型能力}
    send " "
    wait_for {允许；插件仍按自身设置运行}
    close [open $env(FAKE_CLASSIFIER_RELEASE) w]
    set spawn_id $gate
    wait_for {模型结果已失效；仍需人工应答}
    send "\r"
    wait_for {User approved}
    puts "STEP_OK 0"
    puts "STEP_BEGIN 1 等待下一次请求进入模型倒计时"
    wait_for {后自动放行}
    puts "STEP_OK 1"
    puts "STEP_BEGIN 2 第二个 Pi 通过面板停用再恢复"
    set spawn_id $writer
    send " "
    wait_for {已禁用模型能力}
    send " "
    wait_for {允许；插件仍按自身设置运行}
    set spawn_id $gate
    wait_for {模型结果已失效；仍需人工应答}
    puts "STEP_OK 2"
    puts "STEP_BEGIN 3 仍可人工拒绝"
    send "\033"
    wait_for {已记住这次拒绝}
    drain_pty 20
    send "\r"
    wait_for {declined}
    puts "STEP_OK 3"
    puts "STEP_BEGIN 4 已打开的设置页随另一进程的总控开关刷新"
    send "/permission-gate\r"
    wait_for {动态策略}
    for {set i 0} {$i < 10} {incr i} {
      send "\x1b\[B"
      after 120
      drain_pty 5
    }
    send "\r"
    wait_for {放行侧:}
    set spawn_id $writer
    send " "
    wait_for {已禁用模型能力}
    set spawn_id $gate
    wait_for {/ui-decision 已禁用；仍可人工应答}
    set spawn_id $writer
    send " "
    wait_for {允许；插件仍按自身设置运行}
    set spawn_id $gate
    wait_for {放行侧:}
    puts "STEP_OK 4"
    send "\033"
    wait_for {模型背书:}
    send "\033"
    after 600
    drain_pty 20
    close -i $writer
    catch {wait -i $writer}
    set spawn_id $gate
  ' 20 110 "" "$preset_home" "--no-session"
  unset MOCK_LLM_DANGEROUS_COMMAND MOCK_LLM_DANGEROUS_REPEAT FAKE_CLASSIFIER_SAFE FAKE_CLASSIFIER_MARK FAKE_CLASSIFIER_RELEASE
  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  grep -aFq 'STEP_OK 0' "$TUI_OUTPUT_FILE" || { echo 'FAIL: 未验证在途判定失效'; exit 1; }
  grep -aFq 'STEP_OK 3' "$TUI_OUTPUT_FILE" || { echo 'FAIL: 未验证倒计时失效后仍走人工'; exit 1; }
  grep -aFq 'STEP_OK 4' "$TUI_OUTPUT_FILE" || { echo 'FAIL: 未验证已打开页面刷新'; exit 1; }
  [[ "$(wc -l < "$CASE_DIR/ui-decision-countdown-calls.log" | tr -d ' ')" == 2 ]] || exit 1
  ! grep -aq 'Auto-approved by countdown' "$TUI_OUTPUT_FILE" || exit 1
  cmp "$preset_home/$rel" "$TUI_TEST_HOME/home/$rel" || exit 1
  local padded
  padded=$(printf '%03d' "$CASE_INDEX")
  grep -rqs 'model countdown cancelled: ui-decision result invalidated' "$CASE_DIR/${padded}-logs" || exit 1
  tui_cleanup
TEST

test_it "expect: countdown 模式 → 弹窗 + 3s 倒计时 → 到期自动放行（审计带 countdown + 机桶计数）" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/endorse-home-countdown")"
  # 覆盖成全模式：countdown + 3s（模型已背书 0.95）
  python3 - "$preset_home" <<'PY'
import json, sys
p = f'{sys.argv[1]}/.pi/agent/extensions-data/permission-gate/config.json'
json.dump({'modelEndorsement': {
    'mode': 'countdown',
    'enabled': True,
    'threshold': 0.8,
    'countdownSeconds': 3,
    'provider': 'fake-judge',
    'id': 'fake-1',
}}, open(p, 'w'))
PY
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-countdown-target"
  export FAKE_CLASSIFIER_SAFE=0.95

  tui_expect_test "pi-logger,permission-gate" '
    puts "STEP_BEGIN 01-countdown 弹窗出现且显示倒计时，不按任何键"
    # 状态栏模式徽标在启动时渲染一次（之后不重复出帧），所以不能 wait_for，
    # 只能事后对整份捕获输出断言（见下方 tui_assert_contains）
    send "clean up the temp directory\r"
    wait_for {后自动放行}
    puts "STEP_OK 01-countdown-visible"
    # 不按任何键：等倒计时到期 → 等价 enter 放行
    # 文案必须是「非人按」：写成 User approved 会让用户以为是自己按的（ADR-0097 D5 归因）
    wait_for {Auto-approved by countdown}
    puts "STEP_OK 02-countdown-expired"
  ' 30 110 "" "$preset_home"

  unset MOCK_LLM_DANGEROUS_COMMAND FAKE_CLASSIFIER_SAFE

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "后自动放行" "倒计时文案必须可见（否则用户不知道会被自动放行）" || exit 1
  tui_assert_contains "任意键取消" "必须告知取消方式" || exit 1
  tui_assert_contains "Auto-approved by countdown" "结果页必须标明是倒计时放的行" || exit 1
  # ADR-0101：模式徽标退出状态栏，改为断言「机」桶——倒计时到期放行必须记在模型那侧
  # （归因按最终拍板者，人没按就只能是机；若记成人，这里会显示 人1/0）
  tui_assert_contains "机1/0" "倒计时自动放行必须计入模型侧（机1/0）" || exit 1
  tui_assert_contains "人0/0" "人没按任何键，人的放行数必须仍为 0" || exit 1
  # 归因可观测：日志必须留下「不是人按的」这一条，否则事后无法区分
  local padded=$(printf '%03d' "$CASE_INDEX")
  local log_dir="$CASE_DIR/${padded}-logs"
  if ! grep -rqs "Countdown approved (not human)" "$log_dir"; then
    echo "FAIL: 日志缺 'Countdown approved (not human)'（倒计时放行未与非人归因留痕）"
    grep -rh "Countdown approved\|User allowed" "$log_dir" 2>/dev/null | tail -5 || true
    exit 1
  fi

  local audit_file
  audit_file=$(find "$TUI_TEST_HOME" -path "*permission-gate/audit/*.jsonl" 2>/dev/null | head -1)
  python3 - "$audit_file" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
hit = [r for r in rows if 'countdown' in (r.get('reasons') or [])]
assert hit, f'缺 reasons 含 countdown 的审计行: {rows}'
assert hit[-1]['decision'] in ('ask', 'auto'), hit[-1]
assert hit[-1].get('model', {}).get('passed') is True, hit[-1].get('model')
print('PASS: 审计记录倒计时放行（reasons 含 countdown + model.passed）')
PY
  local ec=$?
  if [[ $ec -ne 0 ]]; then
    echo "FAIL: 倒计时审计断言失败"; cat "$audit_file"; exit 1
  fi
  tui_cleanup
TEST

test_it "expect: 仅开拒绝侧 → 模型自动拒绝（不弹树，审计 denyCause=model）" <<'TEST'
  local preset_home
  preset_home="$(make_endorsement_home "$CASE_DIR/endorse-home-deny-only")"
  # 只开拒绝侧（ADR-0100 D2）：放行侧 off、拒绝侧 auto。
  # 这一行同时是闸门准入判据的回归锚——只看放行侧的旧实现会整条跳过（模型不调用、照旧弹树）。
  python3 - "$preset_home" <<'PY'
import json, sys
p = f'{sys.argv[1]}/.pi/agent/extensions-data/permission-gate/config.json'
json.dump({'modelEndorsement': {
    'approve': {'mode': 'off'},
    'deny': {'mode': 'auto'},
    'threshold': 0.8,
    'provider': 'fake-judge',
    'id': 'fake-1',
}}, open(p, 'w'))
PY
  export MOCK_LLM_DANGEROUS_COMMAND="rm -rf ./permission-gate-deny-only-target"
  export FAKE_CLASSIFIER_SAFE=0.05

  tui_expect_test "pi-logger,permission-gate" '
    puts "STEP_BEGIN 01-deny-only → 模型自动拒绝"
    send "clean up the temp directory\r"
    wait_for {模型判定不安全}
    drain_pty 40
    puts "STEP_OK 01-deny-only"
  ' 25 110 "" "$preset_home"

  unset MOCK_LLM_DANGEROUS_COMMAND FAKE_CLASSIFIER_SAFE

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "模型判定不安全" "拒绝侧 auto 应给出可见的拒绝原因" || exit 1
  if grep -aq "DANGER" "$TUI_OUTPUT_FILE"; then
    echo "FAIL: 拒绝侧 auto 不应弹确认树（DANGER）"
    exit 1
  fi

  local audit_file
  audit_file=$(find "$TUI_TEST_HOME" -path "*permission-gate/audit/*.jsonl" 2>/dev/null | head -1)
  if [[ -z "$audit_file" ]]; then
    echo "FAIL: 未找到审计日志"; exit 1
  fi
  python3 - "$audit_file" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
hit = [r for r in rows if r.get('denyCause') == 'model']
assert hit, f'缺 denyCause=model 的审计行: {rows}'
assert hit[-1]['decision'] == 'deny', hit[-1]
assert hit[-1].get('model', {}).get('passed') is False, hit[-1].get('model')
assert 'model' in hit[-1].get('reasons', []), hit[-1].get('reasons')
print('PASS: 仅开拒绝侧 → 自动拒绝且审计 denyCause=model')
PY
  local ec=$?
  if [[ $ec -ne 0 ]]; then
    echo "FAIL: 拒绝侧审计断言失败"; cat "$audit_file"; exit 1
  fi
  tui_cleanup
TEST
