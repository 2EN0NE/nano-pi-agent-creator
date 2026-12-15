#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# sync-to-local-pi 端到端测试
# ──────────────────────────────────────────────────────────────────────────────

test_describe "sync-to-local-pi tool"

# ══════════════════════════════════════════════════════════════════════════════
# 辅助函数
# ══════════════════════════════════════════════════════════════════════════════

SYNC_SCRIPT="$ROOT_DIR/scripts/sync-to-local-pi.ts"

# 默认布局已切 package（.pi 下自包含包 + catalog.json）。本模块验的是**平铺**语义
# （inline 直投 extensions/*.ts、--purge、prune、日志行格式），所以统一从这一入口
# 显式钉住 flat；要验包布局请另开用例并显式传 --layout package。
sync_flat() { npx tsx "$SYNC_SCRIPT" --layout flat "$@"; }

# 清理测试目录
clean_test_dir() {
  rm -rf "$ROOT_DIR/.pi/test"
}

# ══════════════════════════════════════════════════════════════════════════════
# 用例
# ══════════════════════════════════════════════════════════════════════════════

# ── 用例 1：--help 输出包含两种模式说明 ──
test_it "--help shows both profile and inline modes" <<'TEST'
  output=$(sync_flat --help 2>&1)
  [[ "$output" == *"Profile mode"* ]] || { echo "Missing 'Profile mode'"; exit 1; }
  [[ "$output" == *"Inline mode"* ]] || { echo "Missing 'Inline mode'"; exit 1; }
  [[ "$output" == *"--ext"* ]] || { echo "Missing '--ext'"; exit 1; }
  [[ "$output" == *"--target"* ]] || { echo "Missing '--target'"; exit 1; }
TEST

# ── 用例 2：dry-run 内联模式同步单个扩展 ──
test_it "dry-run inline mode syncs pi-logger extension" <<'TEST'
  clean_test_dir
  output=$(sync_flat --dry-run --ext pi-logger --target ./.pi/test 2>&1)
  [[ "$output" == *"DRY RUN"* ]] || { echo "Missing dry run indicator"; exit 1; }
  [[ "$output" == *"pi-logger"* ]] || { echo "Missing pi-logger in output"; exit 1; }
  # dry-run 不应创建文件
  [[ -d "$ROOT_DIR/.pi/test" ]] && { echo "Dry run created files"; exit 1; }
  echo "Verified: dry-run did not write files"
TEST

# ── 用例 3：内联模式实际同步扩展到 .pi/test ──
test_it "inline mode actually syncs extension to .pi/test" <<'TEST'
  clean_test_dir
  sync_flat --ext pi-logger --target ./.pi/test 2>&1
  # pi-logger 是目录扩展（有 index.ts）
  [[ -f "$ROOT_DIR/.pi/test/extensions/pi-logger/index.ts" ]] || { echo "pi-logger/index.ts not found"; exit 1; }
  [[ -f "$ROOT_DIR/.pi/test/extensions/pi-logger/package.json" ]] || { echo "pi-logger/package.json not found"; exit 1; }
  echo "Verified: pi-logger synced correctly"
  clean_test_dir
TEST

# ── 用例 4：内联模式同步目录包装的扩展 ──
test_it "inline mode syncs a directory-wrapped extension" <<'TEST'
  clean_test_dir
  sync_flat --ext quit --target ./.pi/test 2>&1
  [[ -f "$ROOT_DIR/.pi/test/extensions/quit/index.ts" ]] || { echo "quit/index.ts not found"; exit 1; }
  echo "Verified: quit/index.ts synced correctly"
  clean_test_dir
TEST

# ── 用例 5：内联模式同步主题 ──
test_it "inline mode syncs theme" <<'TEST'
  clean_test_dir
  sync_flat --theme nightowl --target ./.pi/test 2>&1
  [[ -f "$ROOT_DIR/.pi/test/themes/nightowl.json" ]] || { echo "nightowl.json not found"; exit 1; }
  echo "Verified: nightowl.json synced correctly"
  clean_test_dir
TEST

# ── 用例 6：Profile 模式同步（project dry-run） ──
test_it "profile mode project dry-run lists resources" <<'TEST'
  # 不再依赖仓库自身 .pi：它已迁成包布局，flat 预检会（正确地）拒绝。用隔离 target 验列表面。
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/home"
  export HOME="$tmp/home"
  cfg="$tmp/profiles.yaml"
  cat >"$cfg" <<YAML
profiles:
  project:
    target: '$tmp/.pi'
    extensions: ['*']
    skills: ['*']
    themes: ['*']
