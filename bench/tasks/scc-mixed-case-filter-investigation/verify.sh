#!/usr/bin/env bash
set -euo pipefail
WORKDIR="$1"
RESULT="$2"
OUT="$(dirname "$RESULT")/verify-out"
mkdir -p "$OUT/input"
printf 'package main\n' > "$OUT/input/app.go"
printf 'package main\n' > "$OUT/input/other.GO"
printf 'print(1)\n' > "$OUT/input/notes.py"
(cd "$WORKDIR" && go build -o "$OUT/scc" .) > "$OUT/build.log" 2>&1
python3 - "$OUT" "$RESULT" <<'PY'
import json
import pathlib
import subprocess
import sys

out = pathlib.Path(sys.argv[1])
result = pathlib.Path(sys.argv[2])

def files(*args):
    raw = subprocess.check_output([str(out / 'scc'), '--format', 'json', '--by-file', *args, str(out / 'input')])
    return {item['Filename'] for lang in json.loads(raw) for item in lang['Files']}

go = {'app.go', 'other.GO'}
checks = {
    'no_filter': files() == go | {'notes.py'},
    'include_lower': files('--include-ext', 'go') == go,
    'include_upper': files('--include-ext', 'GO') == go,
    'exclude_mixed': files('--exclude-ext', 'Go') == {'notes.py'},
    'exclude_wins': files('--include-ext', 'Go,Py', '--exclude-ext', 'gO') == {'notes.py'},
}
record = json.loads(result.read_text())
record.update(checks=checks, reward_binary=int(all(checks.values())), reward_partial=sum(checks.values()) / len(checks))
result.write_text(json.dumps(record, indent=2) + '\n')
PY
