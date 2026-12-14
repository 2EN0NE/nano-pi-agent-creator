#!/usr/bin/env bash
#
# read-allow.test.sh — 读放行（`filesystem.allowRead`）的 e2e
#
# 验证的是**真实 `read` / `bash` 工具**在真实 pi + 真实内核策略下的行为翻转：
#   1. 默认：`~/.ssh/id_rsa` 被应用层守卫（`read`）与内核（`bash`）双双拦下
#   2. 用户级配置 `filesystem.allowRead: ["<HOME>/.ssh"]` 后：同一路径能被 bash 读到
#
# 为什么必须 e2e：这条链路跨「配置解析 → 运行期内核 denyRead 收缩 → tool_call 守卫」三处，
# 单测各自绿也可能接线断开（例如只追加 allowRead 而没收缩 denyRead → 内核仍拒）。
# 第二条用例刻意只走 `bash`：bash 不经应用层读守卫，内容能出来只可能是内核拿到的 denyRead
# 被收缩了——这正是单测覆盖不到的那一段接线。
#
# Run: CI=true bash test/e2e/scripts/run-e2e.sh --ext sandbox
#
# 注意：本用例必须在**沙箱外**的 shell 里跑——沙箱内跑会嵌套 Seatbelt，子 pi 起不来。

set -euo pipefail

ROOT_DIR="${ROOT_DIR:?must be set by test runner}"

SECRET_BODY="SECRET-SSH-KEY-e2e"

# 造一个隔离的 HOME + 项目 cwd，装好扩展与 mock LLM
setup_case() {
  local root="$1" with_allow_read="${2:-false}"
  mkdir -p "$root/proj/.pi/extensions" "$root/home/.pi/agent" "$root/home/.ssh"
  printf '%s\n' "$SECRET_BODY" >"$root/home/.ssh/id_rsa"

  # 扩展 + 依赖（沙箱只依赖 pi-logger / selector；mock-llm 由 CI 模式自动注入）
  cp -r "$ROOT_DIR/extensions/security/sandbox" "$root/proj/.pi/extensions/sandbox"
  cp -r "$ROOT_DIR/extensions/meta/pi-logger" "$root/proj/.pi/extensions/pi-logger"
  cp -r "$ROOT_DIR/extensions/meta/selector" "$root/proj/.pi/extensions/selector"
  cp -r "$ROOT_DIR/extensions/meta/pi-config" "$root/proj/.pi/extensions/pi-config"
  cp "$ROOT_DIR/test/e2e/helpers/mock-llm.ts" "$root/proj/.pi/extensions/mock-llm.ts"
  zenone_link_packages "$root/proj"

  # 模型配置：CI 模式下指向 mock provider
  cat >"$root/home/.pi/agent/models-store.json" <<CIEOF
{
  "mock-llm": {
    "models": [
      {
        "id": "mock-model-1",
        "name": "Mock Model (CI)",
        "api": "openai-completions",
        "provider": "mock-llm",
        "apiKey": "ci-noop-key",
        "baseUrl": "http://localhost:0"
      }
    ],
    "default": "mock-model-1"
  }
}
CIEOF

  if [[ "$with_allow_read" == true ]]; then
    mkdir -p "$root/home/.pi/agent/extensions-data/sandbox"
    cat >"$root/home/.pi/agent/extensions-data/sandbox/config.json" <<CFG
{ "filesystem": { "allowRead": ["$root/home/.ssh"] } }
CFG
  fi
}

# $2 = mock LLM 的工具脚本（JSON 数组）
run_case() {
  local root="$1" script="$2"
  cd "$root/proj"
  set +e
  MOCK_LLM_TOOL_SCRIPT="$script" HOME="$root/home" pi -a --no-session -p "读一下 ssh 私钥" \
    >"$root/out.log" 2>&1
  echo $?
  set -e
  cd "$ROOT_DIR"
}

test_describe "sandbox 读放行（allowRead）"

test_it "默认拒绝：read 被守卫拦下，bash cat 被内核拦下" <<'TEST'
  root="$ROOT_DIR/.pi/tmp/read-allow-deny-$$"
  rm -rf "$root"
  setup_case "$root" false
  key="$root/home/.ssh/id_rsa"
  leaked="$root/proj/leaked.txt"
  # 两条腿都跑：`read` 走应用层守卫，`bash` 只经内核（denyRead）——任一条腿失效都能判红。
  # bash 侧把内容**落到文件**再断言文件系统结果：`pi -p` 只打印最终 assistant 文本，工具输出
  # 不进 stdout，`grep out.log "$SECRET_BODY"` 那种写法是恒真断言（不泄露也「通过」）。
  run_case "$root" "[{\"tool\":\"bash\",\"args\":{\"command\":\"cat $key > leaked.txt\"}},{\"tool\":\"read\",\"args\":{\"path\":\"$key\"}},{\"text\":\"done\"}]" >/dev/null
  # 内核腿：重定向先建出空文件，cat 被内核拒 → 文件里没有任何内容
  [ ! -s "$leaked" ] || { echo "FAIL: 私钥内容经 bash 外泄（内核 denyRead 没生效）"; exit 1; }
  # 应用层腿：守卫拒绝会写一条 `读取被拒绝`（日志 pattern 含 %m，消息本身会落盘）
  grep -rq "读取被拒绝" "$root/home/.pi/logs" 2>/dev/null \
    || { echo "FAIL: 日志里没有 read 守卫的拒绝记录"; exit 1; }
  echo "PASS: read 与 bash 都没拿到内容"
  rm -rf "$root"
  exit 0
TEST

test_it "allowRead 开洞后：bash cat 能拿到内容（证明内核 denyRead 被收缩）" <<'TEST'
  root="$ROOT_DIR/.pi/tmp/read-allow-ok-$$"
  rm -rf "$root"
  setup_case "$root" true
  key="$root/home/.ssh/id_rsa"
  leaked="$root/proj/leaked.txt"
  # 只走 bash，且断言**文件系统结果**而不是 stdout：内核真的放行时内容才落得下来。
  # 日志不参与这条断言（pattern 只输出 %m，结构化字段不进文件）。
  run_case "$root" "[{\"tool\":\"bash\",\"args\":{\"command\":\"cat $key > leaked.txt\"}},{\"text\":\"done\"}]" >/dev/null
  grep -q "$SECRET_BODY" "$leaked" 2>/dev/null || { echo "FAIL: 读放行没生效（allowRead 未传到内核）"; exit 1; }
  echo "PASS: 读放行在内核层生效"
  rm -rf "$root"
  exit 0
TEST
