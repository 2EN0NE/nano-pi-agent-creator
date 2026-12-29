#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# pi-model-router — 加载冒烟（真实 pi，仅 mock LLM）
#
# 只验证「扩展能被 pi 装载」：启动资源清单里出现它，且进程不崩。
# 为什么不用 print 模式（`--prompt hi`）：本扩展在 input 阶段会先做一次 tier 分类
# （默认 classifier 开启），会额外消耗一次 mock 响应，`--expect-no-error` 因
# 「No more faux responses queued」而假红——那是夹具问题，不是装载失败。
# 路由行为的断言见后续用例。
# 注意：tui_expect_test 的就绪门会消费启动输出；启动时就已出现的标记不能再用
# wait_for（它只等后续新输出，会空等到超时），直接用 sleep/drain + tui_assert_contains。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "pi-model-router extension"

test_it "loads in TUI and appears in the startup resource list" <<'TEST'
  # 三次脚本化响应：启动探针 1 次 + 分类 1 次 + 真实 turn 1 次（mock 每次调用消耗一条）
  export MOCK_LLM_TOOL_SCRIPT='[{"text":"ok"},{"text":"ok"},{"text":"hello from mock"}]'
  tui_expect_test "pi-model-router" '
    sleep 1
    drain_pty 20
  ' 30

  tui_assert_contains "pi-model-router" "extension must appear in the startup resource list"
  tui_cleanup
TEST

test_it "publishes the router status line in this repo's TUI format" <<'TEST'
  # TUI 硬规范：状态栏文本必须以 `| <key>:` 开头。派发级的决策记录断言需要多次
  # 脚本化响应（探针 + 分类 + turn 各消耗一次），留给决策视图用例（ticket 17）一起做；
  # 记录写出本身已由 test/vitest/extensions/pi-model-router-decisions.test.ts 断言。
  tui_expect_test "pi-model-router" '
    sleep 1
    drain_pty 20
  ' 30

  tui_assert_contains "| router:" "status line must use the | <key>: prefix"
  tui_cleanup
TEST

test_it "toggles routing off from the status panel with o" <<'TEST'
  # 状态视图按 o 切换开关：走与 /model-router off 相同的持久化（opt-in 标记 enabled=false）。
  local work="$PWD/.pi/tmp/router-panel-toggle-$$"
  rm -rf "$work"
  mkdir -p "$work/.pi/extensions-data/pi-model-router"
  printf '%s' '{"enabled":true,"classifier":{"enabled":false},"cache":{"enabled":false},"models":{"general":["mock-llm/*"]}}' \
    > "$work/.pi/extensions-data/pi-model-router/config.json"

  tui_expect_test "pi-model-router" '
    sleep 1
    send "/model-router\r"
    wait_for {模型路由器}
    sleep 1
    send "o"
    sleep 2
    send "q"
    sleep 1
    drain_pty 20
  ' 60 80 "$work"

  local marker
  marker=$(find "$HOME/.pi/agent/extensions-data/pi-model-router/runtime" -name 'router-opted-in.json' 2>/dev/null | head -1)
  if [[ -z "$marker" ]] || ! grep -q '"enabled": *false' "$marker"; then
    echo "FAIL: 面板按 o 没有把开关落盘（opt-in 标记应为 enabled=false）: $(cat "$marker" 2>/dev/null)"
    rm -rf "$work"; tui_cleanup; exit 1
  fi
  echo "PASS: 面板状态视图 o 开关路由落盘（enabled=false）"
  rm -rf "$work"; tui_cleanup
TEST

test_it "opens the router panel without box-drawing residue" <<'TEST'
  # 无参 /model-router 在 TUI 下打开面板（ADR-0084 纯横线）。PTY 抓不到 overlay 的定位绘制，
  # 所以这里断言两件能可靠判定的事：不崩 + 输出里没有竖线/方角残留；视觉细节走 [REVIEW]。
  tui_expect_test "pi-model-router" '
    sleep 1
    send "/model-router\r"
    sleep 2
    drain_pty 20
  ' 40

  local stripped="$TUI_TEST_HOME/stripped.txt"
  strip_ansi < "$TUI_OUTPUT_FILE" > "$stripped"
  if grep -q '┌\|┐\|└\|┘\|│' "$stripped"; then
    echo "FAIL: box-drawing corner/bar residue in panel output"
    tui_cleanup
    exit 1
  fi
  echo "PASS: no box corners or vertical bars"
  tui_cleanup
  mark_for_review "检查 /model-router 面板：顶边框 '── 模型路由器 '、第二行 tab 条六视图（当前页 [高亮]）、底边框纯横线、7 个中文字段对齐、footer 键位（含 o 开关路由 / p 钉住）；配置视图含默认档位/策略/信号/模型池与 a/d/s/n/b/e/w/g 键位；分类器 tab 含开关/后端/模型/接管状态/criteria"
