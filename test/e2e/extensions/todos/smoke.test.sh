#!/usr/bin/env bash
#
# smoke.test.sh — todos e2e tests
#
# 运行：
#   bash test/e2e/scripts/run-e2e.sh --ext todos
#

set -euo pipefail
ROOT_DIR="${ROOT_DIR:?must be set by test runner}"

test_describe "todos extension"

# ── 场景 1：基本加载 ────────────────────────────────

test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,todos" \
    --prompt "hi" \
    --save-output
  if compgen -G "${PI_LOG_DIR:-/dev/null}"/*.log >/dev/null 2>&1; then
    exit 0
  else
    echo "No log files found in ${PI_LOG_DIR:-<unset>}"
    exit 1
  fi
TEST

test_it "extension logs captured by pi-logger" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,todos" \
    --prompt "hi" \
    --save-output
  if compgen -G "${PI_LOG_DIR:-/dev/null}"/*.log >/dev/null 2>&1; then
    exit 0
  else
    echo "No log files found in ${PI_LOG_DIR:-<unset>}"
    exit 1
  fi
TEST


