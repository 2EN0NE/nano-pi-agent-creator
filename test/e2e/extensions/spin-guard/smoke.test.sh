#!/usr/bin/env bash

test_describe "spin-guard extension"

test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,spin-guard" \
    --prompt "hi" \
    --expect-no-error || exit 1
  grep -hF '会话开始 | enabled=' "$PI_LOG_DIR"/spin-guard_*.log || exit 1
TEST