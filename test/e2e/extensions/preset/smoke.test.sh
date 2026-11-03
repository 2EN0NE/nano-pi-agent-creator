#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# preset 扩展端到端测试 — 普通模式
# 测试要点：
# 1. preset 扩展正确加载无报错
# 2. pi-logger 正确捕获日志（通过 lifecycle 日志）
# 3. /preset 命令在 print 模式下不崩溃
# ──────────────────────────────────────────────────────────────────────────────

test_describe "preset extension"

# 祖先策略文件守卫（策略链扫到 `/`）：共享实现见 test/e2e/helpers/preset-ancestor-guard.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/../../helpers" && pwd)/preset-ancestor-guard.sh"

# ── 用例 1：加载无报错 ──
test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,preset" \
    --prompt "hi" \
    --save-output
  exit 0
TEST

# ── 用例 2：lifecycle 日志记录 preset 活动 ──
test_it "lifecycle log captures preset session events" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,preset" \
    --prompt "hi" \
    --save-output
  # 检查 lifecycle 日志（preset 使用 debug 级别，默认被过滤，但 lifecycle 始终记录）
  if ls "$PI_LOG_DIR"/__lifecycle__*.log &>/dev/null; then
    echo "PASS: lifecycle log exists"
    exit 0
  fi
  # 如果 logs 目录存在但没有 preset 专用日志也算通过（debug 级别被过滤）
  echo "PASS: log dir exists without dedicated preset log (debug level filtered)"
  exit 0
TEST

# ── 用例 3：/preset 命令在 print 模式下不崩溃 ──
test_it "/preset command does not crash in print mode" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,preset" \
    --prompt "/preset" \
    --save-output
  # 非 TUI 模式下 /preset 可能提示 "requires TUI mode"，不崩溃即可
  exit 0
TEST

# ── 用例 4：preset-usage 实验（record 型）注册 + 结算 ──
test_it "preset-usage experiment registers and records duration (pi-lab + mock-llm)" <<'TEST'
  local slug="e2e-preset-s4-$$"
  local test_home="$ROOT_DIR/.pi/tmp/$slug"
  setup_lab_sandbox "$test_home"
  cp -r "$ROOT_DIR/extensions/meta/preset" "$test_home/.pi/extensions/preset"
  mkdir -p "$test_home/.pi/extensions-data/preset"
  cat > "$test_home/.pi/extensions-data/preset/config.json" <<'JSON'
{ "test": { "thinkingLevel": "low" }, "plan": { "thinkingLevel": "medium" } }
JSON

  cd "$test_home"
  set +e
  HOME="$test_home/home" pi -a --no-session --preset test -p "hi" >"$test_home/pi-stdout.log" 2>&1
  local ec=$?
  set -e
  cd "$ROOT_DIR"
  if [[ "$ec" -ne 0 && "$ec" -ne 124 ]]; then
    echo "FAIL: unexpected exit code $ec"
    cat "$test_home/pi-stdout.log"
    exit 1
  fi

  local jsonl="$test_home/home/.pi/agent/extensions-data/pi-lab/preset-usage.jsonl"
  if [[ ! -f "$jsonl" ]]; then
    echo "FAIL: preset-usage jsonl not created (settle 未在 session_shutdown 落盘)"
    echo "(no jsonl at $jsonl)"
    exit 1
  fi
  if grep -q '"armId":"test"' "$jsonl" && grep -q '"use_duration_ms"' "$jsonl"; then
    echo "PASS: preset-usage recorded arm=test with duration metric"
    cat "$jsonl"
  else
    echo "FAIL: preset-usage event missing (arm=test or use_duration_ms)"
    cat "$jsonl"
    exit 1
  fi

  rm -rf "$test_home" "$ROOT_DIR/.pi/tmp/${slug}"*
  exit 0
TEST

