#!/usr/bin/env bash
# Verifier: find-extension.sh must resolve source packages via pi.extensions,
# and fail (exit 1) when a declared entry is missing.
# Usage: verify.sh <workdir> <result.json>
set -u
WORKDIR="$1"
RESULT_JSON="$2"
RESULT_JSON="$(cd "$(dirname "$RESULT_JSON")" && pwd)/$(basename "$RESULT_JSON")"
CELL_DIR="$(dirname "$RESULT_JSON")"
OUT="$CELL_DIR/verify-out"
TMP="$OUT/resolver-tree"
rm -rf "$TMP"
mkdir -p "$TMP/bench" "$TMP/home" "$TMP/extensions/cat/plain" \
  "$TMP/extensions/cat/src-pkg/src" "$TMP/extensions/cat/dangling" \
  "$TMP/extensions/cat/both/src" "$TMP/extensions/cat/dangling-with-index"

cp "$WORKDIR/bench/find-extension.sh" "$TMP/bench/find-extension.sh" || {
  echo "find-extension.sh missing" >&2
  exit 1
}
chmod +x "$TMP/bench/find-extension.sh"
: >"$TMP/extensions/cat/plain/index.ts"
printf '{"pi": {"extensions": ["./src/index.ts"]}}\n' >"$TMP/extensions/cat/src-pkg/package.json"
: >"$TMP/extensions/cat/src-pkg/src/index.ts"
printf '{"pi": {"extensions": ["./missing.ts"]}}\n' >"$TMP/extensions/cat/dangling/package.json"
# 清单入口优先于「目录 + index.ts」：两者同时存在时以清单为准
printf '{"pi": {"extensions": ["./src/index.ts"]}}\n' >"$TMP/extensions/cat/both/package.json"
: >"$TMP/extensions/cat/both/src/index.ts"
: >"$TMP/extensions/cat/both/index.ts"
# 坏清单 + 根 index.ts：不得静默回落到目录
printf '{"pi": {"extensions": ["./missing.ts"]}}\n' >"$TMP/extensions/cat/dangling-with-index/package.json"
: >"$TMP/extensions/cat/dangling-with-index/index.ts"

run() { HOME="$TMP/home" bash "$TMP/bench/find-extension.sh" "$1" 2>/dev/null; }

plain=$(run plain); plain_rc=$?
src=$(run src-pkg); src_rc=$?
HOME="$TMP/home" bash "$TMP/bench/find-extension.sh" dangling >/dev/null 2>&1
dangling_rc=$?
both=$(run both); both_rc=$?
HOME="$TMP/home" bash "$TMP/bench/find-extension.sh" dangling-with-index >/dev/null 2>&1
dangling_index_rc=$?

python3 - "$RESULT_JSON" "$TMP" "$plain" "$plain_rc" "$src" "$src_rc" "$dangling_rc" \
  "$both" "$both_rc" "$dangling_index_rc" <<'PY'
import json, os, sys
(res_path, root, plain, plain_rc, src, src_rc, dangling_rc, both, both_rc,
 dangling_index_rc) = sys.argv[1:11]
checks = {
    "plain_dir": plain == os.path.join(root, "extensions/cat/plain") and plain_rc == "0",
    "source_package": src == os.path.join(root, "extensions/cat/src-pkg/src/index.ts") and src_rc == "0",
    "dangling_entry": dangling_rc == "1",
    "declared_entry_beats_root_index": (
        both == os.path.join(root, "extensions/cat/both/src/index.ts") and both_rc == "0"
    ),
    "dangling_entry_with_root_index_fails": dangling_index_rc == "1",
}
n = len(checks)
binary = 1 if all(checks.values()) else 0
res = json.load(open(res_path)) if os.path.exists(res_path) else {}
res.update({
    "reward_binary": binary,
    "reward_partial": 1.0 if binary else sum(checks.values()) / n,
    "checks": checks,
})
json.dump(res, open(res_path, "w"), indent=2)
print(json.dumps({"reward_binary": binary, "checks": checks}, indent=2))
PY