YAML
  output=$(npx tsx "$SYNC_SCRIPT" --layout flat --config "$cfg" --profile project --dry-run 2>&1)
  [[ "$output" == *"extensions/"* ]] || { echo "Missing extensions listing: $output"; exit 1; }
  [[ "$output" == *"skills/"* ]] || { echo "Missing skills listing"; exit 1; }
  [[ "$output" == *"themes/"* ]] || { echo "Missing themes listing"; exit 1; }
TEST

# ── 用例 7：内联模式多资源同步 ──
test_it "inline mode syncs multiple extensions" <<'TEST'
  clean_test_dir
  sync_flat --ext pi-logger --ext quit --theme nightowl --target ./.pi/test 2>&1
  [[ -d "$ROOT_DIR/.pi/test/extensions/pi-logger" ]] || { echo "pi-logger missing"; exit 1; }
  [[ -f "$ROOT_DIR/.pi/test/extensions/quit/index.ts" ]] || { echo "quit/index.ts missing"; exit 1; }
  [[ -f "$ROOT_DIR/.pi/test/themes/nightowl.json" ]] || { echo "nightowl.json missing"; exit 1; }
  echo "Verified: all 3 resources synced"
  clean_test_dir
TEST

# ── 用例 8：内联模式 missing --target 应报错 ──
test_it "inline mode without --target reports error" <<'TEST'
  output=$(sync_flat --dry-run --ext pi-logger 2>&1)
  [[ "$output" == *"Error:"* && "$output" == *"--target"* ]] || { echo "Missing --target error"; exit 1; }
TEST

# ── 用例 9：内联模式 missing resource args 应报错 ──
test_it "inline mode without --ext/--skill/--theme/--prompt reports error" <<'TEST'
  output=$(sync_flat --dry-run --target ./.pi/test 2>&1)
  [[ "$output" == *"Error:"* ]] || { echo "Missing error for empty resources"; exit 1; }
TEST

# ── 用例 10：日志文件生成 ──
test_it "sync generates log file" <<'TEST'
  clean_test_dir
  sync_flat --ext pi-logger --target ./.pi/test 2>&1
  [[ -f "$ROOT_DIR/scripts/sync-to-local-pi.log" ]] || { echo "Log file not found"; exit 1; }
  # 日志必须带「动作标记 + 目标路径」，这是排查"同步到底做了什么"的唯一依据。
  # 标记只有三种：`[NEW]`（目标不存在）/`[UPDATE]`（源更新）/`SKIP`（不写日志）。
  # 注意别写成 `[UPDATED]`/`[SKIPPED]`——它们在本仓库 **不存在**（scripts/sync-to-local-pi.ts 的 SyncAction）。
  if ! grep -qE '\[NEW\] extensions:pi-logger → ' "$ROOT_DIR/scripts/sync-to-local-pi.log"; then
    echo "FAIL: 首次同步日志缺 [NEW] extensions:pi-logger → <目标路径> 记录"
    grep "pi-logger" "$ROOT_DIR/scripts/sync-to-local-pi.log" | tail -5
    exit 1
  fi
  # 行首必须带 ISO 时间戳（YYYY-MM-DDTHH:MM:SS），否则无法做时间线归因
  if ! grep -qE '^\[[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}' "$ROOT_DIR/scripts/sync-to-local-pi.log"; then
    echo "FAIL: 日志行缺 ISO 时间戳"
    head -3 "$ROOT_DIR/scripts/sync-to-local-pi.log"
    exit 1
  fi
  # update 路径（目标已存在且更旧 → [UPDATE]，不是 [NEW]）：把目标 mtime 调旧，
  # 触发 needsUpdate() 的 `srcMtime > tgtMtime` 分支。
  find .pi/test/extensions/pi-logger -exec touch -t 200001010000 {} +
  local before
  before=$(wc -l <"$ROOT_DIR/scripts/sync-to-local-pi.log")
  sync_flat --ext pi-logger --target ./.pi/test 2>&1
  if ! tail -n +$((before + 1)) "$ROOT_DIR/scripts/sync-to-local-pi.log" | grep -qE '\[UPDATE\] extensions:pi-logger → '; then
    echo "FAIL: 目标已存在且更旧时未记录 [UPDATE] extensions:pi-logger → <目标路径>"
    tail -n +$((before + 1)) "$ROOT_DIR/scripts/sync-to-local-pi.log" | grep "pi-logger" | tail -5
    exit 1
  fi
  echo "PASS: 日志含 [NEW]/[UPDATE] 动作标记、目标路径与 ISO 时间戳"
  clean_test_dir
  exit 0
TEST

