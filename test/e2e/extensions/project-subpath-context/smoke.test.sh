#!/usr/bin/env bash
#
# project-subpath-context — 端到端测试（真实 pi + 仅 mock LLM）
#
# 断言对象是 **mock-llm 实际收到的请求内容**（`MOCK_LLM_DUMP_PAYLOAD`），
# 不是我们自己的日志——否则等于自证。
#
# 四个场景（ADR-0115 D2/D3/D4）：
#   1. read 后代文件 → 该目录的 AGENTS.md 进入下一次请求，且整个会话只出现一次
#   2. 读 cwd 之外的文件 → 零注入，日志里不出现该路径
#   3. 无 preset 策略 → 后代 .agents/skills 的技能名进入请求
#   4. preset 声明 skills 白名单 → 后代技能整体不注入（封闭集）
#
# 运行：
#   CI=true bash test/e2e/scripts/run-e2e.sh --ext project-subpath-context
#
set -euo pipefail
ROOT_DIR="${ROOT_DIR:?must be set by test runner}"

test_describe "project-subpath-context extension"

# ====================================================================
# 沙箱：真实 pi + 隔离 HOME；只 mock LLM（ADR-0045）
# ====================================================================
setup_sandbox() {
  local test_home="$1"
  local with_preset="${2:-no}"

  mkdir -p "$test_home/.pi/extensions" "$test_home/home/.pi/agent"
  cp -r "$ROOT_DIR/extensions/meta/pi-logger" "$test_home/.pi/extensions/pi-logger"
  cp -r "$ROOT_DIR/extensions/context/project-subpath-context" \
    "$test_home/.pi/extensions/project-subpath-context"
  mkdir -p "$test_home/.pi/extensions/mock-llm"
  cp "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" "$test_home/.pi/extensions/mock-llm/index.ts"

  if [[ "$with_preset" == "with_preset" ]]; then
    cp -r "$ROOT_DIR/extensions/meta/preset" "$test_home/.pi/extensions/preset"
    cp -r "$ROOT_DIR/extensions/meta/selector" "$test_home/.pi/extensions/selector"
    export PI_PRESET_CHAIN=on
  fi

  if [[ -f "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" ]]; then
    cp "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" "$test_home/.pi/pi-logger.json"
  fi

  zenone_link_packages "$test_home"

  # 项目信任：后代技能只在受信任项目里加载。用例显式选择 always，
  # 避免把「信任流程」混进本插件的断言。
  echo '{"defaultProjectTrust":"always"}' >"$test_home/home/.pi/agent/settings.json"
}

