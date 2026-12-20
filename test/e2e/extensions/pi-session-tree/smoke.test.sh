#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# pi-session-tree smoke test
# 验证：
# 1. 扩展在 print 模式下正确加载（无报错）
# 2. 库函数 createSessionTree 可用（通过单元测试覆盖 — 32 cases）
# ──────────────────────────────────────────────────────────────────────────────

test_describe "pi-session-tree extension"

test_it "loads extension without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-session-tree" \
    --prompt "hi" \
    --expect-no-error

  echo "Extension loaded successfully"
TEST

# ══════════════════════════════════════════════════════════════════════════════
# 标签状态行与快速打标（ADR-0178 D2 / D3 / D4 / D5 / D6）
#
# 断言全部落在 pi-logger 的结构化日志：状态栏本身在 `-p` 下没有展示位
# （hasUI 为假），拿屏幕文本断言必然 flaky。
# ══════════════════════════════════════════════════════════════════════════════

# 搭隔离沙箱：pi-session-tree + pi-logger + mock-llm + 可选 helper 扩展
setup_pst_sandbox() {
  local test_home="$1"
  shift
  local home_dir="$test_home/home"
  mkdir -p "$home_dir/.pi/agent" "$test_home/.pi/extensions" "$test_home/.pi/logs"
  cp -r "$ROOT_DIR/extensions/meta/pi-session-tree" "$test_home/.pi/extensions/pi-session-tree"
  cp -r "$ROOT_DIR/extensions/meta/pi-logger" "$test_home/.pi/extensions/pi-logger"
  mkdir -p "$test_home/.pi/extensions/mock-llm"
  cp "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" "$test_home/.pi/extensions/mock-llm/index.ts"
  local h
  for h in "$@"; do
    mkdir -p "$test_home/.pi/extensions/$h"
    cp "$ROOT_DIR/test/e2e/helpers/$h.ts" "$test_home/.pi/extensions/$h/index.ts"
  done
  [[ -f "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" ]] &&
    cp "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" "$test_home/.pi/pi-logger.json"
  cat >"$home_dir/.pi/agent/models-store.json" <<'CIEOF'
{
  "mock-llm": {
    "models": [
      {
        "id": "mock-model-1",
        "name": "Mock Model (CI)",
        "api": "openai-completions",
        "provider": "mock-llm",
        "apiKey": "ci-noop-key",
        "baseUrl": "http://localhost:0"
      }
    ],
    "default": "mock-model-1"
  }
}
CIEOF
  zenone_link_packages "$test_home"
  git -C "$test_home" init --initial-branch main &>/dev/null || true
}

# 在沙箱里跑一次 pi（HOME 隔离；cwd = test_home）
run_pst_pi() {
  local test_home="$1"
  local prompt="$2"
  shift 2
  cd "$test_home"
  set +e
  HOME="$test_home/home" pi -a "$@" -p "$prompt" >"$test_home/pi-stdout.log" 2>&1
  local ec=$?
  set -e
  cd "$ROOT_DIR"
  return $ec
}

