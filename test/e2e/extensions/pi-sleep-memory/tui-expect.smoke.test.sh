#!/usr/bin/env bash
# pi-sleep-memory — TUI mode smoke test

test_describe "pi-sleep-memory (expect TUI mode)"

test_it "expect: /sleep opens the Chinese overview without crash" <<'TEST'
  tui_expect_test "pi-logger,pi-sleep-memory" '
    send "/sleep\r"
    sleep 2
    send "\x1b"
    sleep 1
  ' 20

  if [[ "$TUI_EXIT_CODE" -ne 0 && "$TUI_EXIT_CODE" -ne 124 ]]; then
    echo "FAIL: TUI mode exited with code $TUI_EXIT_CODE"
    exit 1
  fi
  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF 'pi-sleep-memory'; then
    echo "PASS: /sleep panel title appears"
  else
    echo "FAIL: /sleep panel title not found"
    exit 1
  fi
  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF -e '┌' -e '┐' -e '└' -e '┘'; then
    echo "FAIL: box corners found (ADR-0084 horizontal border required)"
    exit 1
  fi
  echo "PASS: no box corners observed"
  tui_cleanup
TEST

test_it "expect: settings model field opens the model setup wizard" <<'TEST'
  tui_expect_test "pi-logger,pi-sleep-memory" '
    send "/sleep settings\r"
    sleep 2
    send "\x1b\[C"
    sleep 1
    send "\x1b\[B"
    send "\x1b\[B"
    send "\x1b\[B"
    sleep 1
    send "\r"
    sleep 2
    send "\x1b"
    sleep 1
    send "\x1b"
    sleep 1
  ' 25

  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF '配置整理模型：选择来源'; then
    echo "PASS: model setup wizard opens from settings"
  else
    echo "FAIL: model setup wizard did not open"
    exit 1
  fi
  tui_cleanup
TEST

test_it "expect: ? opens slash-command help inside the panel" <<'TEST'
  tui_expect_test "pi-logger,pi-sleep-memory" '
    send "/sleep\r"
    sleep 2
    send "?"
    sleep 1
    send "\x1b"
    sleep 1
    send "\x1b"
    sleep 1
  ' 20

  if strip_ansi <"$TUI_OUTPUT_FILE" | grep -qF '/sleep review'; then
    echo "PASS: help shows slash commands"
  else
    echo "FAIL: help did not show slash commands"
    exit 1
  fi
  tui_cleanup
TEST
