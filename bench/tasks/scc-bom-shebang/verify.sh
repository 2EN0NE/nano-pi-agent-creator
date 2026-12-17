#!/usr/bin/env bash
set -euo pipefail
WORKDIR="$1"
RESULT="$2"
OUT="$(dirname "$RESULT")/verify-out"
mkdir -p "$OUT"
TEST="$(mktemp "$WORKDIR/processor/bench_bom_XXXXXX")"
trap 'rm -f "$TEST" "${TEST}_test.go"' EXIT
cat > "${TEST}_test.go" <<'GO'
package processor

import "testing"

func TestBenchBOMShebang(t *testing.T) {
    ProcessConstants()
    bom := "\ufeff"
    for _, check := range []struct{ input, want string }{
        {"#!/bin/sh\n", "Shell"},
        {bom + "#!/bin/sh\n", "Shell"},
        {bom + "#!/usr/bin/env python3\n", "Python"},
        {bom, ""},
        {bom + "not a shebang", ""},
        {bom + "#!/unknown/bench-not-a-language\n", ""},
        {"\n" + bom + "#!/bin/sh\n", ""},
        {bom + bom + "#!/bin/sh\n", ""},
    } {
        got, err := DetectSheBang([]byte(check.input))
        if got != check.want || (err == nil) != (check.want != "") {
            t.Errorf("input %q: got %q (%v), want %q", check.input, got, err, check.want)
        }
    }
}
GO
passed=0
if (cd "$WORKDIR" && go test ./processor -run '^TestBenchBOMShebang$' -count=1) > "$OUT/go.log" 2>&1; then
  passed=1
fi
python3 - "$RESULT" "$passed" <<'PY'
import json
import pathlib
import sys

result = pathlib.Path(sys.argv[1])
passed = int(sys.argv[2])
record = json.loads(result.read_text())
record.update(checks={'bom_shebang': bool(passed)}, reward_binary=passed, reward_partial=float(passed))
result.write_text(json.dumps(record, indent=2) + '\n')
PY