# ── 用例 11：profile 模式 --all 列出所有 profile ──
test_it "profile mode --all lists all profiles" <<'TEST'
  # 同上：真实 profile 的 target 都已迁成包布局，--all 的列表语义用隔离配置验。
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/home"
  export HOME="$tmp/home"
  cfg="$tmp/profiles.yaml"
  cat >"$cfg" <<YAML
profiles:
  user-install:
    target: '$tmp/agent'
    extensions: ['pi-logger']
  project:
    target: '$tmp/.pi'
    extensions: ['quit']
YAML
  output=$(npx tsx "$SYNC_SCRIPT" --layout flat --config "$cfg" --all --dry-run 2>&1)
  [[ "$output" == *"ALL ("* ]] || { echo "Missing ALL indicator: $output"; exit 1; }
  [[ "$output" == *"user-install"* ]] || { echo "Missing user-install"; exit 1; }
  [[ "$output" == *"project"* ]] || { echo "Missing project"; exit 1; }
TEST

# ── 用例 12：默认 Profile 为 full-project ──
test_it "default profile is user-install" <<'TEST'
  output=$(sync_flat --dry-run 2>&1)
  # 使用 bash 字符串匹配代替 echo|grep -q 管道，避免 pipefail 下 SIGPIPE 导致 141 退出码
  [[ "$output" == *"user-install"* ]] || { echo "Default profile not user-install"; exit 1; }
  [[ "$output" == *".pi/agent"* ]] || { echo "Default target not .pi/agent"; exit 1; }
TEST

# ── 用例 13：内联模式 --exclude 未对外暴露（需通过 profile 使用） ──
test_it "profile mode exclude excludes specified resource" <<'TEST'
  # 排除语义用隔离配置验（真实 profile 的 target 已迁成包布局）。
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/home"
  export HOME="$tmp/home"
  cfg="$tmp/profiles.yaml"
  cat >"$cfg" <<YAML
profiles:
  project:
    target: '$tmp/.pi'
    extensions: ['*']
    exclude:
      extensions: ['sandbox']
YAML
  output=$(npx tsx "$SYNC_SCRIPT" --layout flat --config "$cfg" --profile project --dry-run 2>&1)
  [[ "$output" == *"extensions/ ("* ]] || { echo "Missing extensions count: $output"; exit 1; }
  [[ "$output" == *"sandbox"* ]] && { echo "sandbox should be excluded"; exit 1; }
  echo "Verified: sandbox excluded"
TEST

# ── 用例 14：内嵌技能随扩展同步（ADR-0022） ──
test_it "inline syncs embedded skill declared via pi.skills" <<'TEST'
  clean_test_dir
  sync_flat --ext pi-logger --target ./.pi/test 2>&1
  # pi-logger 的 package.json 声明 pi.skills: ["./skills"]，其下 skills/pi-logger/SKILL.md
  # 应随扩展一起同步到目标 skills/ 目录，无需在 sync-profiles.yaml 中再列一遍
  [[ -f "$ROOT_DIR/.pi/test/skills/pi-logger/SKILL.md" ]] || { echo "pi-logger embedded skill not synced"; exit 1; }
  echo "Verified: embedded skill synced to target skills/"
  clean_test_dir
TEST

# ── 用例 14b：内嵌 prompt 随扩展同步（ADR-0164）＋包布局不平铺＋撞名 fail-fast ──
test_it "embedded prompts sync flat, stay inside package, and conflict fails fast" <<'TEST'
  tmp_root=$(mktemp -d)
  probe_a="$ROOT_DIR/extensions/auto/zz-prompt-probe-a"
  probe_b="$ROOT_DIR/extensions/auto/zz-prompt-probe-b"
  trap 'rm -rf "$tmp_root" "$probe_a" "$probe_b"' EXIT
  for p in "$probe_a" "$probe_b"; do
    mkdir -p "$p/prompts"
    printf '%s' '{"name":"@zenone/zz-prompt-probe","version":"1.0.0","pi":{"extensions":["./index.ts"],"prompts":["./prompts"],"skills":[]}}' > "$p/package.json"
    echo 'export default 1;' > "$p/index.ts"
    printf -- '---\ndescription: probe\n---\nbody\n' > "$p/prompts/zz-prompt-probe.md"
  done

  # ① flat 布局：声明的内嵌 prompt 装进目标 prompts/
  sync_flat --ext zz-prompt-probe-a --target "$tmp_root/flat" 2>&1
  [[ -f "$tmp_root/flat/prompts/zz-prompt-probe.md" ]] || { echo "embedded prompt not synced flat"; exit 1; }

  # ② 包布局（默认）：prompt 只随包落盘，不得再平铺到 <target>/prompts/（ADR-0164 D3）
  npx tsx "$SYNC_SCRIPT" --ext zz-prompt-probe-a --target "$tmp_root/pkg" 2>&1
  pkg_prompt=$(find "$tmp_root/pkg" -path '*/zz-prompt-probe-a/prompts/zz-prompt-probe.md' -print | head -1)
  [[ -n "$pkg_prompt" ]] || { echo "prompt missing inside package dir"; exit 1; }
  [[ ! -e "$tmp_root/pkg/prompts" ]] || { echo "embedded prompt duplicated to <target>/prompts/ in package layout"; exit 1; }

  # ③ 两个扩展的同名 prompt 撞名 → fail-fast（退出码非 0）
  cfg="$tmp_root/sync-profiles.yaml"
  cat > "$cfg" <<YAML
