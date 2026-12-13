#!/usr/bin/env bash
# Verifier for superjson-error-stack-serialization.
set -u
WORKDIR="$1"
RESULT_JSON="$2"
cd "$WORKDIR"
mkdir -p .verify-out
OUT="$WORKDIR/.verify-out"

if npm install --no-audit --no-fund >"$OUT/npm-install.log" 2>&1; then :; fi

BUILD_OK=0
if npm run build >"$OUT/build.log" 2>&1; then
  BUILD_OK=1
  node "$(dirname "$0")/probe.mjs" "$WORKDIR" >"$OUT/probe.json"
else
  echo '{"checks":{"build_import":0}}' >"$OUT/probe.json"
fi

# existing test suite still runs green
if npm test -- --passWithNoTests >"$OUT/npm-test.log" 2>&1; then TESTS=1; else TESTS=0; fi

python3 - "$RESULT_JSON" "$TESTS" "$BUILD_OK" <<'PYEOF'
import json, os, sys
result_path, tests_ok, build_ok = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
with open(os.path.join(os.path.dirname(result_path), "workdir/.verify-out/probe.json")) as fh:
    checks = json.load(fh)["checks"]
# build 是独立检查项：成功/失败都必须出现，否则同一字段的语义会随构建结果翻转。
checks["build"] = build_ok
checks["npm_tests"] = tests_ok
n = len(checks)
binary = 1 if all(v == 1 for v in checks.values()) else 0
res = json.load(open(result_path))
res.update({
    "reward_binary": binary,
    "reward_partial": float(binary) if binary else sum(checks.values()) / n,
    "checks": checks,
})
json.dump(res, open(result_path, "w"), indent=2)
print(json.dumps({"reward_binary": binary, "reward_partial": res["reward_partial"], "checks": checks}, indent=2))
PYEOF
