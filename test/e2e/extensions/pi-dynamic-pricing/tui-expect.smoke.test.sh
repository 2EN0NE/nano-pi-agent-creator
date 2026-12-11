#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# pi-dynamic-pricing — expect TUI 测试
#
# 钉住「命中规则 → 改写 usage.cost → 落盘会话」这条链（ADR-0150 D1/D9）：
#   沙箱 HOME 里预置一条 always 规则（factor 0.5，与时钟无关），mock LLM 的模型带价目，
#   跑一条消息后读会话 JSONL，断言 cost 恰为原价的一半、且日志里有一行 rule=。
# 对照组：PI_DYNAMIC_PRICING=off 时应为原价、且不落判定日志。
#
# 为什么必须 TUI 模式：print 模式（--no-session）不落会话文件，而本用例的断言对象
# 正是「折后值被持久化」——只有 TUI 沙箱里的 sessions/*.jsonl 能证明。
#
# 三条用例各钉一条路径（对应 SPEC-0005 C6 / C7）：
#   ① 命中（always 规则 ×0.5）→ 折后值落盘 + 日志有一行 rule=
#   ② PI_DYNAMIC_PRICING=off → 原价、无判定日志（enabled() 处提前返回）
#   ③ 判定过但无规则命中 → 原价、无判定日志，且面板「未命中」计数涨了
#      （②与③不能合并：off 走不到判定，合起来会让「未命中却落日志」漏检）
# ──────────────────────────────────────────────────────────────────────────────

test_describe "pi-dynamic-pricing extension (expect TUI mode)"

# 模型价目（USD per 1M tokens）：断言值从这份费率独立复算，不重算插件逻辑
# shellcheck disable=SC2034 # 只在 test_it 的引号 heredoc（'TEST'）体内被引用，shellcheck 不解析其内容
MOCK_COST_JSON='{"input":3,"output":15,"cacheRead":0.3,"cacheWrite":3}'

# 默认规则：一条命中 mock-model 的 always 规则（与时钟无关，任何时段都命中）
DEFAULT_RULES_JSON='[{ "id": "e2e-half", "kind": "always", "match": { "model": "mock-model" }, "factor": 0.5 }]'

# 用法：make_preset_home [rules-json] —— 用 mktemp 生成预置 HOME
# （tui_expect_test 的第 6 参把它镜像进沙箱 $HOME）
make_preset_home() {
	local rules="${1:-$DEFAULT_RULES_JSON}"
	local home
	home=$(mktemp -d "$ROOT_DIR/.pi/tmp/pdp-home-XXXXXX")
	mkdir -p "$home/.pi/agent/extensions-data/pi-dynamic-pricing"
	# 关掉首次启动的 Radius 3D 介绍：那个叠加层会吃掉 Enter（触发 sign up），让"发消息"永远发不出去。
	cat >"$home/.pi/agent/settings.json" <<'JSON'
{ "radiusIntroShown": true }
JSON
	# 非引号 heredoc：$rules 是调用方给的 JSON 片段
	cat >"$home/.pi/agent/extensions-data/pi-dynamic-pricing/config.json" <<JSON
{ "rules": $rules }
JSON
	printf '%s' "$home"
}

# 用法：assert_cost <session_file> <expected_multiplier> <label>
# 从会话 JSONL 里取第一条带正价目的 assistant 消息，按费率复算期望值并比对。
assert_cost() {
	local session_file="$1"
	local multiplier="$2"
	local label="$3"
	node - "$session_file" "$multiplier" "$label" <<'NODE'
const fs = require('node:fs');
const [file, multiplierRaw, label] = process.argv.slice(2);
const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 };
const multiplier = Number(multiplierRaw);

const entries = fs
	.readFileSync(file, 'utf8')
	.split('\n')
	.filter((line) => line.trim() !== '')
	.map((line) => JSON.parse(line));

const message = entries
	.map((entry) => entry.message)
	.find((m) => m && m.role === 'assistant' && m.usage && m.usage.cost && m.usage.cost.total > 0);

if (!message) {
	console.error(`FAIL(${label}): 会话里找不到带正价目的 assistant 消息`);
	process.exit(1);
}

const usage = message.usage;
const close = (a, b) => Math.abs(a - b) < 1e-9;
const fail = [];

for (const part of ['input', 'output', 'cacheRead', 'cacheWrite']) {
	const expected = ((usage[part] ?? 0) * rates[part] * multiplier) / 1e6;
	if (!close(usage.cost[part], expected)) {
		fail.push(`${part}: 期望 ${expected} 实际 ${usage.cost[part]}`);
	}
}

const sum = ['input', 'output', 'cacheRead', 'cacheWrite'].reduce((a, p) => a + (usage.cost[p] ?? 0), 0);
if (!close(usage.cost.total, sum)) fail.push(`total: 期望分项之和 ${sum} 实际 ${usage.cost.total}`);

if (fail.length > 0) {
	console.error(`FAIL(${label}): usage.cost 不符合 ×${multiplier}`);
	for (const line of fail) console.error(`  ${line}`);
	process.exit(1);
}

console.log(`PASS(${label}): usage.cost 恰为原价 ×${multiplier}，且 total 与分项自洽`);
NODE
}

