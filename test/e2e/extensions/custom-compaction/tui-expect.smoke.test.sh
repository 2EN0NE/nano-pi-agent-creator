#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# custom-compaction — expect TUI 测试
# 验证：扩展在 TUI 模式加载不崩、/custom-compaction-setting 打开面板、
# 纯横线边框（ADR-0084）由 [REVIEW] 人工确认。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "custom-compaction (expect TUI mode)"

test_it "expect: 编号解析不写配置，删除仅在确认后写指定层" <<'TEST'
  local rel=".pi/agent/extensions-data/custom-compaction/config.json"
  local preset project
  preset=$(mktemp -d /tmp/cc-delete-preset-XXXXXX)
  project=$(mktemp -d /tmp/cc-delete-project-XXXXXX)
  git -C "$project" init -q
  trap 'rm -rf "$preset" "$project"' EXIT
  mkdir -p "$preset/$(dirname "$rel")"
  cat > "$preset/$rel" <<'JSON'
{"v":1,"methods":{"llm-2":{"id":"llm-2","label":"快速摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":true}}},"policy":{"id":"policy","label":"删除测试","gates":{"enabled":false},"rows":[{"when":{"minPercent":77},"use":"llm-2"}],"fallback":"wait","candidates":["llm-2"],"advisor":{"enabled":false}}}
JSON

  tui_expect_test "pi-logger,custom-compaction" '
    set user [file join $env(HOME) .pi agent extensions-data custom-compaction config.json]
    set project [file join [pwd] .pi extensions-data custom-compaction config.json]
    file mkdir [file dirname $project]
    file copy $user $project
    file copy $project $project.before
    puts "STEP_BEGIN 1 编号解析"
    send "/custom-compaction-setting delete-menu --scope project --id llm-2\r"
    expect {
      -re {展示：([a-f0-9-]{36})} { set display $expect_out(1,string) }
      timeout { puts "FAIL_MARKER step=1 reason=missing-display"; exit 1 }
    }
    drain_pty 20
    send "/custom-compaction-setting resolve-option $display 1\r"
    wait_for {/custom-compaction-setting delete-method --scope project --id llm-2}
    if {[catch {exec cmp $project.before $project}]} {
      puts "FAIL_MARKER step=1 reason=resolution-wrote"; exit 1
    }
    puts "STEP_OK 1"
    puts "STEP_BEGIN 2 面板发起并取消"
    send "/custom-compaction-setting\r"
    wait_for {m 跳到该方法}
    send "m"
    wait_for {项目级 · llm-2 · 1 条引用}
    wait_for {c 查看命令}
    send "?"
    wait_for {Enter 回填}
    send "\033"
    wait_for {c 查看命令}
    send "c"
    wait_for {查看删除命令}
    wait_for {/custom-compaction-setting delete-method --scope project --id llm-2}
    send "\033"
    wait_for {Enter 详情 · c 查看命令}
    send "\r"
    wait_for {编辑方法 llm-2 · 项目级}
    wait_for {删除方法（查看影响并确认）}
    send "jjjjjjj\r"
    wait_for {删除被引用的方法}
    send "\r"
    wait_for {编辑方法 llm-2 · 项目级}
    send "\033"
    wait_for {Enter 详情 · c 查看命令}
    send "q"
    sleep 1
    drain_pty 20
    if {[catch {exec cmp $project.before $project}]} {
      puts "FAIL_MARKER step=2 reason=cancel-wrote"; exit 1
    }
    puts "STEP_OK 2"
    puts "STEP_BEGIN 3 确认"
    send "/custom-compaction-setting delete-method --scope project --id llm-2\r"
    wait_for {删除被引用的方法}
    send "\033\[B"
    send "\r"
    wait_for {已保存到项目级配置}
    puts "STEP_OK 3"
  ' 12 100 "$project" "$preset" "--no-session"

  [[ "$TUI_EXIT_CODE" -eq 0 || "$TUI_EXIT_CODE" -eq 124 ]] || exit 1
  tui_assert_contains "STEP_OK 3" "确认流程完成" || exit 1
  cmp "$preset/$rel" "$TUI_TEST_HOME/home/$rel" || { echo 'FAIL: user config changed'; exit 1; }
  local project_config="$project/.pi/extensions-data/custom-compaction/config.json"
  node -e 'const c = require(process.argv[1]); if (Object.hasOwn(c.methods, "llm-2")) process.exit(1)' \
    "$project_config" || { echo 'FAIL: project method was not removed'; exit 1; }
  local padded
  padded=$(printf '%03d' "$CASE_INDEX")
  cp "$project_config.before" "$CASE_DIR/${padded}-project-before.json"
  cp "$project_config" "$CASE_DIR/${padded}-project-after.json"
  for log_dir in "$project/.pi/logs" "$TUI_TEST_HOME/home/.pi/logs"; do
    if [[ -d "$log_dir" ]]; then cp -R "$log_dir/." "$CASE_DIR/${padded}-logs/"; fi
  done
  grep -rqs 'delete-method cancelled scope=project method=llm-2' "$CASE_DIR/${padded}-logs" || { echo 'FAIL: missing cancellation audit'; exit 1; }
  grep -rqs 'delete-method saved scope=project method=llm-2' "$CASE_DIR/${padded}-logs" || { echo 'FAIL: missing save audit'; exit 1; }
  rm -rf "$preset"
  tui_cleanup
