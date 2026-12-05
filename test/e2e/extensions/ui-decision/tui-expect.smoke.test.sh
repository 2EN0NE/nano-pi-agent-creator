#!/usr/bin/env bash

test_describe "ui-decision (expect TUI mode)"

test_it "expect: 只保存用户级模型能力开关，项目层不覆盖" <<'TEST'
  local project
  project=$(mktemp -d /tmp/ui-decision-project-XXXXXX)
  trap 'rm -rf "$project"' EXIT
  local relative='.pi/extensions-data/ui-decision/config.json'
  mkdir -p "$project/$(dirname "$relative")"
  local project_config='{"capabilities":{"org:member-route":{"allowed":true,"generation":"project-does-not-apply"}}}'
  printf '%s\n' "$project_config" > "$project/$relative"
  tui_expect_test "pi-logger,ui-decision,org" '
    puts "STEP_BEGIN 1 打开总控"
    send "/ui-decision\r"
    wait_for {Enter 查看能力}
    send "\r"
    wait_for {Space 切换}
    send "?"
    wait_for {Enter 回填}
    send "\033"
    wait_for {Space 切换}
    puts "STEP_OK 1"
    set config [file join $env(HOME) .pi agent extensions-data ui-decision config.json]
    file mkdir [file dirname $config]
    close [open $config.lock w]
    puts "STEP_BEGIN 2 写锁冲突后可重试"
    send " "
    wait_for {保存失败：写锁未释放}
    if {[file exists $config] || ![file exists $config.lock]} {
      puts "FAIL_MARKER step=2 reason=unexpected-config-or-lock-change"
      exit 1
    }
    file delete $config.lock
    send " "
    wait_for {已禁用模型能力}
    puts "STEP_OK 2"
    send "\033"
    wait_for {Enter 查看能力}
    send "\033"
    sleep 0.5
    drain_pty 20
    puts "STEP_BEGIN 3 新进程确认用户层仍生效"
    set original $spawn_id
    spawn pi -a --no-session
    set restarted $spawn_id
    expect -i $restarted {
      -re {\x1b\[c} { send -i $restarted "\x1b\[?1;2c"; exp_continue }
      -re {mock-model-1} {}
      timeout { puts "FAIL_MARKER step=3 reason=restart-not-ready"; exit 1 }
    }
    send "/ui-decision\r"
    wait_for {Enter 查看能力}
    send "\r"
    wait_for {\[ \] 成员路由建议}
    puts "STEP_OK 3"
    close -i $restarted
    catch {wait -i $restarted}
    set spawn_id $original
  ' 15 80 "$project" "" "--no-session"

  [[ "$TUI_EXIT_CODE" -eq 0 ]] || exit 1
  tui_assert_contains "STEP_OK 3" "项目层的允许不覆盖用户层禁用" || exit 1
  local saved="$TUI_TEST_HOME/home/.pi/agent/extensions-data/ui-decision/config.json"
  node -e 'const row = require(process.argv[1]).capabilities["org:member-route"]; if (row?.allowed !== false || !row.generation) process.exit(1)' "$saved" || exit 1
  [[ "$(<"$project/$relative")" == "$project_config" ]] || { echo 'FAIL: project config changed'; exit 1; }
  local padded
  padded=$(printf '%03d' "$CASE_INDEX")
  cp "$saved" "$CASE_DIR/${padded}-user-state.json"
  mkdir -p "$CASE_DIR/${padded}-logs"
  for log_dir in "$project/.pi/logs" "$TUI_TEST_HOME/home/.pi/logs"; do
    if [[ -d "$log_dir" ]]; then cp -R "$log_dir/." "$CASE_DIR/${padded}-logs/"; fi
  done
  grep -rqs 'toggle capability=org:member-route before=true after=false saved=true' "$CASE_DIR/${padded}-logs" || exit 1
  tui_cleanup
TEST