profiles:
  conflict:
    target: '$tmp_root/conflict'
    extensions: ['zz-prompt-probe-a', 'zz-prompt-probe-b']
    skills: []
    themes: []
    prompts: []
YAML
  set +e
  out=$(sync_flat --config "$cfg" --profile conflict 2>&1)
  code=$?
  set -e
  [[ $code -ne 0 ]] || { echo "expected non-zero exit on prompt name conflict: $out"; exit 1; }
  [[ "$out" == *"conflicts with"* ]] || { echo "missing conflict message: $out"; exit 1; }
  echo "Verified: embedded prompt flat sync, package layout, conflict fail-fast"
TEST

# ── 用例 15：默认安全模式保留 stale（不加 --purge 不删除） ──
test_it "default sync keeps stale files (no --purge)" <<'TEST'
  clean_test_dir
  # 预置一个不在本次同步范围内的 stale 扩展目录
  mkdir -p "$ROOT_DIR/.pi/test/extensions/stale-ext"
  echo 'stale' > "$ROOT_DIR/.pi/test/extensions/stale-ext/index.ts"
  sync_flat --ext pi-logger --target ./.pi/test 2>&1
  [[ -f "$ROOT_DIR/.pi/test/extensions/stale-ext/index.ts" ]] || { echo "stale file was deleted without --purge"; exit 1; }
  [[ -f "$ROOT_DIR/.pi/test/extensions/pi-logger/index.ts" ]] || { echo "synced resource missing"; exit 1; }
  echo "Verified: stale kept by default"
  clean_test_dir
TEST

# ── 用例 16：--purge 删除 stale、保留本次同步资源 ──
test_it "--purge deletes stale files not in sync set" <<'TEST'
  clean_test_dir
  mkdir -p "$ROOT_DIR/.pi/test/extensions/stale-ext"
  echo 'stale' > "$ROOT_DIR/.pi/test/extensions/stale-ext/index.ts"
  sync_flat --ext pi-logger --target ./.pi/test --purge 2>&1
  [[ ! -e "$ROOT_DIR/.pi/test/extensions/stale-ext" ]] || { echo "stale file survived --purge"; exit 1; }
  [[ -f "$ROOT_DIR/.pi/test/extensions/pi-logger/index.ts" ]] || { echo "synced resource missing after purge"; exit 1; }
  echo "Verified: --purge removed stale, kept synced"
  clean_test_dir
TEST

# ── 用例 17：--dry-run --purge 不落盘删除 ──
test_it "--dry-run --purge does not delete stale files" <<'TEST'
  clean_test_dir
  mkdir -p "$ROOT_DIR/.pi/test/extensions/stale-ext"
  echo 'stale' > "$ROOT_DIR/.pi/test/extensions/stale-ext/index.ts"
  sync_flat --dry-run --ext pi-logger --target ./.pi/test --purge 2>&1
  [[ -f "$ROOT_DIR/.pi/test/extensions/stale-ext/index.ts" ]] || { echo "dry-run --purge deleted stale file"; exit 1; }
  echo "Verified: dry-run --purge did not delete"
  clean_test_dir
TEST

# ── 用例 18：--purge 指向 ~/.pi/agent 被安全护栏拒绝 ──
test_it "--purge against ~/.pi/agent is refused by safety guard" <<'TEST'
  output=$(sync_flat --ext pi-logger --target ~/.pi/agent --purge 2>&1)
  rc=$?
  [[ $rc -ne 0 ]] || { echo "Expected non-zero exit when --purge targets ~/.pi/agent"; exit 1; }
  [[ "$output" == *"Refusing --purge"* ]] || { echo "Missing refusal message"; exit 1; }
  echo "Verified: --purge against ~/.pi/agent refused"
TEST