TEST

test_it "expect: 自定义方法 ID 保留引号内的连续空格" <<'TEST'
  local project config
  project=$(mktemp -d /tmp/cc-custom-id-XXXXXX)
  trap 'rm -rf "$project"' EXIT
  config="$project/.pi/extensions-data/custom-compaction/config.json"
  mkdir -p "$(dirname "$config")"
  printf '%s\n' '{"v":1,"methods":{"llm.v2  test":{"id":"llm.v2  test","label":"快速摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":true}}},"policy":{"id":"policy","label":"删除测试","gates":{"enabled":false},"rows":[{"when":{"minPercent":77},"use":"llm.v2  test"}],"fallback":"wait","candidates":["llm.v2  test"],"advisor":{"enabled":false}}}' > "$config"
  cp "$config" "$config.before"

  tui_expect_test "pi-logger,custom-compaction" '
    puts "STEP_BEGIN 1 展示及解析自定义方法"
    send {/custom-compaction-setting delete-menu --scope project --id "llm.v2  test"}
    send "\r"
    expect {
      -re {展示：([a-f0-9-]{36})} { set display $expect_out(1,string) }
      timeout { puts "FAIL_MARKER step=1 reason=missing-display"; exit 1 }
    }
    send "/custom-compaction-setting resolve-option $display 1\r"
    expect {
      -re {(/custom-compaction-setting delete-method --scope project --id "llm\.v2  test")} { set command $expect_out(1,string) }
      timeout { puts "FAIL_MARKER step=1 reason=missing-command"; exit 1 }
    }
    exec cmp [file join [pwd] .pi extensions-data custom-compaction config.json.before] [file join [pwd] .pi extensions-data custom-compaction config.json]
    puts "STEP_OK 1"
    puts "STEP_BEGIN 2 执行解析所得命令，确认目标后取消"
    send "$command\r"
    # 确认框描述里嵌着沙箱路径（loaded.file），路径长度不同会让换行点不同：
    # 长子串跨行就匹配不上（实测 CI 的 /home/runner/work/... 比本地长，第三段被拆断）。
    # 故只匹配行内短片段；完整文案（labal/id/规则数）由 settings-panel 的 vitest 钉住。
    wait_for {删除被引用的方法}
    wait_for {快速摘要}
    wait_for {引用将失效}
    send "\033"
    sleep 0.5
    drain_pty 20
    puts "STEP_OK 2"
  ' 15 120 "$project" "" "--no-session"

  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  tui_assert_contains 'STEP_OK 2' '解析所得命令匹配原方法并进入确认' || exit 1
  cmp "$config.before" "$config" || exit 1
  tui_cleanup
TEST

