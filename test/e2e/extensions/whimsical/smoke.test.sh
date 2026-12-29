#!/usr/bin/env bash
#
# whimsical e2e —— 只验证一件事：working 行的字**跟着真实事件走**。
#
# 断言全部落在 pi-logger 的结构化日志（`whimsical:phase`），不依赖屏幕文本：
# working 行是 streaming 期间 editor 边框内的单行 loader，在 `-p` 下既不稳也可被截断，
# 拿它做断言必然 flaky。
#
# 决策契约：docs/adr/0114-whimsical-event-driven-phases.md

test_describe "whimsical extension"

# 日志里取某相第一次出现的行号（0 = 没出现）。用 awk 而非 grep|head，
# 避开 GNU grep 下管道被 SIGPIPE 打断导致整例判死。
phase_line() {
	local logfile="$1" phase="$2"
	awk -v pat="whimsical:phase phase=${phase}" 'index($0, pat) { print NR; exit }' "$logfile"
}

# 取包含某段文本的日志文件路径
find_log_with() {
	local log_dir="$1" needle="$2"
	grep -rl "$needle" "$log_dir" 2>/dev/null | head -1
}

test_it "相序列跟着事件走：digest 在 tool.bash 之前，且对象是动词" <<'TEST'
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"bash","args":{"command":"echo whimsical-probe"}},{"text":"done"}]'
  run_pi_and_check \
    --extensions "pi-logger,whimsical" \
    --prompt "hi" \
    --expect-no-error
  unset MOCK_LLM_TOOL_SCRIPT

  LOG_DIR="$PI_LOG_DIR"
  logfile=$(find_log_with "$LOG_DIR" "whimsical:phase")
  if [[ -z "$logfile" ]]; then
    echo "FAIL: 日志里没有任何 whimsical:phase 条目（扩展没跑起来或没切相）"
    find "$LOG_DIR" -type f 2>/dev/null | head -5
    exit 1
  fi

  digest=$(phase_line "$logfile" "digest")
  tool=$(phase_line "$logfile" "tool.bash")

  if [[ -z "$digest" ]]; then
    echo "FAIL: 没有 digest 相（turn_start 没有驱动出「刚收到问题」）"
    grep -c "whimsical:" "$logfile" || true
    exit 1
  fi
  if [[ -z "$tool" ]]; then
    echo "FAIL: 没有 tool.bash 相（bash 工具调用没有驱动出「动手」）"
    grep "whimsical:phase" "$logfile" | head -10 || true
    exit 1
  fi
  if (( digest >= tool )); then
    echo "FAIL: 相序颠倒——digest 在第 $digest 行、tool.bash 在第 $tool 行"
    exit 1
  fi

  # 对象必须是动词（echo），不能是整条命令
  if ! grep -q "phase=tool.bash obj=echo" "$logfile"; then
    echo "FAIL: tool.bash 的对象不是动词 echo"
    grep "phase=tool.bash" "$logfile" | head -3 || true
    exit 1
  fi
  if grep -q "whimsical-probe" "$logfile"; then
    echo "FAIL: 命令参数泄漏进了日志/文案（对象只允许动词 / 动词 + 形状受限的子命令词）"
    exit 1
  fi

  exit 0
TEST

test_it "每个 turn 都从 digest 起跑（相不跨轮残留）" <<'TEST'
  # 一次 assistant 消息 = 一个 turn；三次 bash 落在三个 turn 里。
  # 这条锁的是 turn_start 必须重新把相拉回「刚收到问题」——
  # 否则上一轮的「动手」会残留到下一轮开头。
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"bash","args":{"command":"echo one"}},{"tool":"bash","args":{"command":"echo two"}},{"tool":"bash","args":{"command":"echo three"}},{"text":"done"}]'
  run_pi_and_check \
    --extensions "pi-logger,whimsical" \
    --prompt "hi" \
    --expect-no-error
  unset MOCK_LLM_TOOL_SCRIPT

  LOG_DIR="$PI_LOG_DIR"
  logfile=$(find_log_with "$LOG_DIR" "whimsical:phase")
  if [[ -z "$logfile" ]]; then
    echo "FAIL: 日志里没有任何 whimsical:phase 条目"
    exit 1
  fi

  digest_count=$(grep -c "phase=digest" "$logfile" || true)
  tool_count=$(grep -c "phase=tool.bash" "$logfile" || true)

  if [[ "${tool_count:-0}" -lt 3 ]]; then
    echo "FAIL: 期望 3 次 tool.bash，实际 ${tool_count:-0} 次（工具调用没驱动出相机）"
    grep "whimsical:phase" "$logfile" | head -10 || true
    exit 1
  fi
  if [[ "${digest_count:-0}" -lt 3 ]]; then
    echo "FAIL: 期望每轮各有 1 次 digest（共 ≥3），实际 ${digest_count:-0} 次——上一轮的相残留了"
    grep "whimsical:phase" "$logfile" | head -10 || true
    exit 1
  fi

  # 每一轮的 turn 序号必须递增，证明 turn 真的在用真实轮次而不是写死 1
  if ! grep -q "turn=3" "$logfile"; then
    echo "FAIL: turn 序号没有随轮次递增"
    grep "whimsical:phase" "$logfile" | head -10 || true
    exit 1
  fi

  exit 0