# ── 用例 19：--purge 保留 PROTECTED_EXTERNAL（herdr-agent-state） ──
test_it "--purge preserves PROTECTED_EXTERNAL (herdr-agent-state)" <<'TEST'
  clean_test_dir
  # 预置第三方集成（herdr 安装的扩展，非本仓库 sync 源），--purge 应跳过删除
  mkdir -p "$ROOT_DIR/.pi/test/extensions/herdr-agent-state"
  echo 'herdr' > "$ROOT_DIR/.pi/test/extensions/herdr-agent-state/index.ts"
  sync_flat --ext pi-logger --target ./.pi/test --purge 2>&1
  [[ -f "$ROOT_DIR/.pi/test/extensions/herdr-agent-state/index.ts" ]] || { echo "PROTECTED_EXTERNAL herdr-agent-state deleted by --purge"; exit 1; }
  [[ -f "$ROOT_DIR/.pi/test/extensions/pi-logger/index.ts" ]] || { echo "synced resource missing after purge"; exit 1; }
  echo "Verified: --purge preserved herdr-agent-state"
  clean_test_dir
TEST

# ── 用例 20：profile 模式默认剪枝受管资产（无需 --purge，ADR-0037） ──
test_it "profile mode prunes managed assets by default (no --purge)" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/extensions/edit"
  echo 'managed' > "$target/extensions/edit/index.ts"
  mkdir -p "$target/extensions/third-party-ext"
  echo 'third' > "$target/extensions/third-party-ext/index.ts"

  cat > "$cfg" <<YAML
profiles:
  prune-test:
    target: '$target'
    extensions: ['quit']
    skills: []
    themes: []
    prompts: []
YAML

  sync_flat --config "$cfg" --profile prune-test 2>&1
  # edit 是本仓库源清单里的受管资产（extensions/accuracy/edit），但不在 prune-test 清单 → 默认剪枝删除
  [[ ! -e "$target/extensions/edit" ]] || { echo "managed asset 'edit' survived default prune"; exit 1; }
  # third-party-ext 不在源清单 → 默认保留
  [[ -f "$target/extensions/third-party-ext/index.ts" ]] || { echo "third-party asset deleted by default"; exit 1; }
  # quit 应正常同步
  [[ -f "$target/extensions/quit/index.ts" ]] || { echo "quit/index.ts not synced"; exit 1; }
  echo "Verified: managed pruned, third-party kept, in-profile synced"
  rm -rf "$tmp_root"
TEST

# ── 用例 21：--purge 全量镜像删除第三方资产（profile 模式，ADR-0037） ──
test_it "--purge deletes third-party assets too (profile mode)" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/extensions/edit"
  echo 'managed' > "$target/extensions/edit/index.ts"
  mkdir -p "$target/extensions/third-party-ext"
  echo 'third' > "$target/extensions/third-party-ext/index.ts"

  cat > "$cfg" <<YAML
profiles:
  prune-test:
    target: '$target'
    extensions: ['quit']
    skills: []
    themes: []
    prompts: []
YAML

  sync_flat --config "$cfg" --profile prune-test --purge 2>&1
  [[ ! -e "$target/extensions/edit" ]] || { echo "managed asset 'edit' survived --purge"; exit 1; }
  [[ ! -e "$target/extensions/third-party-ext" ]] || { echo "third-party asset survived --purge"; exit 1; }
  [[ -f "$target/extensions/quit/index.ts" ]] || { echo "quit/index.ts not synced"; exit 1; }
  echo "Verified: --purge removed managed + third-party"
  rm -rf "$tmp_root"
TEST

# ── 用例 22：非 TTY 配置重置降级为全保留（ADR-0037 修订：仅删除资产进候选） ──
test_it "non-TTY config reset falls back to keep-all (deleted asset)" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/extensions"
  # 预置受管资产 edit（在源清单但不在 profile 清单 → 默认剪枝删除 → 进 reset 候选）
  mkdir -p "$target/extensions/edit"
  echo 'managed' > "$target/extensions/edit/index.ts"
  # 预置 edit 的 pi-config profile
  mkdir -p "$target/extensions-data/edit"
  echo '{"k":"v"}' > "$target/extensions-data/edit/config.json"

  cat > "$cfg" <<YAML
profiles:
  reset-test:
    target: '$target'
    extensions: ['quit']
    skills: []
    themes: []
    prompts: []