test_it "expect: 切离会话并返回后旧删除编号失效" <<'TEST'
  local fixture config helper
  fixture=$(mktemp -d /tmp/cc-session-XXXXXX)
  trap 'rm -rf "$fixture"' EXIT
  config="$fixture/project/.pi/extensions-data/custom-compaction/config.json"
  helper="$fixture/home/.pi/agent/extensions/switch-session.ts"
  mkdir -p "$(dirname "$config")" "$(dirname "$helper")"
  cp "$ROOT_DIR/test/e2e/extensions/custom-compaction/helpers/switch-session.ts" "$helper"
  printf '%s\n' '{"v":1,"methods":{"llm-2":{"id":"llm-2","label":"快速摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":true}}},"policy":{"id":"policy","label":"删除测试","gates":{"enabled":false},"rows":[{"when":{"minPercent":77},"use":"llm-2"}],"fallback":"wait","candidates":["llm-2"],"advisor":{"enabled":false}}}' > "$config"
  cp "$config" "$config.before"
  local id
  for id in alpha beta; do
    {
      printf '{"type":"session","version":3,"id":"%s","timestamp":"2026-01-01T00:00:00Z","cwd":"%s"}\n' "$id" "$(cd "$fixture/project" && pwd -P)"
      printf '{"type":"message","id":"entry-1","parentId":null,"timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"CC_SESSION_%s","timestamp":1767225600000}}\n' "$id"
    } > "$fixture/project/$id.jsonl"
  done

  # Deliberately use persisted fixtures: the assertion is about switching away and back.
  tui_expect_test "custom-compaction" '
    proc show_menu {} {
      send "/custom-compaction-setting delete-menu --scope project --id llm-2\r"
      expect {
        -re {展示：([a-f0-9-]{36})} { return $expect_out(1,string) }
        timeout { puts "FAIL_MARKER missing-display"; exit 1 }
      }
    }
    send "/cc-test-session alpha\r"
    wait_for {CC_SESSION_alpha}
    set display [show_menu]
    send "/custom-compaction-setting resolve-option $display 1\r"
    wait_for {/custom-compaction-setting delete-method --scope project --id llm-2}
    foreach id {beta alpha} {
      send "/cc-test-session $id\r"
      wait_for "CC_SESSION_$id"
      send "/custom-compaction-setting resolve-option $display 1\r"
      expect {
        -re {delete-method --scope project --id llm-2} { puts "FAIL_MARKER stale-display-resolved"; exit 1 }
        -re {编号无效、已过期或不属于本会话} { puts "STEP_OK $id stale-display-rejected" }
        timeout { puts "FAIL_MARKER missing-stale-display-rejection"; exit 1 }
      }
    }
    set fresh [show_menu]
    send "/custom-compaction-setting resolve-option $fresh 1\r"
    wait_for {/custom-compaction-setting delete-method --scope project --id llm-2}
    puts "STEP_OK new-display-resolved"
  ' 20 100 "$fixture/project" "$fixture/home"
  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  tui_assert_contains 'STEP_OK alpha stale-display-rejected' '返回原会话后旧编号仍失效' || exit 1
  tui_assert_contains 'STEP_OK new-display-resolved' '新展示仍可解析' || exit 1
  cmp "$config.before" "$config" || { echo 'FAIL: resolving an option wrote config'; exit 1; }
  tui_cleanup
TEST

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

test_it "expect: 面板关闭后输入路径可用（Esc / q 各一次），日志无 ERROR" <<'TEST'
  # wait_for 的标记必须是**覆盖层独有**的（顶边框 `── custom-compaction`）：
  # 用裸 `custom-compaction` 会命中启动横幅 `[Extensions] custom-compaction, mock-llm`，
  # 于是「第二次打开」在面板从未重开时也会通过（空断言）。
  # expect 的 `expect` 是**增量读流**，标记被消费后不会重复命中 → 每次 send 后仍能等到标记
  # 就等于「这次 send 之后确实新画了一帧面板」。
  tui_expect_test "custom-compaction" '
    send "/custom-compaction-setting\r"
    wait_for {── custom-compaction}
    sleep 1
    send "q"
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
  # 两次关闭分别用 q 与 Esc：面板提示行写的是「esc 关闭」，这条路径必须真验
  # （Esc 路径在 e2e 里失效过，单测的 `handleInput('\x1b')` 覆盖不到 PTY 投递）。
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

