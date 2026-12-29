#!/usr/bin/env bash

test_describe "sandbox extension"

test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,selector,sandbox" \
    --prompt "hi" \
    --save-output
  exit 0
TEST

# 沙箱的可观测面只有日志（README「可观测性」把 `~/.pi/logs/sandbox_*.log` 列为唯一诊断入口），
# 所以这条映射必须有一条 e2e 兜住：日志系统断了，`/sandbox` 之外的排障路径就全瞎了。
test_it "extension logs captured by pi-logger" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,selector,sandbox" \
    --prompt "hi" \
    --save-output
  if compgen -G "${PI_LOG_DIR:-/dev/null}"/*.log >/dev/null 2>&1; then
    exit 0
  else
    echo "No log files found in ${PI_LOG_DIR:-<unset>}"
    exit 1
  fi
TEST