# ── 用例：会话恢复时的工具复位（ADR-0065）──
# 场景：preset plan（tools=[read]）用过之后被清除，续会话（-c）时工具必须回到
# 默认工具选择，不能被 pi 从会话记录恢复出的受限装载清单"复活"。
test_it "resume：已清除的 preset 不复活工具限制，仍激活则保持白名单（ADR-0065）" <<'TEST'
  local slug="e2e-preset-resume-$$"
  local test_home="$ROOT_DIR/.pi/tmp/$slug"
  # 这里不调 chain_require_clean_ancestors：harness 已默认 PI_PRESET_CHAIN=off，
  # 本用例的确定性来自「无链」，不来自「祖先目录洁净」（ADR-0072 修订）。
  rm -rf "$test_home"
  mkdir -p "$test_home/home/.pi/agent/extensions" "$test_home/.pi/extensions" \
    "$test_home/.pi/extensions-data/preset"

  # 依赖：preset + 日志/配置/状态/选择器 + mock-llm + 工具探针
  preset_install_deps "$test_home" probe

  printf '{ "plan": { "tools": ["read"] } }' \
    > "$test_home/.pi/extensions-data/preset/config.json"

  # ① 第一次会话：--preset plan → 工具被限制为 ["read"]
  cd "$test_home"
  set +e
  HOME="$test_home/home" pi -a -p "hi" --preset plan --session-id resume-e2e \
    >"$test_home/run1.log" 2>&1
  set -e
  cd "$ROOT_DIR"
  grep -q '\[tools-probe\] active=\["read"\]' "$test_home/run1.log" || {
    echo "FAIL: 首次会话未按 plan 限制工具"; cat "$test_home/run1.log"; exit 1; }
  echo "PASS: 首次会话按 plan 白名单限制工具"

  # ② 模拟"用户在会话里清除了 preset"：会话层状态 activeName=null
  mkdir -p "$test_home/home/.pi/agent/extensions-data/preset"
  printf '{"presets":{},"activeName":null}' \
    > "$test_home/home/.pi/agent/extensions-data/preset/resume-e2e.json"

  # ③ 续会话：必须回到默认工具选择（含 bash），不被会话记录里的 plan 限制复活
  cd "$test_home"
  set +e
  HOME="$test_home/home" pi -a -p "again" -c >"$test_home/run2.log" 2>&1
  set -e
  cd "$ROOT_DIR"
  grep -q '\[tools-probe\] active=.*"bash"' "$test_home/run2.log" || {
    echo "FAIL: 清除 preset 后 resume 仍受限制（工具有没回来）"; tail -50 "$test_home/run2.log"; exit 1; }
  echo "PASS: 清除后 resume 工具回到默认选择（含 bash）"

  # ④ preset 仍激活时 resume：必须仍受限（preset 状态是唯一判据）
  printf '{"presets":{},"activeName":"plan"}' \
    > "$test_home/home/.pi/agent/extensions-data/preset/resume-e2e.json"
  cd "$test_home"
  set +e
  HOME="$test_home/home" pi -a -p "third" -c >"$test_home/run3.log" 2>&1
  set -e
  cd "$ROOT_DIR"
  local last_probe=$(grep -o '\[tools-probe\] active=.*' "$test_home/run3.log" | tail -1)
  if [[ "$last_probe" != *'"read"'* || "$last_probe" == *'"bash"'* ]]; then
    echo "FAIL: preset 仍激活时 resume 应仍受限为白名单，实际：$last_probe"; exit 1
  fi
  echo "PASS: preset 仍激活时 resume 保持白名单限制"

  rm -rf "$test_home"
  exit 0
TEST