# ── Test 6: `/reload` 后仍能从磁盘重建策略（ADR-0109 D7/D10）──
# reload 会清空全部内存状态；策略只存在磁盘上（config.json + decisions/*.jsonl），
# 所以判据是「reload 之后面板/决定器读到的是同一份策略」，而不是屏幕无报错。
# 用带特征值的预置策略（77%）而不是默认值：默认值在迁移路径也会出现，无法区分。
test_it "expect: /reload 后面板仍读到磁盘上的策略" <<'TEST'
  local rel=".pi/agent/extensions-data/custom-compaction/config.json"
  local preset
  preset=$(mktemp -d /tmp/cc-reload-preset-XXXXXX)
  mkdir -p "$preset/$(dirname "$rel")"
  cat > "$preset/$rel" <<'JSON'
{"v":1,"methods":{"default":{"id":"default","label":"默认摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":true}}},"policy":{"id":"policy","label":"重载测试","gates":{"enabled":true,"minMessagesSinceCompact":2,"cooldownMs":60000,"maxConsecutiveIneffective":2},"rows":[{"when":{"minPercent":77},"use":"default"}],"fallback":"wait","candidates":["default"],"advisor":{"enabled":false,"minConfidence":0.7}}}
JSON

  tui_expect_test "custom-compaction" '
    drain_pty 20
    send "/reload\r"
    wait_for {Reloaded keybindings}
    sleep 1
    send "/custom-compaction-setting\r"
    wait_for {── custom-compaction}
    sleep 1
    drain_pty 40
    send "q"
    sleep 1
  ' 40 80 "" "$preset"

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  local P=0 F=0
  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF "用量 ≥ 77%"; then
    P=$((P+1)); echo "[PASS] reload 后面板仍读到磁盘策略（用量 ≥ 77%）"
  else
    F=$((F+1)); echo "[FAIL] reload 后面板未读到磁盘策略（策略重建失败）"
  fi
  # 策略文件必须未被改写（reload 不是迁移/重置的时机）
  local rows_before rows_after
  rows_before=$(node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).policy.rows))' "$preset/$rel")
  rows_after=$(node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).policy.rows))' "$TUI_TEST_HOME/home/$rel")
  if [[ "$rows_before" == "$rows_after" ]]; then
    P=$((P+1)); echo "[PASS] reload 未改写策略文件"
  else
    F=$((F+1)); echo "[FAIL] reload 改写了策略文件 ($rows_after)"
  fi

  rm -rf "$preset"
  echo "P=$P F=$F"
  tui_cleanup
  exit $F
TEST

# ── Test 5: 面板遮蔽标记 + J 调序写回配置（ADR-0109 D12 / 验证方式）──
# 判据落在**配置产物**（调序是否真的写进 config.json）；屏幕文本只用于"遮蔽标记出现"。
# 预置配置走 tui_expect_test 的第 6 参数 preset_home_dir（镜像 $HOME 结构）：
# 不要自己 export HOME —— tui_expect_test 内部会重建沙箱并覆盖 HOME。
test_it "expect: 面板显示遮蔽标记，J 调序写回 config.json" <<'TEST'
  local rel=".pi/agent/extensions-data/custom-compaction/config.json"
  local preset
  preset=$(mktemp -d /tmp/cc-panel-preset-XXXXXX)
  mkdir -p "$preset/$(dirname "$rel")"
  # 策略：第 2 行是无条件行（不在末尾）→ 第 3 行静态不可达，面板必须标 [被遮蔽]
  cat > "$preset/$rel" <<'JSON'
{"v":1,"methods":{"default":{"id":"default","label":"默认摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":true}},"passthrough":{"id":"passthrough","label":"直通","executor":{"kind":"passthrough"},"profile":{"loss":"summarize","cost":"free"},"aftermath":{}}},"policy":{"id":"policy","label":"测试策略","gates":{"enabled":true,"minMessagesSinceCompact":2,"cooldownMs":60000,"maxConsecutiveIneffective":2},"rows":[{"when":{"minPercent":90},"use":"default"},{"use":"default"},{"when":{"minPercent":10},"use":"passthrough"}],"fallback":"wait","candidates":["default","passthrough"],"advisor":{"enabled":false,"minConfidence":0.7}}}
JSON

  # 单引号脚本 + argv 传路径：避免嵌套引号与"$VAR 后紧跟全角标点"两个坑
  # 比**整行 JSON**（含 when）：前两行 use 相同，只比 use 会看不出调序
  local rows_of='const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify(c.policy.rows))'
  local before
  before=$(node -e "$rows_of" "$preset/$rel")
  echo "=== rows before: $before"

  tui_expect_test "custom-compaction" '
    send "/custom-compaction-setting\r"
    wait_for {── custom-compaction}
    sleep 1
    drain_pty 40
    send "J"
    sleep 2
    drain_pty 40
    send "q"
    sleep 1
  ' 30 80 "" "$preset"

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  local P=0 F=0
  # 1. 遮蔽标记：第 3 行被无条件行遮蔽 → 面板必须显示（不是靠日志文本推断）
  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF "[被遮蔽]"; then
    P=$((P+1)); echo "[PASS] 面板显示 [被遮蔽] 标记"
  else
    F=$((F+1)); echo "[FAIL] 面板未显示 [被遮蔽]（静态可达性判定丢失）"
  fi

  # 2. 调序写回配置：J 把选中行下移一位 → 沙箱内 config.json 的行序必须变化
  local cfg="$TUI_TEST_HOME/home/$rel"
  local after="(missing)"
  [[ -f "$cfg" ]] && after=$(node -e "$rows_of" "$cfg")
  echo "=== rows after:  $after"
  if [[ "$after" != "(missing)" && "$after" != "$before" ]]; then
    P=$((P+1)); echo "[PASS] J 调序已写回 config.json: $before -> $after"
  else
    F=$((F+1)); echo "[FAIL] 调序未写回 config.json ($after)"
  fi

  rm -rf "$preset"
  tui_cleanup
  exit $F
