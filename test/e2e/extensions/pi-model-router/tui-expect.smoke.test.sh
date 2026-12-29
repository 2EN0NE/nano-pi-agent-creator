#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# pi-model-router — 面板真实 TUI 交互（expect/PTY，仅 mock LLM）
#
# 重点验证用户反馈的两类问题：
#   1. 配置页 Space 设默认档位（不是 Enter/字母键）
#   2. 模型多选 Space 勾选（Enter 提交）
#   3. 分类器页 Space 开关（Enter 不改状态）
#
# 断言以「磁盘配置/日志」为主（overlay 字符定位绘制在 PTY 流里不可靠）：
#   - 日志有 `[panel] open` / `[panel] mutation ... ok`，超时可用日志定位卡点
#   - 每个 case 用短超时 + 固定 sleep，避免 TUI expect 长时间挂住
# ──────────────────────────────────────────────────────────────────────────────

test_describe "pi-model-router panel TUI interactions"

test_it "expect: config tab Space sets default tier and writes config" <<'TEST'
  local preset_home="$ROOT_DIR/.pi/tmp/router-e2e-home-default-$$"
  rm -rf "$preset_home"
  mkdir -p "$preset_home/.pi/agent/extensions-data/pi-model-router"
  cat > "$preset_home/.pi/agent/extensions-data/pi-model-router/config.json" <<'JSON'
{
  "enabled": true,
  "cache": { "enabled": false },
  "classifier": { "enabled": false },
  "models": { "general": ["mock-llm/mock-model-1"], "quick": ["mock-llm/other"] },
  "default": "general",
  "strategy": "weighted"
}
JSON

  tui_expect_test "pi-model-router,pi-logger" '
    send_and_wait "/model-router\r" {模型路由器}
    stage "router-panel-open"
    # 状态 → 池健康 → 决策记录 → 成本 → 配置
    send "\t"
    sleep 0.3
    send "\t"
    sleep 0.3
    send "\t"
    sleep 0.3
    send "\t"
    sleep 0.5
    # 行：默认档位 / 策略 / general 档 / general 模型 / quick 档
    for {set i 0} {$i < 4} {incr i} {
      send "\033\[B"
      sleep 0.2
      drain_pty 20
    }
    sleep 0.4
    # Space 把 quick 设为默认档位
    send " "
    sleep 1.5
    send "q"
    sleep 0.8
  ' 25 80 "" "$preset_home" "--no-session"
  if [[ "$TUI_EXIT_CODE" != 0 && "$TUI_EXIT_CODE" != 124 ]]; then
    echo "FAIL: 路由面板交互未执行完成（expect=$TUI_EXIT_CODE）"
    tui_cleanup
    rm -rf "$preset_home"
    exit 1
  fi

  local cfg="$TUI_TEST_HOME/home/.pi/agent/extensions-data/pi-model-router/config.json"
  if [[ ! -f "$cfg" ]]; then
    echo "FAIL: config.json 不存在：$cfg"
    rm -rf "$preset_home"
    exit 1
  fi
  if ! grep -q '"default": "quick"' "$cfg"; then
    echo "FAIL: Space 未把 quick 写成默认档位：$(cat "$cfg")"
    rm -rf "$preset_home"
    tui_cleanup
    exit 1
  fi
  echo "PASS: Space 设默认档位落盘（default=quick）"

  local log
  log=$(find "$TUI_TEST_HOME" -path '*/logs/pi-model-router_*.log' 2>/dev/null | head -1 || true)
  if [[ -n "$log" ]]; then
    grep -q '\[panel\] open status' "$log" || {
      echo "FAIL: 面板日志缺少 [panel] open status: $log"; tail -30 "$log"
      rm -rf "$preset_home"; tui_cleanup; exit 1; }
    grep -q '\[panel\] mutation set-default ok' "$log" || {
      echo "FAIL: 面板日志缺少 set-default 落盘记录: $log"; tail -30 "$log"
      rm -rf "$preset_home"; tui_cleanup; exit 1; }
    echo "PASS: 面板日志记录 open + set-default ok（可据此定位超时）"
  else
    echo "WARN: 未找到 pi-model-router 日志文件（跳过日志断言）"
  fi

  rm -rf "$preset_home"
  tui_cleanup
TEST

