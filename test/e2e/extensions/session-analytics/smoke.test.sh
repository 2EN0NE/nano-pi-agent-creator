#\!/usr/bin/env bash

test_describe "session-analytics extension"

test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,session-analytics" \
    --prompt "hi" \
    --save-output
  # Soft check: log directory indicates extension was loaded
  if compgen -G "${PI_LOG_DIR:-/dev/null}"/*.log >/dev/null 2>&1; then
    exit 0
  else
    echo "No log files found in ${PI_LOG_DIR:-<unset>}"
    exit 1
  fi
TEST

test_it "extension logs captured by pi-logger" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,session-analytics" \
    --prompt "hi" \
    --save-output
  if compgen -G "${PI_LOG_DIR:-/dev/null}"/*.log >/dev/null 2>&1; then
    exit 0
  else
    echo "No log files found in ${PI_LOG_DIR:-<unset>}"
    exit 1
  fi
TEST

test_it "session_start writes session-analytics:versions snapshot entry" <<'TEST'
  # 故意不加 --no-session（--keep-session）：这里验证的正是会话持久化产物 ——
  # 真实 Pi 的 session_start 把版本快照写进会话 jsonl（ADR-0165 D2）。
  run_pi_and_check \
    --extensions "pi-logger,session-analytics" \
    --prompt "hi" \
    --keep-session
  if [[ -z "${PI_SESSIONS_DIR:-}" || ! -d "$PI_SESSIONS_DIR" ]]; then
    echo "No persisted session dir at ${PI_SESSIONS_DIR:-<unset>}"
    exit 1
  fi
  sess_file="$(find "$PI_SESSIONS_DIR" -name '*.jsonl' -type f 2>/dev/null | head -1)"
  if [[ -z "$sess_file" ]]; then
    echo "No session jsonl under $PI_SESSIONS_DIR"
    find "$PI_SESSIONS_DIR" -maxdepth 3 2>/dev/null | head -20
    exit 1
  fi
  node - "$sess_file" <<'JS'
const fs = require('node:fs');
const file = process.argv[2];
const snaps = [];
for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    continue;
  }
  if (obj?.type === 'custom' && obj?.customType === 'session-analytics:versions') {
    snaps.push(obj.data || {});
  }
}
if (snaps.length === 0) {
  console.error('missing session-analytics:versions snapshot entry');
  process.exit(1);
}
const snap = snaps[0];
if (
  snap.v !== 1 ||
  typeof snap.tools !== 'object' ||
  typeof snap.skills !== 'object' ||
  !Array.isArray(snap.builtins)
) {
  console.error('unexpected snapshot shape:', JSON.stringify(snap).slice(0, 300));
  process.exit(1);
}
if (snap.builtins.length === 0) {
  console.error('expected builtin tools in snapshot');
  process.exit(1);
}
console.log(
  `snapshot ok: tools=${Object.keys(snap.tools).length} skills=${Object.keys(snap.skills).length} builtins=${snap.builtins.length}`
);
JS
TEST