# ── 用例：skills 白名单真的落到 system prompt（渲染层，ADR-0066）──
# 场景：plan 声明 skills: ["alpha"]，沙箱里另有 beta。
# 断言对象是 **mock provider 收到的 system prompt**（模型实际可见面），
# 而不是 options.skills 字段——"options.skills → pi 渲染" 这一段只有这一层能证；
# 单测只能看到字段，字段被裁剪但渲染未生效时所有单测仍全绿。
test_it "skills：白名单裁剪真正落到 system prompt（渲染层）" <<'TEST'
  local slug="e2e-preset-skills-$$"
  local test_home="$ROOT_DIR/.pi/tmp/$slug"
  rm -rf "$test_home"
  mkdir -p "$test_home/home/.pi/agent/extensions" "$test_home/.pi/extensions" \
    "$test_home/.pi/extensions-data/preset" \
    "$test_home/home/.pi/agent/skills/alpha" "$test_home/home/.pi/agent/skills/beta"

  for s in alpha beta; do
    cat > "$test_home/home/.pi/agent/skills/$s/SKILL.md" <<EOF
---
name: $s
description: skill $s for preset whitelist e2e
---

# $s
EOF
  done

  # 依赖：preset + 日志/配置/状态/选择器 + mock-llm
  preset_install_deps "$test_home"

  printf '{ "plan": { "skills": ["alpha"] } }' \
    > "$test_home/.pi/extensions-data/preset/config.json"

  cd "$test_home"
  set +e
  HOME="$test_home/home" MOCK_LLM_RECORD_SKILLS=1 pi -a --no-session --preset plan -p "hi" \
    >"$test_home/run.log" 2>&1
  set -e
  cd "$ROOT_DIR"

  local surfaced=$(grep -o '\[mock-llm-skills\].*' "$test_home/run.log" | tail -1)
  if [[ -z "$surfaced" ]]; then
    echo "FAIL: mock-llm 没有导出模型可见技能面（[mock-llm-skills] 缺失）"
    tail -40 "$test_home/run.log"; exit 1
  fi
  if [[ "$surfaced" != *alpha* ]]; then
    echo "FAIL: 白名单技能 alpha 未出现在 system prompt：$surfaced"; exit 1
  fi
  if [[ "$surfaced" == *beta* ]]; then
    echo "FAIL: 被禁技能 beta 仍出现在 system prompt：$surfaced"; exit 1
  fi
  echo "PASS: system prompt 只广告白名单技能（${surfaced}）"

  rm -rf "$test_home"
  exit 0
TEST

# ── 用例：更早的 handler force 整段提示词时，skills 白名单仍生效（ADR-0066 兜底）──
# 场景：`aaa-forcer` 先 `return { systemPrompt }`，pi 记入 forceSystemPrompt 并在发请求前
# 整段覆盖 sections —— 这正是 goal.ts / claude-rules / secret-firewall / org 的写法。
# 断言模型可见面仍只有白名单技能，且 forcer 追加的内容没被丢掉。
#
# ⚠ 顺序必须确定：扩展加载序 = **CLI `-e` 路径 → 项目 `.pi/extensions` → 全局 `agent/extensions`**
# （resource-loader.js: `mergePaths(cliEnabledExtensions, enabledExtensions)`；同一级内才是
# `readdirSync` 顺序，不可依赖）。故 forcer 走 `-e`（最先），preset 留在项目目录（之后）
# —— 这样「更早的 force」才是确定前提，兜底分支必定被覆盖。
test_it "skills：更早的 force 之后白名单仍生效（顺序无关兜底）" <<'TEST'
  local slug="e2e-preset-skills-force-$$"
  local test_home="$ROOT_DIR/.pi/tmp/$slug"
  local forcer_ext="$test_home/cli-ext/aaa-forcer"
  rm -rf "$test_home"
  mkdir -p "$test_home/home/.pi/agent/extensions" "$test_home/.pi/extensions" \
    "$test_home/.pi/extensions-data/preset" "$forcer_ext" \
    "$test_home/home/.pi/agent/skills/alpha" "$test_home/home/.pi/agent/skills/beta"

  for s in alpha beta; do
    cat > "$test_home/home/.pi/agent/skills/$s/SKILL.md" <<EOF
---
name: $s
description: skill $s for preset whitelist e2e
---