TEST

# ── Test 4: turn_end 无中断边界压缩（不再发隐形续跑）───────────
# 新语义（ADR-0188）：常规主动压缩发起点在 `turn_end`，直接提交压缩草稿，
# **不**触发 `aftermath.autoContinue`（无隐形 marker）。此处验证：
#   ① 无中断边界压缩确实发生（日志 `turn_end compaction completed`）；
#   ② 不再发送 `Auto-continue: sending invisible marker`；
#   ③ 决策记录带 `boundary:"turn_end"`；
#   ④ 多轮用户 prompt 仍正常完成、无 marker 泄漏。
#
# 为什么发 12 个 prompt：Pi 的 prepareCompaction 用 keepRecentTokens=20000 从后往前
# 累积找切分点。单条超长 user 消息会把切分点顶到第一条消息，messagesToSummarize 为空
# （"Nothing to compact"）。多条 user 消息（每条 <20000 tokens）累积 >20000 后，
# 切分点落在中间，才有可摘要的历史。
test_it "expect: turn_end mid-run compaction without invisible continue" <<'TEST'
  export MOCK_LLM_RECORD_CONTEXT=1
  local TH=$(mktemp -d /tmp/cc-inv-XXXXXX)

  # 手动搭沙箱（复用 tui 辅助，避免 tui_expect_test 在 spawn 前无法注入 config）
  # 隐形 marker 的过滤已集中到 pi-journal（ADR-0108），沙箱必须带上它，否则 marker 不会被过滤
  tui_copy_extensions "$TH/.pi/extensions" "custom-compaction,pi-journal,pi-logger,mock-llm"
  mkdir -p "$TH/.pi/logs"
  tui_setup_sandbox_home "$TH"

  # 配置：v2 策略（minPercent 20，与默认阈值一致）——turn_end 无中断路径不触发 aftermath.autoContinue
  mkdir -p "$HOME/.pi/agent/extensions-data/custom-compaction"
  cat > "$HOME/.pi/agent/extensions-data/custom-compaction/config.json" <<'JSON'
{"v":1,"methods":{"default":{"id":"default","label":"默认摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":true,"injectContinueText":false}},"passthrough":{"id":"passthrough","label":"直通（交给 pi 默认摘要）","executor":{"kind":"passthrough"},"profile":{"loss":"summarize","cost":"free"},"aftermath":{"autoContinue":true,"injectContinueText":false}}},"policy":{"id":"policy","label":"turn_end 边界压缩","gates":{"enabled":true,"minMessagesSinceCompact":2,"cooldownMs":60000,"maxConsecutiveIneffective":2},"rows":[{"when":{"minPercent":20},"use":"default"}],"fallback":"wait","candidates":["default","passthrough"],"advisor":{"enabled":false}}}
JSON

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
  # 1. 无中断边界压缩发生（确定性，非 REVIEW）
  if [ -n "$ext_log" ] && grep -q "turn_end compaction completed" "$ext_log" 2>/dev/null; then
    P=$((P+1)); echo "[PASS] turn_end boundary compaction completed"
  else
    F=$((F+1)); echo "[FAIL] turn_end boundary compaction did not run"
  fi
  # 2. 无中断路径不再发隐形续跑（新语义）
  if [ -n "$ext_log" ] && grep -q "Auto-continue: sending invisible marker" "$ext_log" 2>/dev/null; then
    F=$((F+1)); echo "[FAIL] auto-continue invisible marker sent on turn_end path (should be suppressed)"
  else
    P=$((P+1)); echo "[PASS] no invisible continue marker on turn_end path"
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

