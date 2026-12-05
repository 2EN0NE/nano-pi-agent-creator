#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# skills 扩展端到端测试
# 验证 pi-logger 集成是否正常工作，日志是否按预期输出
#
# 沙箱扩展名必须是 `preset`：`/skills` 由 preset 的子模块注册，而
# `extensions/meta/preset/skills.ts` 现在 import 同目录的 `./command-help.js`。
# 只拷这一个文件会得到 `Cannot find module './command-help.js'`（扩展根本没加载，
# 断言随之变红）。与 `test/e2e/extensions/tools/smoke.test.sh` 同口径。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "skills extension (logging)"

# ── 用例 1：加载无报错 ──
test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,preset" \
    --prompt "hi" \
    --expect-no-error
TEST

# ── 用例 2：skills 日志器在 session_start 输出启动日志 ──
# 注：工厂函数顶层的 "Skills extension loaded" 早于 pi-logger appender 初始化（session_start），
#     事件无人监听而丢失，故断言改为 session_start 时可靠写入的 "Skills: session started"。
test_it "logs 'Skills: session started' on startup" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,preset" \
    --prompt "hi" \
    --save-output
  # 检查 skills 日志文件是否包含启动消息
  if ls "$PI_LOG_DIR"/skills_*.log &>/dev/null; then
    if grep -q "Skills: session started" "$PI_LOG_DIR"/skills_*.log; then
      exit 0
    else
      echo "Expected 'Skills: session started' in skills log"
      cat "$PI_LOG_DIR"/skills_*.log
      exit 1
    fi
  else
    echo "No skills log file found in $PI_LOG_DIR"
    ls -la "$PI_LOG_DIR"/ 2>/dev/null || echo "  (no log dir)"
    exit 1
  fi
TEST

# 说明：`Skills: initialized, N skills enabled` / `/skills` 面板这类**需要一次真实回合与 TUI**
# 的行为，已由 test/e2e/extensions/skills/tui-expect.smoke.test.sh 的「面板渲染 + 开关 + 落日志」
# 用例硬断言（那里预置了 demo-skill，enabled 计数与 `Skills: enabled/disabled <name>` 都可复算）。
# 原来的「print 模式下 /skills 响应」用例没有可观测产物（notify 在 -p 下不进 stdout），已删除。

# ── 用例 4：日志不包含 ERROR ──
test_it "no ERROR in skills log" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,preset" \
    --prompt "hi" \
    --save-output

  # 日志文件必须存在：不存在就"没有 ERROR"是假绿
  local skills_log=$(ls "$PI_LOG_DIR"/skills_*.log 2>/dev/null | head -1)
  if [[ -z "$skills_log" ]]; then
    echo "FAIL: 未生成 skills 日志（${PI_LOG_DIR}）"; ls -la "$PI_LOG_DIR" 2>/dev/null; exit 1
  fi
  if grep -q "ERROR" "$skills_log"; then
    echo "FAIL: skills 日志出现 ERROR"
    grep "ERROR" "$skills_log" | head -5
    exit 1
  fi
  echo "PASS: skills 日志无 ERROR（${skills_log}）"
  exit 0
TEST