test_it "expect: model picker Space toggles selection and Enter commits add-models" <<'TEST'
  local preset_home="$ROOT_DIR/.pi/tmp/router-e2e-home-picker-$$"
  rm -rf "$preset_home"
  mkdir -p "$preset_home/.pi/agent/extensions-data/pi-model-router"
  cat > "$preset_home/.pi/agent/extensions-data/pi-model-router/config.json" <<'JSON'
{
  "enabled": true,
  "cache": { "enabled": false },
  "classifier": { "enabled": false },
  "models": { "general": ["mock-llm/mock-model-1"], "quick": [] },
  "default": "general",
  "strategy": "weighted"
}
JSON

  tui_expect_test "pi-model-router,pi-logger" '
    send_and_wait "/model-router\r" {模型路由器}
    stage "router-panel-open"
    # 状态 → 配置
    send "\t"
    sleep 0.3
    send "\t"
    sleep 0.3
    send "\t"
    sleep 0.3
    send "\t"
    sleep 0.5
    # 行：默认档位 / 策略 / general 档 / general 模型 / quick 档
    for {set i 0} {$i < 4} {incr i} {
      send "\033\[B"
      sleep 0.2
      drain_pty 20
    }
    sleep 0.4
    # a 打开 quick 的模型多选；Space 勾选 mock-llm/mock-model-1；Enter 提交
    send "a"
    sleep 0.5
    send " "
    sleep 0.4
    send "\r"
    sleep 1.2
    # 添加后自动进入未评分评分向导；Esc 跳过
    send "\033"
    sleep 0.5
    send "q"
    sleep 0.8
  ' 25 80 "" "$preset_home" "--no-session"
  if [[ "$TUI_EXIT_CODE" != 0 && "$TUI_EXIT_CODE" != 124 ]]; then
    echo "FAIL: 路由面板交互未执行完成（expect=$TUI_EXIT_CODE）"
    tui_cleanup
    rm -rf "$preset_home"
    exit 1
  fi

  local cfg="$TUI_TEST_HOME/home/.pi/agent/extensions-data/pi-model-router/config.json"
  if [[ ! -f "$cfg" ]]; then
    echo "FAIL: config.json 不存在：$cfg"
    rm -rf "$preset_home"
    exit 1
  fi
  if ! grep -q 'mock-llm/mock-model-1' "$cfg"; then
    echo "FAIL: Space+Enter 未把模型加入 quick：$(cat "$cfg")"
    rm -rf "$preset_home"
    tui_cleanup
    exit 1
  fi
  echo "PASS: 模型多选 Space 勾选 + Enter 提交落盘"

  local log
  log=$(find "$TUI_TEST_HOME" -path '*/logs/pi-model-router_*.log' 2>/dev/null | head -1 || true)
  if [[ -n "$log" ]]; then
    grep -q '\[panel\] open model picker tier=quick' "$log" || {
      echo "FAIL: 日志缺少模型选择器打开记录: $log"; tail -30 "$log"
      rm -rf "$preset_home"; tui_cleanup; exit 1; }
    grep -q '\[panel\] mutation add-models ok' "$log" || {
      echo "FAIL: 日志缺少 add-models 落盘记录: $log"; tail -30 "$log"
      rm -rf "$preset_home"; tui_cleanup; exit 1; }
    echo "PASS: 面板日志记录 model picker + add-models"
  fi

  rm -rf "$preset_home"
  tui_cleanup
TEST

test_it "expect: classifier tab Space toggles switch and Enter does not" <<'TEST'
  local preset_home="$ROOT_DIR/.pi/tmp/router-e2e-home-classifier-$$"
  rm -rf "$preset_home"
  mkdir -p "$preset_home/.pi/agent/extensions-data/pi-model-router"
  cat > "$preset_home/.pi/agent/extensions-data/pi-model-router/config.json" <<'JSON'
{
  "enabled": true,
  "cache": { "enabled": false },
  "classifier": {
    "enabled": false,
    "backend": "prompt",
    "model": "mock-llm/mock-model-1",
    "criteria": { "general": "档位「general」偏好维度：推理。" }
  },
  "models": { "general": ["mock-llm/mock-model-1"] },
  "default": "general",
  "strategy": "weighted"
}
JSON

  tui_expect_test "pi-model-router,pi-logger" '
    send_and_wait "/model-router\r" {模型路由器}
    stage "router-panel-open"
    sleep 1.5
    # 状态 ← 分类器
    send "\033\[D"
    sleep 0.6
    # Enter 不改状态
    send "\r"
    sleep 0.5
    # Space 开启档位判定（选中行默认是开关）
    send " "
    sleep 1.5
    stage "tier-toggle-done"
    # 后端、判定模型、criteria、池内选模
    for {set i 0} {$i < 4} {incr i} {
      send "\033\[B"
      sleep 0.2
      drain_pty 20
    }
    send "\r"
    sleep 0.5
    send " "
    sleep 1.5
    stage "pool-toggle-done"
    send "q"
    sleep 0.8
  ' 25 80 "" "$preset_home" "--no-session"
  if [[ "$TUI_EXIT_CODE" != 0 && "$TUI_EXIT_CODE" != 124 ]]; then
    echo "FAIL: 路由面板交互未执行完成（expect=$TUI_EXIT_CODE）"
    tui_cleanup
    rm -rf "$preset_home"
    exit 1
  fi

  local cfg="$TUI_TEST_HOME/home/.pi/agent/extensions-data/pi-model-router/config.json"
  if [[ ! -f "$cfg" ]]; then
    echo "FAIL: config.json 不存在：$cfg"
    rm -rf "$preset_home"
    exit 1
  fi
  if ! node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(c.classifier?.enabled===true && c.poolSelection?.enabled===true ? 0 : 1)' "$cfg"; then
    echo "FAIL: 档位判定和池内选模未分别开启（或 Enter 误改状态）：$(cat "$cfg")"
    rm -rf "$preset_home"
    tui_cleanup
    exit 1
  fi
  echo "PASS: 档位判定和池内选模分别由 Space 开启（Enter 无副作用）"

  local log
  log=$(find "$TUI_TEST_HOME" -path '*/logs/pi-model-router_*.log' 2>/dev/null | head -1 || true)
  if [[ -n "$log" ]]; then
    grep -q '\[panel\] mutation set-classifier-enabled ok' "$log" || {
      echo "FAIL: 日志缺少分类器开关记录: $log"; tail -30 "$log"
      rm -rf "$preset_home"; tui_cleanup; exit 1; }
    echo "PASS: 面板日志记录分类器开关"
  fi

  rm -rf "$preset_home"
  tui_cleanup
TEST