# ── Test 5: Invisible continue 完整链路（中断式路径，ADR-0188 D4 保留）──
# turn_end 无中断路径不再触发 `aftermath.autoContinue`，但**中断式**压缩（宿主阈值、
# 外部适配器、prepareCompaction 不可用）仍保留该语义。此处覆盖其完整链路：
#   宿主阈值压缩 → 发隐形 marker → context hook 过滤 → LLM 零文本 → 新 turn 恢复。
# 触发方式：关掉插件策略门（turn_end/agent_end 都不发起），调小模型 contextWindow
# 与 reserveTokens，让 pi 自己的阈值压缩（reason=threshold）在 2~3 轮内触发。
test_it "expect: invisible continue full chain on interruptive host compaction" <<'TEST'
  export MOCK_LLM_RECORD_CONTEXT=1
  local TH=$(mktemp -d /tmp/cc-inv-int-XXXXXX)
  tui_copy_extensions "$TH/.pi/extensions" "custom-compaction,pi-journal,pi-logger,mock-llm"
  mkdir -p "$TH/.pi/logs"
  tui_setup_sandbox_home "$TH"

  # 插件策略门关闭 → turn_end 无中断路径不发起；由宿主 pi 的阈值触发中断式压缩
  mkdir -p "$HOME/.pi/agent/extensions-data/custom-compaction"
  cat > "$HOME/.pi/agent/extensions-data/custom-compaction/config.json" <<'JSON'
{"v":1,"methods":{"default":{"id":"default","label":"默认摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":true,"injectContinueText":false}}},"policy":{"id":"policy","label":"中断式隐形续跑","gates":{"enabled":false,"minMessagesSinceCompact":4,"cooldownMs":60000,"maxConsecutiveIneffective":2},"rows":[{"when":{"minPercent":1},"use":"default"}],"fallback":"wait","candidates":["default"],"advisor":{"enabled":false}}}
JSON

  # 宿主阈值 = contextWindow - reserveTokens：调小 window 让 pi 自己的 threshold 压缩快速触发
  node -e '
    const fs = require("node:fs");
    const p = process.argv[1];
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    for (let i = 0; i < j.providers["mock-llm"].models.length; i++) {
      j.providers["mock-llm"].models[i].contextWindow = 4000;
      j.providers["mock-llm"].models[i].maxTokens = 1024;
    }
    fs.writeFileSync(p, JSON.stringify(j));
  ' "$HOME/.pi/agent/models.json"
  node -e '
    const fs = require("node:fs");
    const p = process.argv[1];
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    j.compaction = { enabled: true, reserveTokens: 1024, keepRecentTokens: 64 };
    fs.writeFileSync(p, JSON.stringify(j));
  ' "$HOME/.pi/agent/settings.json"

  # 4 个 prompt（每个 ~1700 tokens），第 2 轮后越过阈值触发宿主压缩
  local n
  for n in $(seq 1 4); do
    {
      printf 'Prompt %s: ' "$n"
      for _ in $(seq 1 60); do
        printf 'The quick brown fox jumps over the lazy dog while the slow turtle reads ancient scrolls in the morning light. '
      done
    } > "$TH/prompt$n.txt"
  done

  export TH
  {
    echo '#!/usr/bin/env expect'
    echo 'set timeout 120'
    echo 'log_user 1'
    echo 'set stty_init "cols 80 rows 24"'
    echo 'cd $env(TH)'
    echo 'spawn pi -a'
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
    for n in $(seq 1 4); do
      echo "send \"[exec cat \$env(TH)/prompt$n.txt]\\r\""
      echo 'sleep 6'
    done
    echo 'sleep 20'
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

  local ext_log=$(ls -t "$TH"/.pi/logs/custom-compaction_*.log "$HOME"/.pi/logs/custom-compaction_*.log 2>/dev/null | grep -vE '_lab_|_config_' | head -1)
  echo "=== Log: $ext_log ==="
  [ -n "$ext_log" ] && grep -E "Compaction completed|Auto-continue|invisible marker" "$ext_log" || echo "(no ext log)"

  local P=0 F=0
  # 1. 中断式压缩成功后发送隐形 marker（ADR-0188 D4 保留的语义）
  if [ -n "$ext_log" ] && grep -q "Auto-continue: sending invisible marker" "$ext_log" 2>/dev/null; then
    P=$((P+1)); echo "[PASS] invisible marker sent after interruptive compaction"
  else
    F=$((F+1)); echo "[FAIL] invisible marker not sent (interruptive compaction path regressed)"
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