YAML

  # stdin 从 /dev/null → 非 TTY → interactiveMultiSelect 降级为全保留
  output=$(sync_flat --config "$cfg" --profile reset-test < /dev/null 2>&1)
  [[ -f "$target/extensions-data/edit/config.json" ]] || { echo "config.json deleted in non-TTY"; exit 1; }
  [[ "$output" == *"Non-interactive environment"* ]] || { echo "Missing non-interactive WARN"; exit 1; }
  echo "Verified: non-TTY kept config.json of deleted asset"
  rm -rf "$tmp_root"
TEST

# ── 用例 23：形态冲突残留清理（同名单文件 vs 目录，ADR-0037） ──
test_it "profile mode removes form-conflict residue (single-file vs directory)" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/extensions"
  # 预置旧版单文件 review.ts（review 已重构为目录扩展，源里是目录 → 形态冲突残留）
  echo 'old-single-file' > "$target/extensions/review.ts"

  cat > "$cfg" <<YAML
profiles:
  form-test:
    target: '$target'
    extensions: ['review']
    skills: []
    themes: []
    prompts: []
YAML

  sync_flat --config "$cfg" --profile form-test 2>&1
  [[ ! -e "$target/extensions/review.ts" ]] || { echo "review.ts residue survived form-conflict cleanup"; exit 1; }
  [[ -f "$target/extensions/review/index.ts" ]] || { echo "review/ dir not synced"; exit 1; }
  grep -qx 'old-single-file' "$target"/.flat-layout-backup-*/review.ts || exit 1
  echo "Verified: review.ts residue backed up, review/ dir synced"
  rm -rf "$tmp_root"
TEST

# ── 用例 24：内联模式同样清理形态冲突残留 ──
test_it "inline mode also removes form-conflict residue" <<'TEST'
  clean_test_dir
  mkdir -p "$ROOT_DIR/.pi/test/extensions"
  echo 'old' > "$ROOT_DIR/.pi/test/extensions/review.ts"
  sync_flat --ext review --target ./.pi/test 2>&1
  [[ ! -e "$ROOT_DIR/.pi/test/extensions/review.ts" ]] || { echo "review.ts residue survived inline form-conflict cleanup"; exit 1; }
  [[ -f "$ROOT_DIR/.pi/test/extensions/review/index.ts" ]] || { echo "review/ dir not synced (inline)"; exit 1; }
  grep -qx 'old' "$ROOT_DIR/.pi/test"/.flat-layout-backup-*/review.ts || exit 1
  echo "Verified: inline form-conflict backup"
  clean_test_dir
TEST

# ── 用例 25：更新资产不触发配置重置（ADR-0037 修订 2） ──
test_it "updated asset does NOT trigger config reset" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/extensions"
  # 预置旧版 quit.ts（内容不同 → sync 判定 UPDATE）
  echo 'old' > "$target/extensions/quit.ts"
  # 预置 quit 的 pi-config profile
  mkdir -p "$target/extensions-data/quit"
  echo '{"k":"v"}' > "$target/extensions-data/quit/config.json"

  cat > "$cfg" <<YAML
profiles:
  update-test:
    target: '$target'
    extensions: ['quit']
    skills: []
    themes: []
    prompts: []
YAML

  output=$(sync_flat --config "$cfg" --profile update-test < /dev/null 2>&1)
  # 更新不弹「配置重置」提示，config.json 保留
  [[ -f "$target/extensions-data/quit/config.json" ]] || { echo "config.json deleted on update"; exit 1; }
  [[ "$output" == *"配置重置"* ]] && { echo "config reset prompt shown on update"; exit 1; }
  echo "Verified: update did not trigger config reset"
  rm -rf "$tmp_root"
TEST

# ── 用例 26：墓碑清单默认剪枝（extensions + skills 一次同步验完，含旧键 retired 兼容） ──
test_it "retired tombstones are pruned by default (both resource types)" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/extensions" "$target/skills/tdd" "$target/skills/third-party-skill"
  # 残留：两个扩展墓碑（一个走新键 retiredAssets，一个走旧键 retired）+ 一个技能墓碑
  echo 'old' > "$target/extensions/tools.ts"
  echo 'old' > "$target/extensions/mode-switcher.ts"
  echo 'name: tdd' > "$target/skills/tdd/SKILL.md"
  echo 'name: third-party-skill' > "$target/skills/third-party-skill/SKILL.md"

  cat > "$cfg" <<YAML
retiredAssets:
  extensions:
    - tools
  skills:
    - tdd
# 旧键 retired 仍须生效（等价于 retiredAssets.extensions）
retired:
  - mode-switcher
profiles:
  retired-test:
    target: '$target'
    extensions: ['quit']
    skills: ['e2e-test']
    themes: []
    prompts: []
