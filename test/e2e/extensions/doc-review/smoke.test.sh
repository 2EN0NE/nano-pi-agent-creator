#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# doc-review — 加载冒烟
#
# 断言口径（不看「没崩就行」）：
#   1. 扩展在真实 pi 进程里加载，且输出里没有 "Failed to load extension"；
#   2. 类型注册表与 prompt.md 分节齐全（缺分节会在加载期 throw → 上一条即红）；
#   3. 未在评审分支时 `/end-doc-review` 只提示、不抛错。
#   真正的交互链路（类型选择 / 分块策略 / 报告）由 tui-expect 用例覆盖。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "doc-review extension"

test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,doc-review" \
    --prompt "hi" \
    --expect-no-error
TEST

test_it "/end-doc-review outside a review branch only notifies" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,doc-review" \
    --prompt "/end-doc-review" \
    --expect-no-error
TEST