TEST

test_it "cycles all six panel views and closes without crashing" <<'TEST'
  # 六视图逐个切换 + 刷新 + 关闭：断言的是「切视图不崩、不残留竖线」。
  # 内容正确性由 headless 快照与真实扩展接线测试（pi-model-router-panel*.test.ts）负责。
  tui_expect_test "pi-model-router" '
    sleep 1
    send "/model-router\r"
    sleep 1
    send "\t"
    sleep 1
    send "\t"
    sleep 1
    send "\t"
    sleep 1
    send "\t"
    sleep 1
    send "\t"
    sleep 1
    send "r"
    sleep 1
    send "q"
    sleep 2
    drain_pty 20
  ' 45

  local stripped="$TUI_TEST_HOME/stripped.txt"
  strip_ansi < "$TUI_OUTPUT_FILE" > "$stripped"
  if grep -q '│' "$stripped"; then
    echo "FAIL: vertical bar residue after view cycling"
    tui_cleanup
    exit 1
  fi
  echo "PASS: six views cycled, panel closed, no vertical bars"
  tui_cleanup
TEST

test_it "pauses when the active preset declares model (record + no dispatch)" <<'TEST'
  # 票 14 的核心：preset 声明 model 时 router 退避——不派发、写 paused-by-preset 记录。
  # 沙箱放在仓库外：策略链从 cwd 扫到 `/`，开发机上的祖先 preset.jsonc 会渗进来。
  local sandbox="${TMPDIR:-/tmp}/mitsupi-e2e-router-preset-$$"
  rm -rf "$sandbox"
  mkdir -p "$sandbox/home/.pi/agent/extensions" "$sandbox/.pi/extensions" \
    "$sandbox/.pi/extensions-data/preset"

  for unit in preset pi-logger pi-config pi-state selector; do
    cp -r "$ROOT_DIR/extensions/meta/$unit" "$sandbox/.pi/extensions/$unit"
  done
  cp -r "$ROOT_DIR/extensions/auto/pi-model-router" "$sandbox/.pi/extensions/pi-model-router"
  mkdir -p "$sandbox/.pi/extensions/mock-llm" "$sandbox/.pi/extensions/preset-probe"
  cp "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" "$sandbox/.pi/extensions/mock-llm/index.ts"
  cp "$ROOT_DIR/test/e2e/helpers/preset-probe.ts" "$sandbox/.pi/extensions/preset-probe/index.ts"
  cp "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" "$sandbox/.pi/pi-logger.json"
  zenone_link_packages "$sandbox"
  # 插件运行期依赖（ajv）：沙箱只拷插件目录，不链就会 Cannot find module 'ajv'
  mkdir -p "$sandbox/node_modules"
  for dep in ajv fast-deep-equal fast-uri json-schema-traverse require-from-string; do
    [[ -d "$ROOT_DIR/node_modules/$dep" ]] && ln -sfn "$ROOT_DIR/node_modules/$dep" "$sandbox/node_modules/$dep"
  done
  git -C "$sandbox" init --initial-branch main >/dev/null 2>&1 || true

  # preset 声明了 model 维度 → router 必须退避
  printf '{ "pauser": { "provider": "mock-llm", "model": "mock-model-1" } }' \
    > "$sandbox/.pi/extensions-data/preset/config.json"

  ( cd "$sandbox" && HOME="$sandbox/home" PI_PRESET_CHAIN=off CI=true pi -a -p "hi" \
      --preset pauser --no-session >"$sandbox/run.log" 2>&1 ) || true

  grep -q '\[preset-probe\] state={"name":"pauser"' "$sandbox/run.log" || {
    echo "FAIL: preset 只读桥没读到激活名"; tail -30 "$sandbox/run.log"; rm -rf "$sandbox"; exit 1; }
  echo "PASS: __presetApi.getState() 暴露激活名"
  grep -q '"model":true' "$sandbox/run.log" || {
    echo "FAIL: getState 未声明 model 维度"; rm -rf "$sandbox"; exit 1; }
  echo "PASS: getState 暴露已声明维度"

  local records
  records=$(find "$sandbox/home/.pi/agent/extensions-data/pi-model-router/runtime/decisions" -name '*.jsonl' 2>/dev/null | head -1)
  if [[ -z "$records" ]]; then
    echo "FAIL: 没有决策记录（preset 退避应留痕）"; rm -rf "$sandbox"; exit 1
  fi
  grep -q '"kind":"paused-by-preset"' "$records" || {
    echo "FAIL: 记录里没有 paused-by-preset"; cat "$records"; rm -rf "$sandbox"; exit 1; }
  echo "PASS: 退避期间写出 paused-by-preset 记录"
  grep -q '"kind":"dispatch"' "$records" && {
    echo "FAIL: preset 接管期间仍然派发了"; rm -rf "$sandbox"; exit 1; }
  echo "PASS: preset 接管期间没有派发记录"

  # `/model-router pin` 的拒绝面在 print 模式下不可达（pi -p 不执行 slash command），由 vitest 的 handleModePin 用例覆盖。

  rm -rf "$sandbox"