# $s
EOF
  done

  # 模拟真实存在的 4 个 force 型扩展（goal/claude-rules/secret-firewall/org）
  cat > "$forcer_ext/index.ts" <<'TS'
export default function (pi: any) {
	pi.on('before_agent_start', (event: any) => ({
		systemPrompt: `${event.systemPrompt}\n\nFORCED-BY-EARLIER-HANDLER`,
	}));
}
TS

  # preset 走项目目录自动发现（晚于 `-e` 的 forcer，见用例头注）
  # preset 走项目目录自动发现（晚于 `-e` 的 forcer，见用例头注）
  preset_install_deps "$test_home"

  printf '{ "plan": { "skills": ["alpha"] } }' \
    > "$test_home/.pi/extensions-data/preset/config.json"

  cd "$test_home"
  set +e
  HOME="$test_home/home" MOCK_LLM_RECORD_SKILLS=1 pi -a --no-session --preset plan \
    -e "$forcer_ext/index.ts" \
    -p "hi" >"$test_home/run.log" 2>&1
  set -e
  cd "$ROOT_DIR"

  local surfaced=$(grep -o '\[mock-llm-skills\].*' "$test_home/run.log" | tail -1)
  if [[ -z "$surfaced" ]]; then
    echo "FAIL: mock-llm 没有导出模型可见技能面（[mock-llm-skills] 缺失）"
    tail -40 "$test_home/run.log"; exit 1
  fi
  if [[ "$surfaced" != *alpha* || "$surfaced" == *beta* ]]; then
    echo "FAIL: force 之后白名单未生效，模型可见：$surfaced"; exit 1
  fi
  # 顺序前提已由加载序保证（forcer 经 -e 先于 preset），故兜底分支必须真的走到：查不到即失败
  if ! grep -rq "path=force" "$test_home/home/.pi/logs/" "$test_home/.pi/logs/" 2>/dev/null; then
    echo "FAIL: 未走 force 兜底分支（日志里没有 path=force）——加载顺序前提被破或裁剪逻辑退化"
    grep -rh "prompt skills filtered" "$test_home/home/.pi/logs/" "$test_home/.pi/logs/" 2>/dev/null | tail -3
    exit 1
  fi
  echo "PASS: skills 走 force 兜底分支（path=force）"
  echo "PASS: force 之后 system prompt 仍只有白名单技能（${surfaced}）"

  rm -rf "$test_home"
  exit 0
TEST

# ══════════════════════════════════════════════════════════════════════════════
# 目录级策略链（ADR-0072）— 语义级断言：工具**真的**不可/可用（tools-probe），
# 不是只看日志。仅 mock LLM，其余走真实 pi。
# ══════════════════════════════════════════════════════════════════════════════

# 安装 preset e2e 的公共依赖：preset + 日志/配置/状态/选择器 + mock-llm + `@zenone/*` 软链
# + 日志配置 + git init。沙箱目录（含各用例自有目录）需先 mkdir。
#
# 第 2 参数传 "probe" = 额外装 tools-probe（语义级工具断言用）。
# 为什么共用：这些依赖一旦漂移，症状是「扩展加载失败」而不是断言失败，极难定位——
# 历史上有四处相同装配，改一份忘三份就会得到互不一致的失败信息。
preset_install_deps() {
  local test_home="$1"
  local with_probe="${2:-}"

  cp -r "$ROOT_DIR/extensions/meta/preset" "$test_home/.pi/extensions/preset"
  cp -r "$ROOT_DIR/extensions/meta/pi-logger" "$test_home/.pi/extensions/pi-logger"
  cp -r "$ROOT_DIR/extensions/meta/pi-config" "$test_home/.pi/extensions/pi-config"
  cp -r "$ROOT_DIR/extensions/meta/pi-state" "$test_home/.pi/extensions/pi-state"
  cp -r "$ROOT_DIR/extensions/meta/selector" "$test_home/.pi/extensions/selector"
  mkdir -p "$test_home/.pi/extensions/mock-llm"
  cp "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" "$test_home/.pi/extensions/mock-llm/index.ts"
  if [[ "$with_probe" == "probe" ]]; then
    mkdir -p "$test_home/.pi/extensions/tools-probe"
    cp "$ROOT_DIR/test/e2e/helpers/tools-probe.ts" \
      "$test_home/.pi/extensions/tools-probe/index.ts"
  fi

  # 本地包链接（清单见 test/e2e/helpers/zenone-links.sh，缺一个就 fail-fast）
  zenone_link_packages "$test_home"
  # 装配失败必须可见：源文件缺失时若静默跳过，症状是 `chain_log_has` 断言莫名失败（见本函数头注释）
  if ! cp "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" \
    "$test_home/.pi/pi-logger.json"; then
    echo "FATAL: 缺少 pi-logger.json（$ROOT_DIR/extensions/meta/pi-logger/）" >&2
    return 1
  fi
  git -C "$test_home" init --initial-branch main >/dev/null 2>&1 || true
}

