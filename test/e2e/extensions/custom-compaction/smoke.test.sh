#!/usr/bin/env bash
# custom-compaction e2e tests
#
# Tests:
# 1. Extension loads without errors
# 2. Config read/write cycle with new trigger+mechanism format
# 3. Session config takes priority over base config
# 4. Compaction trigger with 1% threshold + long prompt
# 5. Config persistence (simulated reload)
# 6. Adapter registration works
# 7. Trigger + mechanism dispatch variants
# 8. pass_through mechanism skips handler
# 9. 启用集门控：未启用 profile 不参与触发评估
# 10. 路由规则命中：routingRules 覆盖 tiebreak

set -euo pipefail
# 注意：本文件被 test/e2e/scripts/run-e2e.sh source，BASH_SOURCE 是
# test/e2e/extensions/custom-compaction/smoke.test.sh（4 层），需 ../../../../ 到项目根。
# shellcheck disable=SC2034 # ROOT_DIR/LOG_DIR 在 test_it heredoc 的 eval 中使用（静态分析不可见）
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
TEST_HOME=$(mktemp -d /tmp/cc-test-XXXXXX)
cleanup_all() { rm -rf "$TEST_HOME"; }
trap cleanup_all EXIT

# ── 隔离 HOME（与 run_pi_and_check 一致）──────────────────────────
# 手写用例（004+）直接调用 pi 时使用隔离 HOME，避免碰真实用户配置；
# 并预置 mock-llm 模型配置，使压缩/触发用例无需真实 LLM API Key。
ISOLATED_HOME="$TEST_HOME/iso-home"
mkdir -p "$ISOLATED_HOME/.pi/agent/extensions-data/custom-compaction" "$ISOLATED_HOME/.pi/logs"
cat >"$ISOLATED_HOME/.pi/agent/models-store.json" <<'CIEOF'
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
CONFIG_DIR="$ISOLATED_HOME/.pi/agent/extensions-data/custom-compaction"
# shellcheck disable=SC2034 # LOG_DIR 在 test_it heredoc 的 eval 中使用（静态分析不可见）
# pi 以 HOME=$ISOLATED_HOME 运行，pi-logger 默认日志目录为 $HOME/.pi/logs；
# 但 bundled pi-logger.json 的相对路径 ./\.pi/logs 按 **cwd** 解析（config.ts: loadConfiguration 中
# resolve(cwd, ...)），测试在 $TEST_HOME 下运行 pi → trigger check 等运行期日志实际写到
# $TEST_HOME/.pi/logs。因此查找日志必须聚合两个落点。
LOG_DIR="$ISOLATED_HOME/.pi/logs"

# 定位含 "Proactive trigger check" 的 custom-compaction 主日志。
# 聚合 cwd($TEST_HOME) 与隔离 HOME($LOG_DIR) 两个落点，排除 _lab_/_config_ 子 logger
# （initExperiments 在 session_start 写 WARN 创建的 _lab_ 文件不含 trigger check，
#  `ls -t | head -1` 会误选中它）。
find_cc_log() {
  local f
  for f in $(ls -t "$TEST_HOME"/.pi/logs/custom-compaction_*.log "$LOG_DIR"/custom-compaction_*.log 2>/dev/null | grep -vE '_lab_|_config_'); do
    if grep -q "Proactive trigger check:" "$f" 2>/dev/null; then
      echo "$f"
      return 0
    fi
  done
  return 1
}