TEST

test_it "turning routing on from a disabled config persists the opt-in" <<'TEST'
  # 票 20：配置 `enabled: false` 时 `/model-router on` 必须把开关写进运行态，
  # 否则「开了又没开」——重启即丢。配置在启动前就位（用 cwd 参数，不靠运行期敲命令）。
  local work="$PWD/.pi/tmp/router-optin-$$"
  rm -rf "$work"
  mkdir -p "$work/.pi/extensions-data/pi-model-router"
  printf '%s' '{"enabled":false,"classifier":{"enabled":false},"cache":{"enabled":false},"models":{"general":["mock-llm/*"]}}' \
    > "$work/.pi/extensions-data/pi-model-router/config.json"

  tui_expect_test "pi-model-router" '
    sleep 2
    send "/model-router on\r"
    sleep 3
    drain_pty 20
  ' 45 80 "$work"

  local state_file
  state_file=$(find "$HOME/.pi/agent/extensions-data/pi-model-router/runtime" -name '*state*.json' 2>/dev/null | head -1)
  if [[ -z "$state_file" ]]; then
    echo "FAIL: /model-router on 没有写运行态文件（重启就会丢）"
    rm -rf "$work"
    tui_cleanup
    exit 1
  fi
  grep -q '"enabled": *true' "$state_file" || {
    echo "FAIL: 运行态文件里 enabled 不是 true: $(cat "$state_file")"
    rm -rf "$work"
    tui_cleanup
    exit 1
  }
  echo "PASS: /model-router on 的 opt-in 已落盘"

  local marker
  marker=$(find "$HOME/.pi/agent/extensions-data/pi-model-router/runtime" -name 'router-opted-in.json' 2>/dev/null | head -1)
  if [[ -z "$marker" ]] || ! grep -q '"enabled": *true' "$marker"; then
    echo "FAIL: /model-router on 没有写 opt-in 标记（ADR-0166 D4）"
    rm -rf "$work"; tui_cleanup
    exit 1
  fi
  echo "PASS: opt-in 标记已写入（enabled=true）"

  local stripped_optin="$TUI_TEST_HOME/stripped-optin.txt"
  strip_ansi < "$TUI_OUTPUT_FILE" > "$stripped_optin"
  if grep -q "首次运行未启用" "$stripped_optin"; then
    echo "FAIL: 默认开启后不应再出现「首次运行未启用」文案（ADR-0166 D5）"
    rm -rf "$work"; tui_cleanup
    exit 1
  fi
  echo "PASS: 默认开启语义（不再出现「首次运行未启用」）"
  rm -rf "$work"
  tui_cleanup
TEST