# 在沙箱里跑一次 pi（print 模式；工具调用由 MOCK_LLM_TOOL_SCRIPT 驱动）
run_pi() {
  local test_home="$1"
  local prompt="${2:-go}"
  local timeout_seconds="${RUN_PI_TIMEOUT:-120}"

  cd "$test_home"
  set +e
  if command -v timeout >/dev/null 2>&1; then
    HOME="$test_home/home" timeout "$timeout_seconds" pi -a --no-session -p "$prompt" \
      >"$test_home/pi-stdout.log" 2>&1
    local ec=$?
  else
    HOME="$test_home/home" pi -a --no-session -p "$prompt" >"$test_home/pi-stdout.log" 2>&1 &
    local pid=$!
    local waited=0
    while kill -0 "$pid" 2>/dev/null && ((waited < timeout_seconds)); do
      sleep 1
      waited=$((waited + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
      sleep 2
      kill -KILL "$pid" 2>/dev/null || true
      local ec=124
    else
      wait "$pid"
      local ec=$?
    fi
  fi
  set -e
  cd "$ROOT_DIR"

  echo "=== pi exit code: $ec ==="
  [[ "$ec" -eq 0 || "$ec" -eq 124 ]]
}

dump_logs() {
  local test_home="$1"
  if [[ -d "$test_home/.pi/logs" ]]; then
    for f in "$test_home/.pi/logs"/*.log; do
      [[ -f "$f" ]] || continue
      echo "--- $(basename "$f") ---"
      tail -20 "$f"
    done
  fi
  echo "--- pi stdout (tail) ---"
  tail -20 "$test_home/pi-stdout.log" 2>/dev/null || true
}

# ====================================================================
# 场景 1：read 后代文件 → 注入该目录的 AGENTS.md，且只出现一次
# ====================================================================
test_it "read of a descendant file injects its AGENTS.md exactly once" <<'TEST'
  set +o pipefail
  local test_home="$ROOT_DIR/.pi/tmp/e2e-subctx-s1-$$"
  setup_sandbox "$test_home"

  mkdir -p "$test_home/sub"
  printf 'CANARY-SUB-RULE: prefer named exports\n' >"$test_home/sub/AGENTS.md"
  printf 'export const a = 1;\n' >"$test_home/sub/a.ts"

  local payload="$test_home/payload.jsonl"
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"read","args":{"path":"sub/a.ts"}},{"text":"done"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$payload"
  run_pi "$test_home" "go"
  unset MOCK_LLM_TOOL_SCRIPT MOCK_LLM_DUMP_PAYLOAD

  if [[ ! -s "$payload" ]]; then
    echo "FAIL: mock-llm 没有导出请求 payload（${payload}）"
    dump_logs "$test_home"
    exit 1
  fi

  # 1) 模型确实收到了规范正文
  if ! grep -qF 'CANARY-SUB-RULE' "$payload"; then
    echo "FAIL: 后代 AGENTS.md 正文没有进入 provider 请求"
    dump_logs "$test_home"
    exit 1
  fi

  # 2) 携带 cwd 相对路径与作用域
  if ! grep -qF 'sub/AGENTS.md' "$payload"; then
    echo "FAIL: 注入缺少 cwd 相对路径 sub/AGENTS.md"
    exit 1
  fi
  if ! grep -qF 'scope=' "$payload"; then
    echo "FAIL: 注入缺少 scope 属性"
    exit 1
  fi

  # 3) 整个会话只注入一次（每条指令一生只发一次）
  local count
  count=$(grep -cF 'directory-instructions' "$payload")
  if [[ "$count" -ne 1 ]]; then
    echo "FAIL: 注入出现 $count 次，预期恰好 1 次"
    exit 1
  fi

  echo "PASS: 后代 AGENTS.md 进入请求一次，带相对路径与作用域"
  rm -rf "$test_home"
  exit 0
TEST

# ====================================================================
# 场景 2：cwd 之外的路径 → 零注入，且日志不含该路径
# ====================================================================
test_it "reading outside cwd injects nothing and leaks no path" <<'TEST'
  set +o pipefail
  local test_home="$ROOT_DIR/.pi/tmp/e2e-subctx-s2-$$"
  setup_sandbox "$test_home"
  printf 'x\n' >"$test_home/a.ts"

  local payload="$test_home/payload.jsonl"
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"read","args":{"path":"/etc/hosts"}},{"text":"done"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$payload"
  run_pi "$test_home" "go"
  unset MOCK_LLM_TOOL_SCRIPT MOCK_LLM_DUMP_PAYLOAD

  if [[ ! -s "$payload" ]]; then
    echo "FAIL: mock-llm 没有导出请求 payload"
    dump_logs "$test_home"
    exit 1
  fi
  if grep -qF 'directory-instructions' "$payload"; then
    echo "FAIL: cwd 之外的读取触发了注入"
    exit 1
  fi
  if grep -rqsF '/etc/hosts' "$test_home/.pi/logs"; then
    echo "FAIL: 被拒绝的路径出现在日志里（不得泄露）"
    dump_logs "$test_home"
    exit 1
  fi

  echo "PASS: cwd 之外零注入，日志无路径泄露"
  rm -rf "$test_home"
  exit 0
TEST

# ====================================================================
# 场景 3：无 preset 策略 → 后代技能进入请求
# ====================================================================
test_it "descendant skills are injected when no skills policy exists" <<'TEST'
  set +o pipefail
  local test_home="$ROOT_DIR/.pi/tmp/e2e-subctx-s3-$$"
  setup_sandbox "$test_home"

  mkdir -p "$test_home/sub/.agents/skills/demo-ref"
  cat >"$test_home/sub/.agents/skills/demo-ref/SKILL.md" <<'SKILL'
---
name: demo-ref
description: Reference card for the demo subsystem
---
# demo-ref
Body is read on demand.
SKILL
  printf 'rule\n' >"$test_home/sub/AGENTS.md"
  printf 'x\n' >"$test_home/sub/a.ts"

  local payload="$test_home/payload.jsonl"
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"read","args":{"path":"sub/a.ts"}},{"text":"done"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$payload"
  run_pi "$test_home" "go"
  unset MOCK_LLM_TOOL_SCRIPT MOCK_LLM_DUMP_PAYLOAD

  if ! grep -qF 'demo-ref' "$payload"; then
    echo "FAIL: 无策略时后代技能没有进入请求"
    dump_logs "$test_home"
    exit 1
  fi
  if ! grep -qF 'sub/.agents/skills/demo-ref/SKILL.md' "$payload"; then
    echo "FAIL: 后代技能没有携带 cwd 相对路径"
    exit 1
  fi

  echo "PASS: 无 skills 策略时后代技能被注入"
  rm -rf "$test_home"
  exit 0
TEST

# ====================================================================
# 场景 4：preset 声明 skills 白名单 → 后代技能整体不注入（ADR-0115 D4）
# ====================================================================
test_it "preset skills policy suppresses descendant skills entirely" <<'TEST'
  set +o pipefail
  local test_home="$ROOT_DIR/.pi/tmp/e2e-subctx-s4-$$"
  setup_sandbox "$test_home" with_preset

  mkdir -p "$test_home/sub/.agents/skills/demo-ref" "$test_home/.agents"
  cat >"$test_home/sub/.agents/skills/demo-ref/SKILL.md" <<'SKILL'
---
name: demo-ref
description: Reference card for the demo subsystem
---
# demo-ref
SKILL
  printf 'rule\n' >"$test_home/sub/AGENTS.md"
  printf 'x\n' >"$test_home/sub/a.ts"
  # 目录级策略链：启动即施加 skills 白名单（"有没有策略"就是这条用例的变量）
  printf '{"skills": ["some-other-skill"]}\n' >"$test_home/.agents/preset.jsonc"

  local payload="$test_home/payload.jsonl"
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"read","args":{"path":"sub/a.ts"}},{"text":"done"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$payload"
  run_pi "$test_home" "go"
  unset MOCK_LLM_TOOL_SCRIPT MOCK_LLM_DUMP_PAYLOAD PI_PRESET_CHAIN

  if [[ ! -s "$payload" ]]; then
    echo "FAIL: mock-llm 没有导出请求 payload"
    dump_logs "$test_home"
    exit 1
  fi
  # 上下文文件仍要注入（策略只管技能维度）
  if ! grep -qF 'directory-instructions' "$payload"; then
    echo "FAIL: 有策略时上下文文件也不注入了（越权）"
    dump_logs "$test_home"
    exit 1
  fi
  if grep -qF 'demo-ref' "$payload"; then
    echo "FAIL: preset 声明了 skills 策略，后代技能仍然被注入"
    dump_logs "$test_home"
    exit 1
  fi

  echo "PASS: 有 skills 策略时后代技能不注入，上下文文件照常注入"
  rm -rf "$test_home"
  exit 0
TEST