YAML

  sync_flat --config "$cfg" --profile retired-test 2>&1
  [[ ! -e "$target/extensions/tools.ts" ]] || { echo "retired extensions/tools.ts survived default prune"; exit 1; }
  [[ ! -e "$target/extensions/mode-switcher.ts" ]] || { echo "legacy retired key not mapped to extensions"; exit 1; }
  [[ ! -e "$target/skills/tdd" ]] || { echo "retired skills/tdd survived default prune"; exit 1; }
  [[ -f "$target/skills/third-party-skill/SKILL.md" ]] || { echo "third-party skill deleted by default"; exit 1; }
  [[ -f "$target/extensions/quit/index.ts" ]] || { echo "quit/index.ts not synced"; exit 1; }
  [[ -f "$target/skills/e2e-test/SKILL.md" ]] || { echo "e2e-test skill not synced"; exit 1; }
  echo "Verified: both-type tombstones pruned (incl. legacy retired key), third-party kept, in-profile assets synced"
  rm -rf "$tmp_root"
TEST
# ── 用例：未声明的资源类型不剪枝；null 快速失败；显式 [] 才剪枝 ──
# 边界动机：省略键曾被折成 []，导致「配置没写 themes」= 删掉目标里所有受管主题（ADR-0037 严格剪枝）。
test_it "omitted resource type is not managed and never pruned" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  # themes/dayowl 是本仓库源清单里的受管资产（themes/dayowl.json）
  mkdir -p "$target/themes"
  echo '{}' > "$target/themes/dayowl.json"

  cat > "$cfg" <<YAML
profiles:
  omit-test:
    target: '$target'
    extensions: ['quit']
YAML

  out=$(sync_flat --config "$cfg" --profile omit-test 2>&1)
  [[ "$out" == *"未声明的资源类型"* ]] || { echo "missing unmanaged warning: $out"; exit 1; }
  [[ -f "$target/themes/dayowl.json" ]] || { echo "omitted type pruned a managed asset"; exit 1; }
  [[ -f "$target/extensions/quit/index.ts" ]] || { echo "quit/index.ts not synced"; exit 1; }
  echo "Verified: omitted type neither synced nor pruned"
  rm -rf "$tmp_root"
TEST

test_it "null resource type fails fast without touching target" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/themes"
  echo '{}' > "$target/themes/dayowl.json"

  cat > "$cfg" <<YAML
profiles:
  null-test:
    target: '$target'
    extensions: ['quit']
    themes: null
YAML

  set +e
  out=$(sync_flat --config "$cfg" --profile null-test 2>&1)
  code=$?
  set -e
  [[ $code -ne 0 ]] || { echo "null theme list did not fail (exit 0)"; exit 1; }
  [[ "$out" == *"取值非法"* ]] || { echo "missing actionable error: $out"; exit 1; }
  [[ -f "$target/themes/dayowl.json" ]] || { echo "managed theme deleted before validation failed"; exit 1; }
  echo "Verified: null rejected fast, target untouched"
  rm -rf "$tmp_root"
TEST

test_it "explicit empty list prunes managed assets of that type" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/themes"
  echo '{}' > "$target/themes/dayowl.json"

  cat > "$cfg" <<YAML
profiles:
  empty-test:
    target: '$target'
    extensions: ['quit']
    themes: []
YAML

  sync_flat --config "$cfg" --profile empty-test 2>&1
  [[ ! -e "$target/themes/dayowl.json" ]] || { echo "explicit [] no longer prunes (ADR-0037 semantics lost)"; exit 1; }
  echo "Verified: explicit [] keeps strict-prune semantics"
  rm -rf "$tmp_root"
TEST

# ── 用例：省略全部资源类型（零资源 profile）必须优雅收尾，不能崩 ──
# 边界动机：省略 = 不接管，于是「解析出 0 个资源」是合法状态；旧实现用
# `{} as Record<...>` 伪造摘要记录，main() 索引 .extensions 时 TypeError 崩溃。
test_it "profile with all types omitted exits cleanly (0 resources)" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/themes"
  echo '{}' > "$target/themes/dayowl.json"

  cat > "$cfg" <<YAML
profiles:
  bare:
    target: '$target'
YAML

  set +e
  out=$(sync_flat --config "$cfg" --profile bare 2>&1)
  code=$?
  set -e
  [[ $code -eq 0 ]] || { echo "zero-resource profile exited $code: $out"; exit 1; }
  [[ "$out" == *"No resources to sync"* ]] || { echo "missing 'No resources to sync': $out"; exit 1; }
  [[ "$out" != *"TypeError"* ]] || { echo "crash on legal config: $out"; exit 1; }
  [[ -f "$target/themes/dayowl.json" ]] || { echo "omitted type pruned a managed asset"; exit 1; }
  echo "Verified: zero-resource profile exits 0 without pruning"
  rm -rf "$tmp_root"