test_it "routes by default with no opt-in marker (ADR-0166 D5: default on)" <<'TEST'
  # 证据通过后默认开启：全新安装（无 router-opted-in.json）状态行应是 on，且无「未启用」文案。
  local work="$PWD/.pi/tmp/router-default-on-$$"
  rm -rf "$work"
  mkdir -p "$work/.pi/extensions-data/pi-model-router"
  printf '%s' '{"enabled":true,"classifier":{"enabled":false},"cache":{"enabled":false},"models":{"general":["mock-llm/*"]}}' \
    > "$work/.pi/extensions-data/pi-model-router/config.json"

  tui_expect_test "pi-model-router" '
    sleep 2
    drain_pty 20
  ' 40 80 "$work"

  local stripped_default="$TUI_TEST_HOME/stripped-default.txt"
  strip_ansi < "$TUI_OUTPUT_FILE" > "$stripped_default"
  grep -q "| router:" "$stripped_default" || {
    echo "FAIL: 状态行缺少 | router: 前缀"; rm -rf "$work"; tui_cleanup; exit 1; }
  grep -q "router:.*on" "$stripped_default" || {
    echo "FAIL: 默认开启下状态行不是 on"; tail -5 "$stripped_default"; rm -rf "$work"; tui_cleanup; exit 1; }
  echo "PASS: 无 opt-in 标记时默认 on"

  if [[ -f "$HOME/.pi/agent/extensions-data/pi-model-router/runtime/router-opted-in.json" ]]; then
    echo "FAIL: 默认开启不应写 opt-in 标记文件"; rm -rf "$work"; tui_cleanup; exit 1
  fi
  echo "PASS: 默认开启不写标记文件"
  rm -rf "$work"
  tui_cleanup
TEST


test_it "migrates a legacy cwd v1 reliability file exactly once" <<'TEST'
  # 票 09：旧 `.pi/bifrost-reliability.json` 只读一次、留迁移标记；二次执行不再读。
  local work="$PWD/.pi/tmp/router-v1-migrate-$$"
  rm -rf "$work"
  mkdir -p "$work/.pi/extensions-data/pi-model-router" "$work/.pi"
  printf '%s' '{"version":1,"models":{"mock-llm/mock-model-1":{"failures":[1700000000000]}}}' \
    > "$work/.pi/bifrost-reliability.json"
  printf '%s' '{"schemaVersion":2,"enabled":true,"classifier":{"enabled":false},"cache":{"enabled":false},"reliability":{"enabled":true,"stateVersion":2},"models":{"general":["mock-llm/*"]}}' \
    > "$work/.pi/extensions-data/pi-model-router/config.json"

  tui_expect_test "pi-model-router" '
    sleep 2
    send "/model-router reliability migrate\r"
    sleep 4
    send "/model-router reliability migrate\r"
    sleep 3
    drain_pty 20
  ' 60 80 "$work"

  local marker
  marker=$(find "$HOME/.pi/agent/extensions-data/pi-model-router/runtime" -name 'reliability-v1-migrated.json' 2>/dev/null | head -1)
  if [[ -z "$marker" ]]; then
    echo "FAIL: 迁移没有留下标记文件"
    rm -rf "$work"
    tui_cleanup
    exit 1
  fi
  grep -q '"source": *"[^"]*bifrost-reliability.json"' "$marker" || {
    echo "FAIL: 标记里没有记录来源文件: $(cat "$marker")"
    rm -rf "$work"
    tui_cleanup
    exit 1
  }
  echo "PASS: 迁移留下标记（含来源路径）"

  local stripped="$TUI_TEST_HOME/stripped-v1.txt"
  strip_ansi < "$TUI_OUTPUT_FILE" > "$stripped"
  # 第二次执行必须显示「已存在，不再读」——这是「只读一次」的可证信号。
  # 首次迁移的用户可见提示由上游给出（sidecar initialized）；标记文件本身是第一条断言。
  # [ADR-0167] 只剩 v2 后 migrate 直接走标记短路（"already migrated; not read again"）；两种文案都接受。
  if ! grep -qE "already migrated; not read again|already exists and was left unchanged" "$stripped"; then
    echo "FAIL: 第二次执行没有显示「已存在、不再读」"
    tail -20 "$stripped"
    rm -rf "$work"
    tui_cleanup
    exit 1
  fi
  echo "PASS: 第二次执行不再读旧文件"

  rm -rf "$work"
  tui_cleanup