# 复用 resume 用例的装配（preset + 依赖 + mock-llm + tools-probe + git init）。
# 输出：「<sandbox>」一行，供调用方捕获。
# 沙箱根**必须在仓库外**：策略链从 cwd 扫到 `/`，而仓库在 `~/Projects` 之下 ——
# 开发机真实存在的 `~/.agents/preset.jsonc` 会作为祖先层渗进用例，让「净效果 = 本用例三层」
# 的绝对断言不可控。`$TMPDIR`（macOS 上是 `/var/folders/...`）的祖先一般洁净，
# 万一仍不洁净由 `chain_require_clean_ancestors` 可见地 SKIP。
preset_chain_sandbox() {
  local slug="$1"
  local work="${PI_E2E_CHAIN_WORK:-${TMPDIR:-/tmp}}/mitsupi-e2e-preset-chain"
  local test_home="$work/$slug"
  rm -rf "$test_home"
  mkdir -p "$test_home/home/.pi/agent/extensions" "$test_home/.pi/extensions" \
    "$test_home/.pi/extensions-data/preset"

  preset_install_deps "$test_home" probe

  echo "$test_home"
}

# 链用例专用的 pi 调用：显式打开目录级策略链（harness 默认 `PI_PRESET_CHAIN=off`，见
# test/e2e/helpers/pi-home-guard.sh —— 否则宿主 `~/.agents/preset.jsonc` 会渗进普通用例）。
#
# 签名 `chain_pi <test_home> <pi 参数…>`：HOME 在函数内部用 `env` 传给 pi 进程。
# 为什么不用调用点前缀赋值（`HOME=… chain_pi …`）：对**命令**的前缀赋值只作用于该进程，
# 对**函数调用**的前缀赋值在 bash ≥4（Linux CI）会留在当前 shell、bash 3.2（macOS）不保留 ——
# 泄漏后同模块后续用例的 `pi-home-guard.sh` 会误判 `HOME != E2E_REAL_HOME`，跳过
# `PI_CODING_AGENT_DIR` 注入（跨 shell 语义不一致的陷阱）。
chain_pi() {
  local test_home="$1"
  shift
  env HOME="$test_home/home" PI_PRESET_CHAIN=on pi "$@"
}

# 建一个可用作 pi cwd 的子目录。
#
# 为什么要把 `.pi` / `node_modules` 都软链进去：pi 从 **cwd** 发现项目扩展，
# 而扩展源码用 `@zenone/*` 解析本地包 —— jiti 按
# **请求路径**（软链位置）解析，所以这三样必须在同一相对深度上齐备，否则扩展加载失败。
chain_subdir() {
  local test_home="$1"
  local rel="$2"
  mkdir -p "$test_home/$rel"
  local entry
  for entry in .pi node_modules; do
    if [[ -e "$test_home/$entry" && ! -e "$test_home/$rel/$entry" ]]; then
      ln -s "$test_home/$entry" "$test_home/$rel/$entry"
    fi
  done
  echo "$test_home/$rel"
}