# 聚合两处日志落点（pi-logger 在 HOME 与 cwd 各写一份：工厂期与 session_start 之后的
# 行可能分处两个文件，只查单一文件会漏）
pst_all_logs() {
  local test_home="$1"
  cat "$test_home/home/.pi/logs"/*.log "$test_home/.pi/logs"/*.log 2>/dev/null
}

test_it "标签状态行：五个触发点重算并读到会话标签（ADR-0178 D2/D4）" <<'TEST'
  TEST_HOME=$(mktemp -d "$ROOT_DIR/.pi/tmp/pst-label-XXXXXX")
  setup_pst_sandbox "$TEST_HOME" label-marker
  E2E_SESSION_LABEL='阶段一' MOCK_LLM_TOOL_SCRIPT='[{"text":"done"}]' \
    run_pst_pi "$TEST_HOME" "hi" --no-session || { echo "FAIL: pi 退出非零"; cat "$TEST_HOME/pi-stdout.log"; exit 1; }

  logs=$(pst_all_logs "$TEST_HOME")
  if [[ "$logs" != *"pi-session-tree:label-refresh"* ]]; then
    echo "FAIL: 日志里没有任何 pi-session-tree:label-refresh（状态行没重算，或 helper 没打上标）"
    find "$TEST_HOME" -name '*.log' | head -10
    exit 1
  fi

  # 标签链路打通：agent_end 读到 1 个标签、1 段、显示 1 个
  # （用 agent_end 而不是 turn_start 断言：handler 顺序由扩展加载顺序决定，agent_end 必在打标之后）
  if [[ "$logs" != *"pi-session-tree:label-refresh trigger=agent_end nodes=1 items=1 shown=1"* ]]; then
    echo "FAIL: agent_end 的重算没读到 1 个会话标签（nodes/items/shown 口径见 ADR-0178 D2/D4）"
    printf '%s\n' "$logs" | grep "label-refresh" | head -5 || true
    exit 1
  fi
  if [[ "$logs" != *"pi-session-tree:label-refresh trigger=turn_start"* ]]; then
    echo "FAIL: turn_start 没有触发重算（五触发点之一）"
    printf '%s\n' "$logs" | grep "label-refresh" | head -5 || true
    exit 1
  fi
  if [[ "$logs" != *"pi-session-tree:label-refresh trigger=turn_end"* ]]; then
    echo "FAIL: turn_end 没有触发重算（ADR-0178 D4 新增的触发点）"
    printf '%s\n' "$logs" | grep "label-refresh" | head -5 || true
    exit 1
  fi

  # 五个事件之外不得出现该日志行
  bad_trigger=$(printf '%s\n' "$logs" | grep -o "label-refresh trigger=[a-z_]*" |
    sed 's/.*trigger=//' |
    grep -vE '^(session_start|turn_start|turn_end|session_tree|agent_end)$' | head -3)
  if [[ -n "$bad_trigger" ]]; then
    echo "FAIL: 出现了五个触发点之外的重算：$bad_trigger"
    exit 1
  fi

  # D6：不再写瞬时 key `pi-session-tree-tag`
  if [[ "$logs" == *"pi-session-tree-tag"* ]]; then
    echo "FAIL: 日志里仍有 pi-session-tree-tag（D6 要求删除该瞬时提醒）"
    printf '%s\n' "$logs" | grep "pi-session-tree-tag" | head -3 || true
    exit 1
  fi

  echo "PASS: 五触发点重算 + 标签链路 + 无瞬时 key"
TEST

test_it "/label 命令仍可用，且第三条自定义标签（新配置）可打出（ADR-0178 D5）" <<'TEST'
  TEST_HOME=$(mktemp -d "$ROOT_DIR/.pi/tmp/pst-label-XXXXXX")
  setup_pst_sandbox "$TEST_HOME"
  mkdir -p "$TEST_HOME/home/.pi/agent/extensions-data/pi-session-tree"
  cat >"$TEST_HOME/home/.pi/agent/extensions-data/pi-session-tree/config.json" <<'CFG'
{
  "leaderKey": "alt+.",
  "timeout": 2000,
  "labels": [
    { "key": "g", "label": "好", "aliases": ["good", "g"] },
    { "key": "b", "label": "差", "aliases": ["bad", "b"] },
    { "key": "x", "label": "第三方", "aliases": ["x"] }
  ]
}
CFG
  # 本用例要验证「/label 打到已有会话的节点」，必须保留会话（不能用 --no-session）
  MOCK_LLM_TOOL_SCRIPT='[{"text":"done"}]' run_pst_pi "$TEST_HOME" "hi" --session-id pst-label-e2e ||
    { echo "FAIL: 首轮 pi 退出非零"; cat "$TEST_HOME/pi-stdout.log"; exit 1; }

  run_pst_pi "$TEST_HOME" "/label g" -c || { echo "FAIL: /label g 退出非零"; cat "$TEST_HOME/pi-stdout.log"; exit 1; }
  run_pst_pi "$TEST_HOME" "/label status" -c || { echo "FAIL: /label status 退出非零"; exit 1; }
  run_pst_pi "$TEST_HOME" "/label x" -c || { echo "FAIL: /label x 退出非零"; cat "$TEST_HOME/pi-stdout.log"; exit 1; }

  logs=$(pst_all_logs "$TEST_HOME")
  if [[ "$logs" != *"Label applied"* ]]; then
    echo "FAIL: 日志里没有 Label applied"
    find "$TEST_HOME" -name '*.log' | head -10
    exit 1
  fi
  # /label status 查的是**当前 leaf**：resume 后 leaf 已不是上一次的打标目标，
  # 所以两种回显都合法，只要命令跑通并给出结论
  if [[ "$logs" != *"当前标签: 好"* && "$logs" != *"当前节点无标签"* ]]; then
    echo "FAIL: /label status 没有给出结论（既无「当前标签: 好」也无「当前节点无标签」）"
    printf '%s\n' "$logs" | grep "notify" | head -5 || true
    exit 1
  fi
  if [[ "$logs" != *"第三方"* ]]; then
    echo "FAIL: 第三条自定义标签没有被应用到（期望日志含「第三方」）"
    printf '%s\n' "$logs" | grep "Label applied\|notify" | head -5 || true
    exit 1
  fi
  echo "PASS: /label g / status / 自定义第三条标签"
TEST

test_it "旧配置兜底：extensions-data/session-tree-label/config.json 首启 warn 提示迁移（ADR-0178 D5）" <<'TEST'
  TEST_HOME=$(mktemp -d "$ROOT_DIR/.pi/tmp/pst-label-XXXXXX")
  setup_pst_sandbox "$TEST_HOME"
  mkdir -p "$TEST_HOME/home/.pi/agent/extensions-data/session-tree-label"
  cat >"$TEST_HOME/home/.pi/agent/extensions-data/session-tree-label/config.json" <<'CFG'
{
  "leaderKey": "alt+.",
  "timeout": 2000,
  "labels": [{ "key": "x", "label": "旧路径标签", "aliases": ["x"] }]
}
CFG
  run_pst_pi "$TEST_HOME" "/label reload" --no-session ||
    { echo "FAIL: /label reload 退出非零"; cat "$TEST_HOME/pi-stdout.log"; exit 1; }

  logs=$(pst_all_logs "$TEST_HOME")
  if [[ "$logs" != *"session-tree-label/config.json"* ]]; then
    echo "FAIL: 没有出现旧配置迁移提示（log.warn）"
    find "$TEST_HOME" -name '*.log' | head -10
    exit 1
  fi
  if [[ "$logs" != *"x=旧路径标签"* ]]; then
    echo "FAIL: 旧配置里的自定义标签没有被读到（期望日志含 x=旧路径标签）"
    printf '%s\n' "$logs" | grep "notify\|迁移" | head -5 || true
    exit 1
  fi
  echo "PASS: 旧配置兜底读 + warn 提示"
TEST