TEST

test_it "工具失败切 failed 相并带工具名" <<'TEST'
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"bash","args":{"command":"exit 7"}},{"text":"done"}]'
  run_pi_and_check \
    --extensions "pi-logger,whimsical" \
    --prompt "hi" \
    --expect-no-error
  unset MOCK_LLM_TOOL_SCRIPT

  LOG_DIR="$PI_LOG_DIR"
  logfile=$(find_log_with "$LOG_DIR" "whimsical:phase")
  if [[ -z "$logfile" ]]; then
    echo "FAIL: 日志里没有任何 whimsical:phase 条目"
    exit 1
  fi

  if ! grep -q "phase=failed obj=bash" "$logfile"; then
    echo "FAIL: 没有 failed 相（isError 没有驱动出岔子文案）"
    grep "whimsical:phase" "$logfile" | head -10 || true
    exit 1
  fi

  exit 0
TEST
test_it "cd 前缀不再占掉命令对象（ADR-0154 D1）" <<'TEST'
  # 大模型跑 bash 时常见 `cd <dir> && <真正的命令>`。旧口径（ADR-0114 D2 原文）取的是
  # 命令首 token，于是对象恒为 `cd`——一整轮里最没信息量的词占掉唯一信息位。
  export MOCK_LLM_TOOL_SCRIPT='[{"tool":"bash","args":{"command":"cd . && echo whimsical-probe"}},{"text":"done"}]'
  run_pi_and_check \
    --extensions "pi-logger,whimsical" \
    --prompt "hi" \
    --expect-no-error
  unset MOCK_LLM_TOOL_SCRIPT

  LOG_DIR="$PI_LOG_DIR"
  logfile=$(find_log_with "$LOG_DIR" "whimsical:phase")
  if [[ -z "$logfile" ]]; then
    echo "FAIL: 日志里没有任何 whimsical:phase 条目"
    find "$LOG_DIR" -type f 2>/dev/null | head -5
    exit 1
  fi

  # 对象必须是「真正做事」的动词，不是被整段跳过的 cd 段
  if ! grep -q "phase=tool.bash obj=echo" "$logfile"; then
    echo "FAIL: cd 前缀之后没有取到真正的动词（对象应为 echo）"
    grep "phase=tool.bash" "$logfile" | head -3 || true
    exit 1
  fi
  if grep -qE "phase=tool\.bash obj=cd( |$)" "$logfile"; then
    echo "FAIL: 命令对象退回了 cd 段（ADR-0154 D1 要求整段跳过）"
    grep "phase=tool.bash" "$logfile" | head -3 || true
    exit 1
  fi
  # 形状白名单断言（ADR-0154 D1/D2）：`obj=` 只允许 `-`（无对象）、动词、或「动词 + 子命令词」，
  # 两段都必须是小写短标识符。注意短的小写参数**可以**位于子命令位（`npm test` / `rg foo`
  # 都是这形态，ADR-0154 D2 的「不出现参数原文」按此口径读），所以这里判的是形状。
  bad_obj=$(sed -n 's/.*phase=tool\.bash obj=\(.*\) rendered=.*/\1/p' "$logfile" \
    | grep -vE '^(-|[a-z][a-z0-9-]*( [a-z][a-z0-9-]*)?)$' | head -3)
  if [[ -n "$bad_obj" ]]; then
    echo "FAIL: obj= 出现形状白名单之外的 token（大写 / = / 斜杠 / 引号 / 连字符开头都算）：$bad_obj"
    exit 1
  fi

  # 探针词 15 字符 > 子命令词上限（12），因此必须被子命令词宽度规则丢掉。
  # 这条**不**证明「参数永不进日志」——`echo abc` 的 `abc` 位于子命令位时是会显示的。
  if grep -q "whimsical-probe" "$logfile"; then
    echo "FAIL: 超宽的子命令词没被丢掉（SUBCOMMAND_MAX_WIDTH），参数原文进了日志"
    exit 1
  fi

  exit 0
TEST