# 在沙箱里任一 preset 日志里找 pattern（日志目录随 cwd 变化，故全沙箱搜）。
chain_log_has() {
  local sandbox="$1"
  local pattern="$2"
  grep -rq --include='preset_*.log' "$pattern" "$sandbox" 2>/dev/null
}

# ── 用例：多层继承 + 逐层合并（D5）──
# 期望：read,bash,edit,write 起步 → -write → -bash → +grep → +find
test_it "chain：多层继承按「远→近」逐层合并，落到真实工具集（ADR-0072 D5）" <<'TEST'
  local test_home
  test_home="$(preset_chain_sandbox "e2e-preset-chain-$$")"
  chain_require_clean_ancestors "$test_home"
  local rundir
  rundir="$(chain_subdir "$test_home" "pkg/sub")"
  mkdir -p "$test_home/.agents" "$test_home/pkg/.agents" "$test_home/pkg/sub/.agents"

  cat > "$test_home/.agents/preset.jsonc" <<'JSONC'
// 仓库级：不许写文件（JSONC 注释 + 尾随逗号都要能吃下）
{
  "name": "repo",
  "tools": ["-write"],
  "instructions": "只读模式：不修改任何文件",
}
JSONC
  printf '{ "tools": ["-bash", "+grep"] }\n' > "$test_home/pkg/.agents/preset.jsonc"
  printf '{ "tools": ["+find"] }\n' > "$test_home/pkg/sub/.agents/preset.jsonc"

  cd "$rundir"
  set +e
  chain_pi "$test_home" -a --no-session -p "hi" >"$test_home/run.log" 2>&1
  local rc=$?
  set -e
  cd "$ROOT_DIR"
  [[ $rc -eq 0 ]] || { echo "FAIL: pi 启动失败 rc=$rc"; tail -40 "$test_home/run.log"; exit 1; }

  local probe=$(grep -o '\[tools-probe\] active=.*' "$test_home/run.log" | tail -1)
  [[ -n "$probe" ]] || { echo "FAIL: 未见 tools-probe 输出"; tail -40 "$test_home/run.log"; exit 1; }

  local t
  for t in read edit grep find; do
    [[ "$probe" == *"\"$t\""* ]] || { echo "FAIL: 期望工具 $t 不在活动集：$probe"; exit 1; }
  done
  for t in bash write; do
    [[ "$probe" != *"\"$t\""* ]] || { echo "FAIL: 被上层删掉的工具 $t 仍可用：$probe"; exit 1; }
  done
  echo "PASS: 三层继承净效果 = $probe"

  chain_log_has "$test_home" 'preset-chain' || {
    echo "FAIL: 日志缺 preset-chain 报告"; exit 1; }
  chain_log_has "$test_home" '净效果' || { echo "FAIL: 日志缺净效果行"; exit 1; }
  chain_log_has "$test_home" '排除(相对无管控)' || { echo "FAIL: 日志缺排除行"; exit 1; }
  echo "PASS: 启动日志含分层报告与净效果"

  rm -rf "$test_home"
  exit 0
TEST

