#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# review 扩展端到端测试
#
# 此处只验证扩展加载。方案选择、提示词和循环交接由同目录的
# tui-expect.smoke.test.sh 驱动真实命令验证，不把 mock LLM 回复当作交互证据。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "review extension"

# ── 用例 1：加载无报错 ──
test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,review" \
    --prompt "hi" \
    --expect-no-error
TEST