TEST

test_it "downgrades frontier dispatch to general when the daily budget is exhausted" <<'TEST'
  # 票 06 的真实 Pi e2e：预置当日账本超限 → router 自动把默认 frontier 降档到 general 最便宜可用模型，
  # 决策记录留下 budget 降档归因。账本路径为用户级 runtime（按 HOME 隔离）。
  local sandbox="${TMPDIR:-/tmp}/mitsupi-e2e-router-budget-$$"
  rm -rf "$sandbox"
  mkdir -p "$sandbox/home/.pi/agent/extensions" "$sandbox/.pi/extensions" \
    "$sandbox/home/.pi/agent/extensions-data/pi-model-router/runtime"

  for unit in pi-logger pi-config pi-state; do
    cp -r "$ROOT_DIR/extensions/meta/$unit" "$sandbox/.pi/extensions/$unit"
  done
  cp -r "$ROOT_DIR/extensions/auto/pi-model-router" "$sandbox/.pi/extensions/pi-model-router"
  mkdir -p "$sandbox/.pi/extensions/mock-llm"
  cp "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" "$sandbox/.pi/extensions/mock-llm/index.ts"
  cp "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" "$sandbox/.pi/pi-logger.json"
  zenone_link_packages "$sandbox"
  mkdir -p "$sandbox/node_modules"
  for dep in ajv fast-deep-equal fast-uri json-schema-traverse require-from-string; do
    [[ -d "$ROOT_DIR/node_modules/$dep" ]] && ln -sfn "$ROOT_DIR/node_modules/$dep" "$sandbox/node_modules/$dep"
  done
  git -C "$sandbox" init --initial-branch main >/dev/null 2>&1 || true

  cat > "$sandbox/home/.pi/agent/extensions-data/pi-model-router/config.json" <<'JSON'
{
  "enabled": true,
  "cache": { "enabled": false },
  "classifier": { "enabled": false },
  "models": { "frontier": ["mock-llm/mock-model-1"], "general": ["mock-llm/mock-model-1"] },
  "default": "frontier",
  "strategy": "weighted",
  "budget": { "enabled": true, "dailyUsdLimit": 1, "sessionUsdLimit": 100, "warnRatio": 0.8 }
}
JSON
  local today
  today=$(date +%Y-%m-%d)
  printf '{"version":1,"days":{"%s":{"spentUsd":2,"unknownCount":0,"turns":1}},"sessions":{}}\n' "$today" \
    > "$sandbox/home/.pi/agent/extensions-data/pi-model-router/runtime/budget-ledger.json"

  ( cd "$sandbox" && HOME="$sandbox/home" PI_PRESET_CHAIN=off CI=true pi -a -p "hi" --no-session \
      >"$sandbox/run.log" 2>&1 ) || true

  local records
  records=$(find "$sandbox/home/.pi/agent/extensions-data/pi-model-router/runtime/decisions" -name '*.jsonl' 2>/dev/null | head -1)
  if [[ -z "$records" ]]; then
    echo "FAIL: 没有决策记录（预算降档应产生 dispatch 记录）"; tail -30 "$sandbox/run.log"; rm -rf "$sandbox"; exit 1
  fi
  grep -q '"kind":"dispatch"' "$records" || {
    echo "FAIL: 没有 dispatch 记录"; cat "$records"; rm -rf "$sandbox"; exit 1; }
  grep -q '"budget":{[^}]*"status":"degraded"' "$records" || {
    echo "FAIL: 决策记录缺少预算降档归因"; cat "$records"; rm -rf "$sandbox"; exit 1; }
  grep -q '"downgradedTo":"general"' "$records" || {
    echo "FAIL: 未标记降档到 general"; cat "$records"; rm -rf "$sandbox"; exit 1; }
  grep -q '"tier":"general"' "$records" || {
    echo "FAIL: 实际派发档位不是 general"; cat "$records"; rm -rf "$sandbox"; exit 1; }
  echo "PASS: 预算超限后自动降档到 general 并留下决策归因"

  rm -rf "$sandbox"
TEST