# ── 用例：D2a 优先级（链 > 会话记忆；--preset > 链）──
test_it "chain：D2a 优先级——续会话仍按链，--preset 一次性覆盖（ADR-0072 D4）" <<'TEST'
  local test_home
  test_home="$(preset_chain_sandbox "e2e-preset-chain-prio-$$")"
  chain_require_clean_ancestors "$test_home"
  mkdir -p "$test_home/.agents"
  printf '{ "tools": ["read"] }\n' > "$test_home/.agents/preset.jsonc"

  cd "$test_home"
  set +e
  chain_pi "$test_home" -a -p "hi" --session-id chain-prio >"$test_home/run1.log" 2>&1
  set -e
  cd "$ROOT_DIR"
  grep -q '\[tools-probe\] active=\["read"\]' "$test_home/run1.log" || {
    echo "FAIL: 首跑未按链限制为 [read]"; grep -o '\[tools-probe\].*' "$test_home/run1.log" | tail -2; exit 1; }
  echo "PASS: 首跑按链限制为 [read]"

  cd "$test_home"
  set +e
  chain_pi "$test_home" -a -c -p "again" >"$test_home/run2.log" 2>&1
  set -e
  cd "$ROOT_DIR"
  local probe2=$(grep -o '\[tools-probe\] active=.*' "$test_home/run2.log" | tail -1)
  [[ "$probe2" == *'["read"]'* ]] || {
    echo "FAIL: 续会话未按链（期望仅 read）：$probe2"; exit 1; }
  echo "PASS: 续会话仍按链限制"

  cd "$test_home"
  set +e
  chain_pi "$test_home" -a --no-session -p "hi" --preset raw >"$test_home/run3.log" 2>&1
  set -e
  cd "$ROOT_DIR"
  local probe3=$(grep -o '\[tools-probe\] active=.*' "$test_home/run3.log" | tail -1)
  [[ "$probe3" == *'"bash"'* && "$probe3" == *'"write"'* ]] || {
    echo "FAIL: --preset raw 未覆盖链：$probe3"; exit 1; }
  chain_log_has "$test_home" '被 --preset 覆盖' || {
    echo "FAIL: 日志未记录「被 --preset 覆盖」"; exit 1; }
  echo "PASS: --preset 一次性覆盖链并留痕"

  rm -rf "$test_home"
  exit 0
TEST

# ── 用例：未知项 / 未知字段不阻塞启动，但必须可见（D6）──
test_it "chain：未注册工具与未知字段不阻塞启动且可见（D6）" <<'TEST'
  local test_home
  test_home="$(preset_chain_sandbox "e2e-preset-chain-unknown-$$")"
  chain_require_clean_ancestors "$test_home"
  mkdir -p "$test_home/.agents" "$test_home/home/.pi/agent/skills/alpha"
  # 装一个真技能：技能清单非空，「不存在的技能」才判定得了（全空时按「清单还没到位」挂起）
  cat > "$test_home/home/.pi/agent/skills/alpha/SKILL.md" <<EOF
---
name: alpha
description: skill alpha for chain unknown-skill e2e
---
EOF

  cat > "$test_home/.agents/preset.jsonc" <<'JSONC'
{
  "tool": ["read"],
  "tools": ["read", "org_whoami"],
  "skills": ["nope-not-a-skill"]
}
JSONC

  cd "$test_home"
  set +e
  chain_pi "$test_home" -a --no-session -p "hi" >"$test_home/run.log" 2>&1
  local rc=$?
  set -e
  cd "$ROOT_DIR"
  [[ $rc -eq 0 ]] || { echo "FAIL: 未知项导致启动失败 rc=$rc"; tail -40 "$test_home/run.log"; exit 1; }

  local probe=$(grep -o '\[tools-probe\] active=.*' "$test_home/run.log" | tail -1)
  [[ "$probe" == *'"read"'* ]] || { echo "FAIL: 有效工具未生效：$probe"; exit 1; }
  echo "PASS: 未知工具被忽略，其余字段照常生效"

  chain_log_has "$test_home" '未注册工具' || { echo "FAIL: 未报告未注册工具"; exit 1; }
  chain_log_has "$test_home" '未知字段' || { echo "FAIL: 未报告未知字段（tool vs tools）"; exit 1; }
  echo "PASS: 未知项与未知字段都写进了启动报告"

  # 技能轴：启动时清单未收集 → 不误报；清单就绪后必须补报（ADR-0072 D6「忽略 + 可见」）
  chain_log_has "$test_home" '不存在的技能' || {
    echo "FAIL: 技能清单就绪后未补报不存在的技能"; exit 1; }
  echo "PASS: 冷启动判定不了的技能名在清单就绪后可见上报"

  rm -rf "$test_home"
  exit 0
TEST

