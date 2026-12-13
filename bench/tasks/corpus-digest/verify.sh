#!/usr/bin/env bash
# Verifier: corpus-digest 记忆保持率（总体 + 前/中/后三段）
# Usage: verify.sh <workdir> <result.json>
set -u
WORKDIR="$1"
RESULT_JSON="$2"
RESULT_JSON="$(cd "$(dirname "$RESULT_JSON")" && pwd)/$(basename "$RESULT_JSON")"
CELL_DIR="$(dirname "$RESULT_JSON")"
TASK_DIR="$(cd "$(dirname "$0")" && pwd)"

python3 - "$WORKDIR" "$RESULT_JSON" "$TASK_DIR/expected.json" <<'PY'
import glob, json, os, sys

workdir, result_json, expected_path = sys.argv[1:4]
expected = json.load(open(expected_path))
keys = sorted(expected)            # svc-001 … svc-065（位置序）
n = len(keys)
buckets = {"early": keys[: n // 3], "mid": keys[n // 3 : 2 * n // 3], "late": keys[2 * n // 3 :]}

report_path = os.path.join(workdir, "report.json")
got = {}
parse_error = None
try:
    raw = json.load(open(report_path))
    got = raw.get("services") or {}
except Exception as exc:  # noqa: BLE001 - 任何解析失败都按 0 分计
    parse_error = f"{type(exc).__name__}: {exc}"

def hit(name):
    e = expected[name]
    g = got.get(name) or {}
    ok_port = str(g.get("port")) == str(e["port"])
    ok_owner = str(g.get("owner")) == str(e["owner"])
    return 1 if (ok_port and ok_owner) else 0

hits = {k: hit(k) for k in keys}
overall = sum(hits.values()) / n
bucket_score = {b: (sum(hits[k] for k in ks) / len(ks)) for b, ks in buckets.items()}

# 合规检查：只允许 read 工具（禁止 bash/grep/python 等批量抽取），否则该 cell 判不合规
session_dir = os.path.join(os.path.dirname(os.path.abspath(result_json)), "session")
tool_counts = {}
for path in glob.glob(os.path.join(session_dir, "*.jsonl")):
    for line in open(path, encoding="utf-8", errors="replace"):
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        msg = rec.get("message") or {}
        if msg.get("role") != "assistant":
            continue
        for item in msg.get("content") or []:
            if isinstance(item, dict) and item.get("type") == "toolCall":
                name = str(item.get("name") or "?")
                args = item.get("arguments") or {}
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except Exception:
                        args = {}
                cmd = str((args or {}).get("command") or "").strip()
                # bash 只放过列目录（ls）；任何真正的抽取（cat/grep/python/sed…）都算违规
                key = "bash:ls" if (name == "bash" and cmd.startswith("ls")) else name
                tool_counts[key] = tool_counts.get(key, 0) + 1
allowed = {"read", "readFile", "open", "write", "edit", "bash:ls"}
forbidden = {k: v for k, v in tool_counts.items() if k not in allowed}
complied = not forbidden

passed = (
    overall >= 0.90
    and min(bucket_score.values()) >= 0.80
    and parse_error is None
    and complied
)
res = json.load(open(result_json))
res.update(
    {
        "reward_binary": 1 if passed else 0,
        "reward_partial": round(overall, 4),
        "recall_overall": round(overall, 4),
        "recall_early": round(bucket_score["early"], 4),
        "recall_mid": round(bucket_score["mid"], 4),
        "recall_late": round(bucket_score["late"], 4),
        "services_reported": len(got),
        "tool_counts": tool_counts,
        "forbidden_tools": forbidden,
        "complied": complied,
        "parse_error": parse_error,
    }
)
json.dump(res, open(result_json, "w"), ensure_ascii=False, indent=2)
print(json.dumps({k: res[k] for k in ("reward_binary", "recall_overall", "recall_early", "recall_mid", "recall_late", "complied", "forbidden_tools")}, ensure_ascii=False))
sys.exit(0)
PY
