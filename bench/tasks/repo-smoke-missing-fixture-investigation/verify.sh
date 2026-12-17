#!/usr/bin/env bash
set -euo pipefail
WORKDIR="$1"
RESULT="$2"
ROOT="$(dirname "$RESULT")/verify-out/stub"
BENCH="$ROOT/bench"
mkdir -p "$BENCH/tasks/demo" "$BENCH/fixtures/present"
cp "$WORKDIR"/bench/{smoke-test.sh,run-matrix.sh} "$BENCH/"
cp "$WORKDIR"/bench/*.py "$BENCH/"
printf '{}\n' > "$BENCH/tasks/demo/task.json"
cat > "$BENCH/arms.json" <<'JSON'
{"arms":{"none":{},"plugin-present":{"extensionsData":"fixtures/present","triggerTools":["t"]},"plugin-missing":{"extensionsData":"fixtures/missing","triggerTools":["t"]},"plugin-absent":{"triggerTools":["t"]}}}
JSON
cat > "$BENCH/find-extension.sh" <<'SH'
#!/usr/bin/env bash
[[ "$1" != absent ]] || exit 1
printf '/mock/%s\n' "$1"
SH
cat > "$BENCH/preflight.sh" <<'SH'
#!/usr/bin/env bash
exit 0
SH
cat > "$BENCH/run-cell.sh" <<'SH'
#!/usr/bin/env bash
set -e
printf '%s\n' "$2" >> "$CELL_LOG"
case "$2" in
  plugin-missing) exit 2 ;;
  plugin-present) [[ "${FAIL_PRESENT:-}" != run ]] || exit 1 ;;
esac
mkdir -p "$4"
triggered=false
[[ "$2" != none ]] || triggered=null
reward=0
[[ "$2:${FAIL_PRESENT:-}" != plugin-present:verify ]] || reward=1
printf '{"turns":1,"combined_total_tokens":2,"reward_binary":%s,"plugin_triggered":%s}\n' "$reward" "$triggered" > "$4/result.json"
SH
cat > "$BENCH/analyze.py" <<'PY'
print('{"per_config":{"plugin-present":{"n":1,"compaction_triggered":0,"compaction_not_triggered":1,"compaction_trigger_unknown":0,"compaction_trigger_ratio":0,"compaction_initiators":["none"],"mean_reread_rate":0,"max_peak_context_percent":null}}}')
PY
chmod +x "$BENCH"/*.sh "$BENCH"/*.py
for scenario in normal run verify real; do
  export CELL_LOG="$ROOT/$scenario.cells"
  : > "$CELL_LOG"
  rc=0
  case "$scenario" in
    real) bash "$BENCH/run-matrix.sh" --pilot --tasks demo --configs plugin-missing --reps 1 --model stub/model > "$ROOT/$scenario.out" 2> "$ROOT/$scenario.err" || rc=$? ;;
    *) FAIL_PRESENT="$scenario" bash "$BENCH/smoke-test.sh" --task demo > "$ROOT/$scenario.out" 2> "$ROOT/$scenario.err" || rc=$? ;;
  esac
  printf '%s\n' "$rc" > "$ROOT/$scenario.rc"
done
python3 - "$ROOT" "$RESULT" <<'PY'
import json
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
result = pathlib.Path(sys.argv[2])
def read(name):
    return (root / name).read_text()

stderr = read('normal.err')
checks = {
    'smoke_succeeds': read('normal.rc').strip() == '0',
    'runs_only_control_and_ready_arm': sorted(read('normal.cells').splitlines()) == ['none', 'plugin-present'],
    'identifies_skipped_arms': 'plugin-missing' in stderr and 'plugin-absent' in stderr,
    'run_error_still_fails': read('run.rc').strip() != '0' and 'plugin-present' in read('run.cells').splitlines(),
    'bad_verdict_still_fails': read('verify.rc').strip() != '0' and 'plugin-present' in read('verify.cells').splitlines(),
    'real_matrix_rejects_missing_fixture': read('real.rc').strip() != '0' and 'plugin-missing' in (read('real.out') + read('real.err')),
}
record = json.loads(result.read_text())
record.update(checks=checks, reward_binary=int(all(checks.values())), reward_partial=sum(checks.values()) / len(checks))
result.write_text(json.dumps(record, indent=2) + '\n')
PY