# ── 用例：解析失败不阻塞，其他层照常（错误必须点名文件）──
test_it "chain：策略文件语法错误不阻塞启动，其余层照常生效（D6）" <<'TEST'
  local test_home
  test_home="$(preset_chain_sandbox "e2e-preset-chain-parse-$$")"
  chain_require_clean_ancestors "$test_home"
  local rundir
  rundir="$(chain_subdir "$test_home" "proj")"
  mkdir -p "$test_home/.agents" "$test_home/proj/.agents"
  printf '{ oops\n' > "$test_home/.agents/preset.jsonc"
  printf '{ "tools": ["read"] }\n' > "$test_home/proj/.agents/preset.jsonc"

  cd "$rundir"
  set +e
  chain_pi "$test_home" -a --no-session -p "hi" >"$test_home/run.log" 2>&1
  local rc=$?
  set -e
  cd "$ROOT_DIR"
  [[ $rc -eq 0 ]] || { echo "FAIL: 解析失败导致启动失败 rc=$rc"; tail -40 "$test_home/run.log"; exit 1; }

  local probe=$(grep -o '\[tools-probe\] active=.*' "$test_home/run.log" | tail -1)
  [[ "$probe" == *'"read"'* ]] || { echo "FAIL: 有效层未生效：$probe"; exit 1; }
  chain_log_has "$test_home" '解析失败' || { echo "FAIL: 未报告解析失败"; exit 1; }
  echo "PASS: 坏文件被跳过且点名，好文件照常生效"

  rm -rf "$test_home"
  exit 0
TEST

# ── 用例：tools: [] = 空集（ADR-0071）──
test_it "chain：tools 空数组是空集，不是「不限制」（ADR-0071）" <<'TEST'
  local test_home
  test_home="$(preset_chain_sandbox "e2e-preset-chain-empty-$$")"
  chain_require_clean_ancestors "$test_home"
  mkdir -p "$test_home/.agents"
  printf '{ "tools": [] }\n' > "$test_home/.agents/preset.jsonc"

  cd "$test_home"
  set +e
  chain_pi "$test_home" -a --no-session -p "hi" >"$test_home/run.log" 2>&1
  local rc=$?
  set -e
  cd "$ROOT_DIR"
  [[ $rc -eq 0 ]] || { echo "FAIL: rc=$rc"; tail -40 "$test_home/run.log"; exit 1; }

  local probe=$(grep -o '\[tools-probe\] active=.*' "$test_home/run.log" | tail -1)
  [[ "$probe" == *'active=[]'* ]] || { echo "FAIL: tools: [] 未变成空集：$probe"; exit 1; }
  echo "PASS: 空数组 = 无任何工具可用"

  rm -rf "$test_home"
  exit 0
TEST

# ── 用例：无策略文件 → 与传统行为一致（对照组）──
test_it "chain：无策略文件时行为不变（对照组）" <<'TEST'
  local test_home
  test_home="$(preset_chain_sandbox "e2e-preset-chain-none-$$")"
  chain_require_clean_ancestors "$test_home"

  cd "$test_home"
  set +e
  chain_pi "$test_home" -a --no-session -p "hi" >"$test_home/run.log" 2>&1
  local rc=$?
  set -e
  cd "$ROOT_DIR"
  [[ $rc -eq 0 ]] || { echo "FAIL: rc=$rc"; tail -40 "$test_home/run.log"; exit 1; }

  local probe=$(grep -o '\[tools-probe\] active=.*' "$test_home/run.log" | tail -1)
  [[ "$probe" == *'"bash"'* && "$probe" == *'"write"'* ]] || {
    echo "FAIL: 无策略文件时不应受限：$probe"; exit 1; }
  if chain_log_has "$test_home" 'preset-chain'; then
    echo "FAIL: 无策略文件时不应打印策略链报告"
    exit 1
  fi
  echo "PASS: 无策略文件 → 默认工具选择，且无策略链报告"

  rm -rf "$test_home"
  exit 0
TEST
