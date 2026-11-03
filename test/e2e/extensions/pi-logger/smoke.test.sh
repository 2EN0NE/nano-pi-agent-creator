#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# pi-logger 扩展端到端测试
# ──────────────────────────────────────────────────────────────────────────────

test_describe "pi-logger extension"

# ── 用例 1：加载无报错 ──
test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger" \
    --prompt "hi" \
    --expect-no-error
TEST

# ── 用例 2：createLogger 产生日志文件 ──
test_it "createLogger produces log file" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger" \
    --prompt "load the logger and log a test message" \
    --save-output
  # 检查日志目录是否存在且有文件
  if [[ -d "$PI_LOG_DIR" ]] && ls "$PI_LOG_DIR"/*.log &>/dev/null; then
    exit 0
  else
    echo "No log files found in $PI_LOG_DIR"
    exit 1
  fi
TEST

# ── 用例 3：生命周期捕获工具调用（脚本化 mock，不依赖真实模型） ──
test_it "lifecycle capture fires on tool calls" <<'TEST'
  # 靠真实模型「让它跑个 bash」是不确定的；用 MOCK_LLM_TOOL_SCRIPT 保证一定发生一次 bash 调用。
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"bash","args":{"command":"echo hello","timeout":10}},{"text":"done"}]'
  run_pi_and_check \
    --extensions "pi-logger,mock-llm" \
    --prompt "go" \
    --save-output
  unset MOCK_LLM_TOOL_SCRIPT

  local lifecycle=$(ls "$PI_LOG_DIR"/__lifecycle__*.log 2>/dev/null | head -1)
  if [[ -z "$lifecycle" ]]; then
    echo "FAIL: 未见 __lifecycle__ 日志（${PI_LOG_DIR}）"; ls -la "$PI_LOG_DIR" 2>/dev/null; exit 1
  fi
  # 只断言退出记录：进入记录是 trace 级（`[tool] → <name>`），默认配置下被级别过滤掉，
  # 拿它当判据会在默认配置上假红。退出记录自带耗时与成败，已足以证明捕获链路生效。
  if ! grep -q '\[tool\] ← bash' "$lifecycle"; then
    echo "FAIL: lifecycle 缺工具退出记录 ([tool] ← bash)"; tail -20 "$lifecycle"; exit 1
  fi
  if ! grep -q '\[tool\] ← bash .*✓' "$lifecycle"; then
    echo "FAIL: 工具退出记录未标记成功 (✓)"; grep '\[tool\]' "$lifecycle" | tail -5; exit 1
  fi
  echo "PASS: lifecycle 记录了 bash 调用（退出记录 + 成功标记）"
  exit 0
TEST
