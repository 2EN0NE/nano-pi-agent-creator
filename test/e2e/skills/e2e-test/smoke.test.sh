#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# e2e-test 技能的端到端自举测试
# ──────────────────────────────────────────────────────────────────────────────

test_describe "e2e-test skill"

# ── 用例 1：技能目录结构正确 ──
test_it "skill directory has SKILL.md" <<'TEST'
  if find "$ROOT_DIR/skills" -name 'SKILL.md' -path '*/e2e-test/SKILL.md' | grep -q .; then
    exit 0
  else
    echo "SKILL.md not found for e2e-test skill (looked in skills/*/e2e-test/)"
    exit 1
  fi
TEST

# ── 用例 2：run-e2e.sh 可执行 ──
test_it "run-e2e.sh is executable" <<'TEST'
  if [[ -x "$ROOT_DIR/test/e2e/scripts/run-e2e.sh" ]]; then
    exit 0
  else
    echo "run-e2e.sh is not executable"
    exit 1
  fi
TEST

# ── 用例 3：测试目录结构完整 ──
test_it "test infrastructure directories exist" <<'TEST'
  missing=""
  [[ -d "$ROOT_DIR/test/e2e/extensions" ]] || missing="$missing test/e2e/extensions"
  [[ -d "$ROOT_DIR/test/e2e/skills" ]]     || missing="$missing test/e2e/skills"
  [[ -d "$ROOT_DIR/test/e2e/scripts" ]]    || missing="$missing test/e2e/scripts"
  [[ -d "$ROOT_DIR/test/results" ]]        || missing="$missing test/results"
  if [[ -n "$missing" ]]; then
    echo "Missing directories:$missing"
    exit 1
  fi
  exit 0
TEST

# ── 用例 4：run-e2e.sh --help 输出帮助 ──
test_it "run-e2e.sh --help prints usage" <<'TEST'
  output=$(bash "$ROOT_DIR/test/e2e/scripts/run-e2e.sh" --help 2>&1 || true)
  if echo "$output" | grep -q "Usage"; then
    exit 0
  else
    echo "Expected 'Usage' in --help output"
    echo "Got: $output"
    exit 1
  fi
TEST

# ── 用例 5：AGENTS.md 引用了 e2e-test skill（需 AI 衡量） ──
test_it "AGENTS.md 引用 e2e-test 技能与 test/ 目录" <<'TEST'
  # 纯文件断言：不要靠模型「把 AGENTS.md 读出来」再人工看（既慢又不可复算）
  local agents="$ROOT_DIR/AGENTS.md"
  if [[ ! -f "$agents" ]]; then
    echo "FAIL: 缺少 AGENTS.md"; exit 1
  fi
  # 技能源在 `.pi/skills/`（**gitignored**，不进仓），所以不能断言仓内存在该路径：
  # 断言「AGENTS.md 点名了 e2e-test 技能」，路径形态不锁死（`.pi/skills/...` 或裸名都算）。
  if ! grep -qE "(\.pi/)?skills/e2e-test/SKILL\.md|技能 \`e2e-test\`" "$agents"; then
    echo "FAIL: AGENTS.md 未引用 e2e-test 技能"; exit 1
  fi
  if ! grep -q "test/" "$agents"; then
    echo "FAIL: AGENTS.md 未引用 test/ 测试目录"; exit 1
  fi
  if ! grep -q "test/vitest" "$agents" || ! grep -q "test/e2e" "$agents"; then
    echo "FAIL: AGENTS.md 未区分 vitest / e2e 两层测试"; exit 1
  fi
  echo "PASS: AGENTS.md 引用了 e2e-test 技能与两层测试目录"
  exit 0
TEST