TEST

# ── 用例：名称过滤点名「未声明（不接管）」的类型 → 快速失败，不静默跳过 ──
# 边界动机：静默跳过会 exit 0 报「已同步」，但那个资产根本没同步（tool 自身承诺不静默跳过）。
test_it "name filter on omitted type fails fast instead of silently skipping" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/themes"

  cat > "$cfg" <<YAML
profiles:
  omit-test:
    target: '$target'
    extensions: ['quit']
YAML

  set +e
  out=$(sync_flat --config "$cfg" --profile omit-test --theme dayowl 2>&1)
  code=$?
  set -e
  [[ $code -ne 0 ]] || { echo "expected fast-fail, got exit 0: $out"; exit 1; }
  [[ "$out" == *"未声明 themes"* ]] || { echo "missing actionable error: $out"; exit 1; }
  [[ "$out" == *"--theme dayowl"* ]] || { echo "error does not name the offending flag: $out"; exit 1; }
  [[ ! -e "$target/extensions/quit" ]] || { echo "wrote before validation"; exit 1; }
  echo "Verified: filter on unmanaged type fails fast, target untouched"
  rm -rf "$tmp_root"
TEST

# ── 用例：--purge 不镜像「未声明」的类型（只 warn，不删） ──
test_it "--purge does not mirror omitted types (warns instead)" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/themes"
  echo '{}' > "$target/themes/dayowl.json"

  cat > "$cfg" <<YAML
profiles:
  purge-test:
    target: '$target'
    extensions: ['quit']
YAML

  out=$(sync_flat --config "$cfg" --profile purge-test --purge 2>&1)
  [[ "$out" == *"未声明的资源类型"* ]] || { echo "missing unmanaged warning: $out"; exit 1; }
  [[ -f "$target/themes/dayowl.json" ]] || { echo "--purge deleted an omitted type's asset"; exit 1; }
  echo "Verified: --purge leaves omitted types alone"
  rm -rf "$tmp_root"
TEST

# ── 用例：--all 时配置校验前置（后序 profile 非法 → 前序 profile 不被写/删） ──
# 边界动机：校验若在写盘途中做，前序 profile 已经剪枝删过文件，目标停在中间状态。
test_it "--all validates every profile before any write" <<'TEST'
  tmp_root=$(mktemp -d)
  first="$tmp_root/first"
  second="$tmp_root/second"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$first/extensions" "$second"
  printf 'old\n' > "$first/extensions/btw.ts"

  cat > "$cfg" <<YAML
profiles:
  first:
    target: '$first'
    extensions: ['quit']
  second:
    target: '$second'
    extensions: ['quit']
    themes: null
YAML

  set +e
  out=$(sync_flat --config "$cfg" --all 2>&1)
  code=$?
  set -e
  [[ $code -ne 0 ]] || { echo "invalid profile did not fail: $out"; exit 1; }
  [[ "$out" == *"取值非法"* ]] || { echo "missing validation error: $out"; exit 1; }
  [[ ! -e "$first/extensions/quit" ]] || { echo "first profile written before validation"; exit 1; }
  [[ -f "$first/extensions/btw.ts" ]] || { echo "first profile pruned before validation"; exit 1; }
  echo "Verified: pre-flight validation leaves all targets untouched"
  rm -rf "$tmp_root"
TEST

# ── 用例：全空清单的零资源 profile —— 不崩、不假成功（显式 warn 说明不剪枝） ──
test_it "declared-empty profile with 0 resources warns instead of silently no-oping" <<'TEST'
  tmp_root=$(mktemp -d)
  target="$tmp_root/target"
  cfg="$tmp_root/sync-profiles.yaml"
  mkdir -p "$target/themes"
  echo '{}' > "$target/themes/dayowl.json"

  cat > "$cfg" <<YAML
profiles:
  empty-all:
    target: '$target'
    extensions: []
    themes: []
YAML

  set +e
  out=$(sync_flat --config "$cfg" --profile empty-all 2>&1)
  code=$?
  set -e
  [[ $code -eq 0 ]] || { echo "zero-resource profile exited $code: $out"; exit 1; }
  [[ "$out" == *"不做剪枝"* ]] || { echo "missing declared-empty warning: $out"; exit 1; }
  [[ -f "$target/themes/dayowl.json" ]] || { echo "pruned despite 0-resource path"; exit 1; }
  echo "Verified: declared-empty zero-resource profile warns (does not silently no-op)"
  rm -rf "$tmp_root"
TEST