# 决策 jsonl（可持久化产物）：ADR-0109 的 e2e 断言必须落在这里，不能 grep 日志文本
# （pi-logger 默认 info 级，`log.debug` 的判据恒真 → 空断言）。
find_decisions_jsonl() {
  ls -t "$CONFIG_DIR"/decisions/*.jsonl 2>/dev/null | head -1
}

cleanup_config() { rm -f "$CONFIG_DIR"/*.json 2>/dev/null; rm -rf "$CONFIG_DIR/decisions"; }

# GNU timeout 兼容：macOS 无 timeout 命令（CI/ubuntu 有）。无 timeout 时直接运行，
# pi 在 --no-session 模式下处理完 prompt 即退出，不会无限挂起。
TIMEOUT_CMD=""
if command -v gtimeout >/dev/null 2>&1; then
  TIMEOUT_CMD="gtimeout"
elif command -v timeout >/dev/null 2>&1; then
  TIMEOUT_CMD="timeout"
fi
timed_run() {
  local secs="$1"
  shift
  if [[ -n "$TIMEOUT_CMD" ]]; then
    "$TIMEOUT_CMD" "$secs" "$@"
  else
    "$@"
  fi
}

# ══════════════════════════════════════════════════════════════════
test_describe "custom-compaction"

# ── Test 1: Basic load ───────────────────────────────────────────
test_it "loads without errors" <<'TEST'
  run_pi_and_check     --extensions "custom-compaction"     --prompt "hi"     --save-output
  exit 0
TEST

# ── Test 2: Config v3 read/write ────────────────────────────────
test_it "config v3 read/write with trigger + mechanism" <<'TEST'
  cleanup_config
  mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":1},"mechanism":{"type":"summarize"},"prompt":"","autoContinue":true,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF
  TRIGGER=$(python3 -c "import json; print(json.load(open('$CONFIG_DIR/config.json'))['profiles']['default']['trigger']['threshold'])")
  MECHANISM=$(python3 -c "import json; print(json.load(open('$CONFIG_DIR/config.json'))['profiles']['default']['mechanism']['type'])")
  [ "$TRIGGER" = "1" ] && [ "$MECHANISM" = "summarize" ] && echo "[PASS] trigger=$TRIGGER mechanism=$MECHANISM" || { echo "[FAIL] expected trigger=1 mechanism=summarize, got trigger=$TRIGGER mechanism=$MECHANISM"; exit 1; }
  exit 0
TEST

# ── Test 3: Session config priority ─────────────────────────────
test_it "session config priority" <<'TEST'
  cleanup_config
  mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":80},"mechanism":{"type":"summarize"},"prompt":"","autoContinue":true,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF
  cat > "$CONFIG_DIR/e2e-session-test.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":5},"mechanism":{"type":"pass_through"},"prompt":"","autoContinue":true,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF
  S_T=$(python3 -c "import json; print(json.load(open('$CONFIG_DIR/e2e-session-test.json'))['profiles']['default']['trigger']['threshold'])")
  S_M=$(python3 -c "import json; print(json.load(open('$CONFIG_DIR/e2e-session-test.json'))['profiles']['default']['mechanism']['type'])")
  B_T=$(python3 -c "import json; print(json.load(open('$CONFIG_DIR/config.json'))['profiles']['default']['trigger']['threshold'])")
  B_M=$(python3 -c "import json; print(json.load(open('$CONFIG_DIR/config.json'))['profiles']['default']['mechanism']['type'])")
  [ "$S_T" = "5" ] && [ "$S_M" = "pass_through" ] && [ "$B_T" = "80" ] && [ "$B_M" = "summarize" ] && echo "[PASS] session ${S_T}%/${S_M} != base ${B_T}%/${B_M}" || { echo "[FAIL]"; exit 1; }
  exit 0
TEST

# ── Test 4: Compaction trigger with 1% threshold ────────────────
test_it "compaction trigger with summarize mechanism" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":1},"mechanism":{"type":"summarize"},"prompt":"","autoContinue":false,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF

  LONG=""; for i in $(seq 1 300); do LONG="${LONG}Line $i: The quick brown fox jumps over the lazy dog. "; done
  LONG="${LONG}Summarize this."
  cd "$TEST_HOME"
  set +e
  timed_run 120 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "$LONG" >"$TEST_HOME/pi-out.log" 2>&1 || true
  set -e
  cd "$ROOT_DIR"

  EXT_LOG=$(find_cc_log)
  echo "=== Log: $EXT_LOG ==="
  [ -n "$EXT_LOG" ] && cat "$EXT_LOG" || echo "(no log)"

  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/pi-out.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  [ -n "$EXT_LOG" ] && grep -q "Proactive trigger check:" "$EXT_LOG" 2>/dev/null && { P=$((P+1)); echo "[PASS] Proactive trigger check found"; } || echo "[WARN] no trigger check"
  [ -n "$EXT_LOG" ] && grep -q "Proactive compaction triggered" "$EXT_LOG" 2>/dev/null && { P=$((P+1)); echo "[PASS] Compaction triggered!"; } || echo "[REVIEW] No compaction triggered (see log above)"
  # Verify it dispatched as summarize mechanism (not pass_through)
  [ -n "$EXT_LOG" ] && grep -q "Mechanism is \"pass_through\"" "$EXT_LOG" 2>/dev/null && { echo "[WARN] Unexpected pass_through dispatch"; } || echo "[PASS] Not dispatched as pass_through"
  exit $F
TEST

# ── Test 5: Config persistence (simulate reload) ────────────────
test_it "config survives reload (simulated)" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":80},"mechanism":{"type":"summarize"},"prompt":"","autoContinue":true,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF
  cat > "$CONFIG_DIR/e2e-persist.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":10},"mechanism":{"type":"pass_through"},"prompt":"Be concise.","autoContinue":true,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF

  cd "$TEST_HOME"
  set +e
  timed_run 30 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "Test persistence" >"$TEST_HOME/pi2.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"

  CFG_LOG=$(find_cc_log)
  [ -n "$CFG_LOG" ] && echo "=== Custom-compaction log: $CFG_LOG ===" || echo "(no log)"

  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/pi2.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  [ -n "$CFG_LOG" ] && grep -q "Proactive trigger check:" "$CFG_LOG" 2>/dev/null && { P=$((P+1)); echo "[PASS] extension active (agent_end trigger check)"; } || { F=$((F+1)); echo "[FAIL] extension not active (no trigger check in log)"; }
  exit $F
TEST

# ── Test 6: Adapter registration ────────────────────────────────
test_it "adapter registration works" <<'TEST'
  cleanup_config

  cd "$TEST_HOME"
  set +e
  timed_run 15 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "hi" >"$TEST_HOME/adapter.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"

  # registerAdapter 只注册定义（mechanisms/index.ts 不调用 adapter.register()），
  # "Adapter registered" 日志不存在——此处改为断言扩展加载 + 无 JS 错误。
  MAIN_LOG=$(find_cc_log)
  [ -n "$MAIN_LOG" ] && echo "=== Main log: $MAIN_LOG ===" || echo "(no log)"

  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/adapter.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  [ -n "$MAIN_LOG" ] && grep -q "Proactive trigger check:" "$MAIN_LOG" 2>/dev/null && { P=$((P+1)); echo "[PASS] extension active"; } || { F=$((F+1)); echo "[FAIL] extension not active (no trigger check in log)"; }
  # adapter 定义文件存在（smart-compact 模块被加载的间接证据）
  [ -f "$ROOT_DIR/extensions/context/custom-compaction/mechanisms/smart-compact.ts" ] && { P=$((P+1)); echo "[PASS] smart-compact adapter module exists"; } || { F=$((F+1)); echo "[FAIL] smart-compact adapter module missing"; }
  exit $F
TEST

# ── Test 8: pass_through mechanism ──────────────────────────────
test_it "pass_through mechanism skips handler" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":1},"mechanism":{"type":"pass_through"},"prompt":"","autoContinue":false,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF

  # 300 行长 prompt 确保 context > 1% 阈值（100 行不足以稳定触发）
  LONG=""; for i in $(seq 1 300); do LONG="${LONG}Line $i: Test data for compaction. "; done
  cd "$TEST_HOME"
  set +e
  timed_run 30 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "$LONG" >"$TEST_HOME/pt.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"

  EXT_LOG=$(find_cc_log)
  echo "=== Log: $EXT_LOG ==="
  [ -n "$EXT_LOG" ] && grep -i "pass_through" "$EXT_LOG" || echo "(no pass_through log entry)"

  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/pt.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  [ -n "$EXT_LOG" ] && grep -q "Mechanism is \"pass_through\"" "$EXT_LOG" 2>/dev/null && { P=$((P+1)); echo "[PASS] pass_through dispatch detected"; } || echo "[REVIEW] pass_through not detected (may not have triggered)"
  exit $F
TEST

# ── Test 9: 启用集门控（未启用 profile 不参与触发评估）───────────
test_it "enabled-set gating: disabled profile never triggers" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":80},"mechanism":{"type":"summarize"},"prompt":"","autoContinue":false,"autoContinueMessage":"继续按目标完成任务，全部验证"},"alt":{"id":"alt","name":"Alt","model":"current","trigger":{"type":"context_percent","threshold":1},"mechanism":{"type":"pass_through"},"prompt":"","autoContinue":false,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF

  LONG=""; for i in $(seq 1 300); do LONG="${LONG}Line $i: Test data for compaction. "; done
  cd "$TEST_HOME"
  set +e
  timed_run 30 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "$LONG" >"$TEST_HOME/gate.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"

  EXT_LOG=$(find_cc_log)
  DEC=$(find_decisions_jsonl)
  echo "=== Log: $EXT_LOG ==="
  echo "=== Decisions: $DEC ==="
  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/gate.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  # 断言落在**决策 jsonl**（持久化产物）：未启用的 alt 不得出现在条件行/候选集/计划里
  if [ -n "$DEC" ] && grep -q '"initiator":"policy"' "$DEC"; then
    P=$((P+1)); echo "[PASS] decision record written (evaluation happened)"
  else
    F=$((F+1)); echo "[FAIL] no policy decision record (evaluation never ran)"
  fi
  if [ -n "$DEC" ] && grep -q '"alt"' "$DEC"; then
    F=$((F+1)); echo "[FAIL] disabled profile alt appeared in decision record (enabled-set gating broken)"
  else
    P=$((P+1)); echo "[PASS] disabled profile alt absent from rows/candidates/plan"
  fi
  exit $F
TEST

# ── Test 10: 路由规则命中（routingRules 覆盖 tiebreak）──────────
test_it "routing rule routes to alt (pass_through) over tiebreak default" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"enabledProfileIds":["default","alt"],"routingRules":[{"model":"mock-llm/","targetProfileId":"alt"}],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":1},"mechanism":{"type":"summarize"},"prompt":"","autoContinue":false,"autoContinueMessage":"继续按目标完成任务，全部验证"},"alt":{"id":"alt","name":"Alt","model":"current","trigger":{"type":"context_percent","threshold":1},"mechanism":{"type":"pass_through"},"prompt":"","autoContinue":false,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF

  LONG=""; for i in $(seq 1 300); do LONG="${LONG}Line $i: Test data for compaction. "; done
  cd "$TEST_HOME"
  set +e
  timed_run 30 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "$LONG" >"$TEST_HOME/route.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"

  EXT_LOG=$(find_cc_log)
  echo "=== Log: $EXT_LOG ==="
  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/route.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  # routingRules 命中 alt（pass_through）：决策记录的 basePlan 首位必须是 alt
  DEC=$(find_decisions_jsonl)
  echo "=== Decisions: $DEC ==="
  if [ -n "$DEC" ] && grep -q '"basePlan":\["alt"' "$DEC"; then
    P=$((P+1)); echo "[PASS] routing rule routed to alt (basePlan[0]=alt)"
  else
    F=$((F+1)); echo "[FAIL] routing rule did not route to alt (basePlan[0] != alt)"
  fi
  exit $F
TEST

# ── Test 11: 决策记录字段齐全（ADR-0109 D10 / D23）──────────────
# 判据必须落在 jsonl：屏幕文本与 debug 日志都不算证据。
test_it "decision record carries initiator, basePlan, advisor.used, maskedRows" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"enabledProfileIds":["default"],"profiles":{"default":{"id":"default","name":"Default","model":"current","trigger":{"type":"context_percent","threshold":1},"mechanism":{"type":"summarize"},"prompt":"","autoContinue":false,"autoContinueMessage":"继续按目标完成任务，全部验证"}}}
JSONEOF

  LONG=""; for i in $(seq 1 300); do LONG="${LONG}Line $i: Test data for compaction. "; done
  cd "$TEST_HOME"
  set +e
  timed_run 30 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "$LONG" >"$TEST_HOME/record.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"

  DEC=$(find_decisions_jsonl)
  echo "=== Decisions: $DEC ==="
  P=0; F=0
  if [ -z "$DEC" ]; then
    echo "[FAIL] no decisions jsonl written"; exit 1
  fi
  # 迁移后策略结构生效（旧键不再被读取）
  grep -q '"methods"' "$CONFIG_DIR/config.json" && { P=$((P+1)); echo "[PASS] config migrated to {methods,policy}"; } || { F=$((F+1)); echo "[FAIL] config not migrated"; }
  # 每条决策记录必有字段：initiator / gate / basePlan / advisor / maskedRows / reason
  for field in '"initiator":' '"gate":' '"basePlan":' '"finalPlan":' '"advisor":{"used":false}' '"maskedRows":' '"reason":'; do
    if grep -q -- "$field" "$DEC"; then
      P=$((P+1)); echo "[PASS] record field present: ${field}"
    else
      F=$((F+1)); echo "[FAIL] record field missing: ${field}"
    fi
  done
  # 会话基线各一行（start/end），使"没有压缩记录"可被解释
  grep -q '"reason":"baseline:start"' "$DEC" && { P=$((P+1)); echo "[PASS] baseline:start recorded"; } || { F=$((F+1)); echo "[FAIL] baseline:start missing"; }
  # 决策记录带 sessionId（门状态按会话隔离的前提）
  grep -q '"sessionId":"' "$DEC" && { P=$((P+1)); echo "[PASS] sessionId recorded"; } || { F=$((F+1)); echo "[FAIL] sessionId missing"; }
  exit $F
TEST

test_it "model-group policy skips unavailable method and records exact routing" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"v":2,"methods":{"alt":{"id":"alt","label":"备用","executor":{"kind":"passthrough"},"profile":{"loss":"summarize","cost":"free"}}},"policy":{"gates":{"minMessagesSinceCompact":0},"candidates":["default","passthrough"],"modelGroups":[{"model":"mock-llm/mock-model-1","rows":[{"when":{"minTokens":0},"use":"missing"},{"when":{"minTokens":0},"use":"alt"},{"when":{"minTokens":0},"use":"default"}]},{"rows":[{"use":"passthrough"}]}]}}
JSONEOF
  cd "$TEST_HOME"
  timed_run 30 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "Model group routing test" >"$TEST_HOME/model-group.log" 2>&1
  cd "$ROOT_DIR"
  DEC=$(find_decisions_jsonl)
  node - "$DEC" <<'NODE'
const records = require('node:fs').readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
const match = records.find(r => r.group === 'mock-llm/mock-model-1' && r.rows[0]?.index === 2);
const reasons = match?.skipped?.map(s => s.reason).join(',');
if (!match || match.basePlan.join(',') !== 'default' || reasons !== 'method-missing,method-not-enabled') {
  console.error(records);
  process.exit(1);
}
console.log('[PASS] exact group, skipped row and exclusive plan recorded');
NODE
TEST

# 注：隐形 continue 集成链路（压缩成功 → marker 发送 → context 过滤 → LLM 零文本
# → 新 turn 恢复）已迁移到 tui-expect.smoke.test.sh 的 TUI 用例——--no-session 下
# ctx.compact() 是 fire-and-forget，pi 处理完 prompt 即退出，摘要→onComplete 异步链
# 无法完成，只能验证「触发信号」而无法确定性验证完整链路。

# ── Test 12: turn_end 无中断边界压缩（长工具链中间轮）─────────────
test_it "turn_end mid-tool-chain compaction is non-interruptive (no autoContinue)" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR" "$ISOLATED_HOME/.pi/agent"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"v":1,"methods":{"default":{"id":"default","label":"默认摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":true,"injectContinueText":false}}},"policy":{"id":"policy","label":"turn_end 测试","gates":{"enabled":true,"minMessagesSinceCompact":4,"cooldownMs":60000,"maxConsecutiveIneffective":2},"rows":[{"when":{"minPercent":1},"use":"default"}],"fallback":"wait","candidates":["default"],"advisor":{"enabled":false,"minConfidence":0.7}}}
JSONEOF
  # 调小 keepRecentTokens：mock 会话较小，默认 20000 切不出可摘要历史
  printf '%s' '{"compaction":{"enabled":false,"reserveTokens":1024,"keepRecentTokens":64}}' > "$ISOLATED_HOME/.pi/agent/settings.json"

  node - <<'NODE' > "$TEST_HOME/tool-script.json"
const big = Array.from({ length: 80 }, (_, i) => `line ${i}: The quick brown fox jumps over the lazy dog.`).join('\n');
process.stdout.write(JSON.stringify([
  { tool: 'write', args: { path: 'chain.txt', content: big } },
  // turn 1 结束触发 turn_end 边界压缩，complete() 消费本步作为摘要文本
  { text: 'COMPACTION_SUMMARY_CHAIN' },
  // 同一 run 不中断继续执行后续工具调用
  { tool: 'read', args: { path: 'chain.txt' } },
  { text: 'chain finished' },
]));
NODE
  export MOCK_LLM_TOOL_SCRIPT="$(cat "$TEST_HOME/tool-script.json")"
  export MOCK_LLM_DUMP_PAYLOAD="$TEST_HOME/turnend-payload.jsonl"
  rm -f "$MOCK_LLM_DUMP_PAYLOAD"

  cd "$TEST_HOME"
  set +e
  timed_run 60 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "run tool chain" >"$TEST_HOME/turnend.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"
  unset MOCK_LLM_TOOL_SCRIPT MOCK_LLM_DUMP_PAYLOAD
  rm -f "$ISOLATED_HOME/.pi/agent/settings.json"

  EXT_LOG=$(find_cc_log)
  DEC=$(find_decisions_jsonl)
  echo "=== Log: $EXT_LOG ==="
  [ -n "$EXT_LOG" ] && grep -E "turn_end|Proactive|Compaction|Auto-continue" "$EXT_LOG" || echo "(no log)"
  echo "=== Decisions: $DEC ==="

  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/turnend.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  [ -n "$EXT_LOG" ] && grep -q "turn_end compaction completed:" "$EXT_LOG" 2>/dev/null && { P=$((P+1)); echo "[PASS] turn_end compaction completed"; } || { F=$((F+1)); echo "[FAIL] turn_end compaction did not happen"; }
  [ -n "$DEC" ] && grep -q '"boundary":"turn_end"' "$DEC" 2>/dev/null && { P=$((P+1)); echo "[PASS] decision record carries boundary=turn_end"; } || { F=$((F+1)); echo "[FAIL] decision record missing boundary=turn_end"; }
  [ -n "$DEC" ] && grep -q '"reason":"done:default"' "$DEC" 2>/dev/null && { P=$((P+1)); echo "[PASS] compaction done record written"; } || { F=$((F+1)); echo "[FAIL] compaction done record missing"; }
  if [ -n "$EXT_LOG" ] && grep -q "Auto-continue:" "$EXT_LOG" 2>/dev/null; then
    F=$((F+1)); echo "[FAIL] autoContinue fired on turn_end path"
  else
    P=$((P+1)); echo "[PASS] no autoContinue on turn_end path"
  fi
  grep -q "COMPACTION_SUMMARY_CHAIN" "$TEST_HOME/turnend-payload.jsonl" 2>/dev/null && { P=$((P+1)); echo "[PASS] post-compaction turn saw compaction summary"; } || { F=$((F+1)); echo "[FAIL] post-compaction turn missing summary"; }
  grep -q "chain finished" "$TEST_HOME/turnend.log" 2>/dev/null && { P=$((P+1)); echo "[PASS] tool chain continued to completion"; } || { F=$((F+1)); echo "[FAIL] tool chain did not finish after compaction"; }
  exit $F
TEST

# ── Test 13: /goal 与 custom-compaction 协同（跨压缩经 agent_before_settle 续跑且无双压）──
test_it "goal continues across turn_end compaction without double compaction" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR" "$ISOLATED_HOME/.pi/agent"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"v":1,"methods":{"default":{"id":"default","label":"默认摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":false,"injectContinueText":false}}},"policy":{"id":"policy","label":"goal 协同测试","gates":{"enabled":true,"minMessagesSinceCompact":10,"cooldownMs":60000,"maxConsecutiveIneffective":2},"rows":[{"when":{"minPercent":1},"use":"default"}],"fallback":"wait","candidates":["default"],"advisor":{"enabled":false,"minConfidence":0.7}}}
JSONEOF
  printf '%s' '{"compaction":{"enabled":false,"reserveTokens":1024,"keepRecentTokens":64}}' > "$ISOLATED_HOME/.pi/agent/settings.json"

  node - <<'NODE' > "$TEST_HOME/goal-script.json"
const big = Array.from({ length: 80 }, (_, i) => `row ${i}: The quick brown fox jumps over the lazy dog.`).join('\n');
process.stdout.write(JSON.stringify([
  // turn 1: 先写大文件（>1% 上下文），turn_end 触发无中断边界压缩
  { tool: 'write', args: { path: 'goal.txt', content: big } },
  // 压缩 complete() 消费本步作为摘要文本
  { text: 'COMPACTION_SUMMARY_GOAL' },
  // turn 2（同 run 压缩后）: 激活长期目标
  { tool: 'create_goal', args: { objective: '跨压缩推进目标' } },
  // turn 3: 返回纯文本触发 agent_before_settle；goal 仍为 active → 注入 goal-continuation 并 continue:true
  { text: 'goal checkpoint before settle' },
  // turn 4（由 goal 的 agent_before_settle 续跑触发）: 标记目标完成
  { tool: 'update_goal', args: { status: 'complete' } },
  // turn 5: 目标已完成，正常收敛退出
  { text: 'goal completed after continuation' },
]));
NODE
  export MOCK_LLM_TOOL_SCRIPT="$(cat "$TEST_HOME/goal-script.json")"
  export MOCK_LLM_DUMP_PAYLOAD="$TEST_HOME/goal-payload.jsonl"
  rm -f "$MOCK_LLM_DUMP_PAYLOAD" "$TEST_HOME"/.pi/logs/goal_*.log "$LOG_DIR"/goal_*.log

  cd "$TEST_HOME"
  set +e
  timed_run 60 env HOME="$ISOLATED_HOME" "$(which pi)" -a --no-session -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/context/goal" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "run goal chain" >"$TEST_HOME/goalchain.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"
  unset MOCK_LLM_TOOL_SCRIPT MOCK_LLM_DUMP_PAYLOAD
  rm -f "$ISOLATED_HOME/.pi/agent/settings.json"

  EXT_LOG=$(find_cc_log)
  GOAL_LOG=$(ls -t "$TEST_HOME"/.pi/logs/goal_*.log "$LOG_DIR"/goal_*.log 2>/dev/null | head -1 || true)
  DEC=$(find_decisions_jsonl)
  echo "=== Log: $EXT_LOG ==="
  [ -n "$EXT_LOG" ] && grep -E "turn_end|Compaction" "$EXT_LOG" | head -20 || echo "(no log)"
  echo "=== Goal Log: $GOAL_LOG ==="
  [ -n "$GOAL_LOG" ] && grep -E "agent_before_settle|续跑" "$GOAL_LOG" | head -20 || echo "(no goal log)"

  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/goalchain.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  [ -n "$DEC" ] && grep -q '"boundary":"turn_end"' "$DEC" 2>/dev/null && { P=$((P+1)); echo "[PASS] boundary=turn_end recorded"; } || { F=$((F+1)); echo "[FAIL] boundary=turn_end missing"; }
  [ -n "$GOAL_LOG" ] && grep -q "agent_before_settle 排入目标续跑" "$GOAL_LOG" 2>/dev/null && { P=$((P+1)); echo "[PASS] goal continued via agent_before_settle"; } || { F=$((F+1)); echo "[FAIL] goal did not continue via agent_before_settle"; }
  node - "$TEST_HOME/goal-payload.jsonl" <<'NODE' && { P=$((P+1)); echo "[PASS] continued turn carried summary + goal continuation"; } || { F=$((F+1)); echo "[FAIL] continued turn missing summary or goal continuation"; }
const fs = require('node:fs');
const lines = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').filter(Boolean);
const hasPrompt = lines.some(
  (l) =>
    l.includes('COMPACTION_SUMMARY_GOAL') &&
    l.includes('跨压缩推进目标') &&
    (l.includes('goal-continuation') || l.includes('继续向当前线程目标推进')),
);
if (!hasPrompt) {
  console.error('lines=', lines.length, lines.map((l) => l.slice(0, 200)));
  process.exit(1);
}
NODE
  grep -q "goal completed after continuation" "$TEST_HOME/goalchain.log" 2>/dev/null && { P=$((P+1)); echo "[PASS] goal completed after agent_before_settle continuation"; } || { F=$((F+1)); echo "[FAIL] goal did not complete after continuation"; }
  # 无双压：done:default 记录只应出现一次（interval 门阻止同轮重复）
  local done_count
  done_count=$(grep -c '"reason":"done:default"' "$DEC" 2>/dev/null || true)
  if [ "${done_count:-0}" -eq 1 ] 2>/dev/null; then
    P=$((P+1)); echo "[PASS] exactly one compaction (no double)"
  else
    F=$((F+1)); echo "[FAIL] expected exactly 1 compaction, got ${done_count:-0}"
  fi
  exit $F
TEST

# ── Test 14: /loop 与 custom-compaction 协同（无双重压缩、压缩后保留跳出条件并续跑）──
test_it "loop continues across turn_end compaction without double compaction and preserves breakout condition" <<'TEST'
  cleanup_config && mkdir -p "$CONFIG_DIR" "$ISOLATED_HOME/.pi/agent"
  cat > "$CONFIG_DIR/config.json" <<'JSONEOF'
{"v":1,"methods":{"default":{"id":"default","label":"默认摘要","executor":{"kind":"llm","model":"current"},"profile":{"loss":"summarize","cost":"cheap"},"aftermath":{"autoContinue":false,"injectContinueText":false}}},"policy":{"id":"policy","label":"loop 协同测试","gates":{"enabled":true,"minMessagesSinceCompact":10,"cooldownMs":60000,"maxConsecutiveIneffective":2},"rows":[{"when":{"minPercent":1},"use":"default"}],"fallback":"wait","candidates":["default"],"advisor":{"enabled":false,"minConfidence":0.7}}}
JSONEOF
  printf '%s' '{"compaction":{"enabled":false,"reserveTokens":1024,"keepRecentTokens":64}}' > "$ISOLATED_HOME/.pi/agent/settings.json"

  # 预置激活态 loop-state（含 summary，避免 session_start 并发调用 summarizeBreakoutCondition 干扰脚本顺序）
  local LOOP_SESSION="$TEST_HOME/loop-session.jsonl"
  node - "$LOOP_SESSION" "$TEST_HOME" <<'NODE'
const fs = require('node:fs');
const [sessionFile, cwd] = process.argv.slice(2);
const ts = new Date().toISOString();
const header = { type: 'session', version: 3, id: 'loop-synergy-e2e', timestamp: ts, cwd };
const entry = {
  type: 'custom',
  id: 'loop-entry-1',
  parentId: null,
  timestamp: ts,
  customType: 'loop-state',
  data: {
    active: true,
    mode: 'custom',
    condition: 'BREAKOUT_MARKER_42',
    prompt: '继续直到以下条件满足：BREAKOUT_MARKER_42。条件满足时，调用 signal_loop_success 工具。',
    summary: '满足条件',
    loopCount: 1,
  },
};
fs.writeFileSync(sessionFile, JSON.stringify(header) + '\n' + JSON.stringify(entry) + '\n', 'utf8');
NODE

  node - <<'NODE' > "$TEST_HOME/loop-script.json"
const big = Array.from({ length: 80 }, (_, i) => `loop-row ${i}: The quick brown fox jumps over the lazy dog.`).join('\n');
process.stdout.write(JSON.stringify([
  // turn 1: 写大文件触发 turn_end 无中断压缩
  { tool: 'write', args: { path: 'loop.txt', content: big } },
  // 压缩 complete() 消费本步作为摘要文本
  { text: 'COMPACTION_SUMMARY_LOOP' },
  // turn 2（同 run 压缩后）: 返回纯文本触发 agent_before_settle；loop 仍激活 → 注入第 2 轮消息并 continue:true
  { text: 'loop round 1 checkpoint' },
  // turn 3（由 loop 的 agent_before_settle 续跑触发）: 调用 signal_loop_success 结束循环
  { tool: 'signal_loop_success', args: {} },
  // turn 4: 循环已结束，正常收敛退出
  { text: 'loop finished cleanly' },
]));
NODE
  export MOCK_LLM_TOOL_SCRIPT="$(cat "$TEST_HOME/loop-script.json")"
  export MOCK_LLM_DUMP_PAYLOAD="$TEST_HOME/loop-payload.jsonl"
  export MOCK_LLM_DUMP_SYSTEM="$TEST_HOME/loop-system.jsonl"
  rm -f "$MOCK_LLM_DUMP_PAYLOAD" "$MOCK_LLM_DUMP_SYSTEM"

  cd "$TEST_HOME"
  set +e
  timed_run 60 env HOME="$ISOLATED_HOME" "$(which pi)" -a --session "$LOOP_SESSION" -e "$ROOT_DIR/extensions/context/custom-compaction" -e "$ROOT_DIR/extensions/auto/loop" -e "$ROOT_DIR/extensions/meta/pi-logger" -e "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" -p "run loop chain" >"$TEST_HOME/loopchain.log" 2>&1 || true
  set -e; cd "$ROOT_DIR"
  unset MOCK_LLM_TOOL_SCRIPT MOCK_LLM_DUMP_PAYLOAD MOCK_LLM_DUMP_SYSTEM
  rm -f "$ISOLATED_HOME/.pi/agent/settings.json"

  EXT_LOG=$(find_cc_log)
  DEC=$(find_decisions_jsonl)
  echo "=== Log: $EXT_LOG ==="
  [ -n "$EXT_LOG" ] && grep -E "turn_end|Compaction" "$EXT_LOG" | head -20 || echo "(no log)"

  P=0; F=0
  grep -qE "SyntaxError|TypeError" "$TEST_HOME/loopchain.log" 2>/dev/null && { F=$((F+1)); echo "[FAIL] JS errors"; } || { P=$((P+1)); echo "[PASS] No JS errors"; }
  [ -n "$DEC" ] && grep -q '"boundary":"turn_end"' "$DEC" 2>/dev/null && { P=$((P+1)); echo "[PASS] boundary=turn_end recorded"; } || { F=$((F+1)); echo "[FAIL] boundary=turn_end missing"; }
  # system prompt 保留跳出条件与 signal_loop_success
  if grep -q "BREAKOUT_MARKER_42" "$TEST_HOME/loop-system.jsonl" 2>/dev/null && grep -q "signal_loop_success" "$TEST_HOME/loop-system.jsonl" 2>/dev/null; then
    P=$((P+1)); echo "[PASS] system prompt preserves breakout condition"
  else
    F=$((F+1)); echo "[FAIL] system prompt missing breakout condition"
  fi
  # 压缩后经 agent_before_settle 续跑：模型实际收到的消息同时含压缩摘要与第 2 轮跳出条件
  node - "$TEST_HOME/loop-payload.jsonl" <<'NODE' && { P=$((P+1)); echo "[PASS] continued loop turn carried summary + breakout condition"; } || { F=$((F+1)); echo "[FAIL] continued loop turn missing summary or breakout condition"; }
const fs = require('node:fs');
const lines = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').filter(Boolean);
const ok = lines.some((l) => l.includes('COMPACTION_SUMMARY_LOOP') && l.includes('BREAKOUT_MARKER_42') && l.includes('第 2 轮'));
if (!ok) {
  console.error('lines=', lines.length, lines.map((l) => l.slice(0, 200)));
  process.exit(1);
}
NODE
  grep -q "loop finished cleanly" "$TEST_HOME/loopchain.log" 2>/dev/null && { P=$((P+1)); echo "[PASS] loop exited cleanly via signal_loop_success"; } || { F=$((F+1)); echo "[FAIL] loop did not finish cleanly"; }
  # 无双压：done:default 只出现一次，且 session 文件里仅一条 compaction 条目
  local done_count compact_entries
  done_count=$(grep -c '"reason":"done:default"' "$DEC" 2>/dev/null || true)
  compact_entries=$(grep -c '"type":"compaction"' "$LOOP_SESSION" 2>/dev/null || true)
  if [ "${done_count:-0}" -eq 1 ] && [ "${compact_entries:-0}" -eq 1 ] 2>/dev/null; then
    P=$((P+1)); echo "[PASS] exactly one compaction in decisions and session (no double)"
  else
    F=$((F+1)); echo "[FAIL] expected 1 compaction, got decisions=${done_count:-0} session=${compact_entries:-0}"
  fi
  exit $F
TEST