test_it "expect: a matching rule halves the persisted usage.cost" <<'TEST'
  preset_home=$(make_preset_home)
  MOCK_LLM_COST="$MOCK_COST_JSON" tui_expect_test "pi-logger,pi-dynamic-pricing" '
    send "hi\r"
    expect {
      -re {Mock LLM is ready\.} { }
      timeout { send_error "no mock reply\n"; exit 124 }
    }
    sleep 1
  ' 60 80 "" "$preset_home"
  rm -rf "$preset_home"

  session_file=$(find "$TUI_TEST_HOME/home/.pi/agent/sessions" -name '*.jsonl' -type f 2>/dev/null | head -1)
  [[ -n "$session_file" ]] || {
    echo "FAIL: session file not found under $TUI_TEST_HOME/home/.pi/agent/sessions"
    exit 1
  }
  assert_cost "$session_file" 0.5 "rule-hit" || exit 1

  # 日志落点由 pi-logger 决定（HOME 相对），这里不赌路径：沙箱内全局找一份
  log_file=$(find "$TUI_TEST_HOME" -name 'pi-dynamic-pricing_*.log' 2>/dev/null | head -1)
  [[ -n "$log_file" ]] || {
    echo "FAIL: pi-logger 未产出 pi-dynamic-pricing 日志"
    exit 1
  }
  grep -q 'rule=e2e-half' "$log_file" || {
    echo "FAIL: 日志里没有 rule=e2e-half"
    tail -5 "$log_file"
    exit 1
  }
  grep -q 'factor=0.5' "$log_file" || {
    echo "FAIL: 日志里没有 factor=0.5"
    tail -5 "$log_file"
    exit 1
  }

  tui_cleanup
TEST

test_it "expect: PI_DYNAMIC_PRICING=off leaves the price untouched" <<'TEST'
  preset_home=$(make_preset_home)
  PI_DYNAMIC_PRICING=off MOCK_LLM_COST="$MOCK_COST_JSON" tui_expect_test "pi-logger,pi-dynamic-pricing" '
    send "hi\r"
    expect {
      -re {Mock LLM is ready\.} { }
      timeout { send_error "no mock reply\n"; exit 124 }
    }
    sleep 1
  ' 60 80 "" "$preset_home"
  rm -rf "$preset_home"

  session_file=$(find "$TUI_TEST_HOME/home/.pi/agent/sessions" -name '*.jsonl' -type f 2>/dev/null | head -1)
  [[ -n "$session_file" ]] || {
    echo "FAIL: session file not found under $TUI_TEST_HOME/home/.pi/agent/sessions"
    exit 1
  }
  assert_cost "$session_file" 1 "switched-off" || exit 1

  # 日志落点由 pi-logger 决定（HOME 相对），这里不赌路径：沙箱内全局找一份
  log_file=$(find "$TUI_TEST_HOME" -name 'pi-dynamic-pricing_*.log' 2>/dev/null | head -1)
  if [[ -n "$log_file" ]] && grep -q 'rule=' "$log_file"; then
    echo "FAIL: 开关关闭时仍落了判定日志"
    tail -5 "$log_file"
    exit 1
  fi

  tui_cleanup
TEST

test_it "expect: a config with no matching rule prices at full and logs no rule=" <<'TEST'
  # C7 的第二半：**判定过但未命中**（不是开关关闭）→ 不落判定日志、原价落盘。
  # 与上面 "off" 用例的关键差别：off 在 enabled() 处就 return，走不到判定；
  # 少了这条，「未命中却开始落日志」的回归在真实 pi 环境里没有任何覆盖。
  preset_home=$(make_preset_home '[{ "id": "e2e-nomatch", "kind": "always", "match": { "model": "no-such-model" }, "factor": 0.5 }]')
  MOCK_LLM_COST="$MOCK_COST_JSON" tui_expect_test "pi-logger,pi-dynamic-pricing" '
    send "hi\r"
    expect {
      -re {Mock LLM is ready\.} { }
      timeout { send_error "no mock reply\n"; exit 124 }
    }
    sleep 1
    # 面板计数证明「插件判定过这条消息、判成未命中」——只看日志为空无法区分
    # 「未命中不落盘」与「插件根本没跑」。
    send "/pricing\r"
    wait_for {改写 0 / 未命中 [1-9]}
    sleep 1
    send "\033"
    sleep 1
  ' 60 80 "" "$preset_home"
  rm -rf "$preset_home"

  session_file=$(find "$TUI_TEST_HOME/home/.pi/agent/sessions" -name '*.jsonl' -type f 2>/dev/null | head -1)
  [[ -n "$session_file" ]] || {
    echo "FAIL: session file not found under $TUI_TEST_HOME/home/.pi/agent/sessions"
    exit 1
  }
  assert_cost "$session_file" 1 "no-match" || exit 1

  log_file=$(find "$TUI_TEST_HOME" -name 'pi-dynamic-pricing_*.log' 2>/dev/null | head -1)
  if [[ -n "$log_file" ]] && grep -q 'rule=' "$log_file"; then
    echo "FAIL: 未命中（无规则可命中）也落了判定日志"
    tail -5 "$log_file"
    exit 1
  fi

  tui_cleanup
TEST
