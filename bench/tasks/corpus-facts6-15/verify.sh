#!/usr/bin/env bash
# Verifier: corpus-facts6 记忆保持率（6 字段 × 65 服务，总体 + 前/中/后三段）
set -u
WORKDIR="$1"
RESULT_JSON="$2"
RESULT_JSON="$(cd "$(dirname "$RESULT_JSON")" && pwd)/$(basename "$RESULT_JSON")"
TASK_DIR="$(cd "$(dirname "$0")" && pwd)"

python3 - "$WORKDIR" "$RESULT_JSON" "$TASK_DIR/expected.json" <<'PY'
import glob, json, os, sys

workdir, result_json, expected_path = sys.argv[1:4]
expected = json.load(open(expected_path))
FIELDS = ("port", "owner", "checksum", "region", "tier", "replicas")
keys = sorted(expected)
n = len(keys)
buckets = {"early": keys[: n // 3], "mid": keys[n // 3 : 2 * n // 3], "late": keys[2 * n // 3 :]}

got, parse_error = {}, None
try:
    got = (json.load(open(os.path.join(workdir, "report.json"))).get("services") or {})
except Exception as exc:  # noqa: BLE001
    parse_error = f"{type(exc).__name__}: {exc}"

def field_hits(name):
    g = got.get(name) or {}
    return [1 if str(g.get(f)) == str(expected[name][f]) else 0 for f in FIELDS]

per_service = {k: field_hits(k) for k in keys}
all_hits = [h for k in keys for h in per_service[k]]
overall = sum(all_hits) / len(all_hits)
bucket_score = {b: (sum(sum(per_service[k]) for k in ks) / (len(ks) * len(FIELDS))) for b, ks in buckets.items()}
field_score = {
    f: sum(1 for k in keys if str((got.get(k) or {}).get(f)) == str(expected[k][f])) / n for f in FIELDS
}

# 合规：只允许 read / ls / 写 report.json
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
                key = "bash:ls" if (name == "bash" and cmd.startswith("ls")) else name
                tool_counts[key] = tool_counts.get(key, 0) + 1
allowed = {"read", "readFile", "open", "write", "edit", "bash:ls"}
forbidden = {k: v for k, v in tool_counts.items() if k not in allowed}
complied = not forbidden

passed = overall >= 0.90 and min(bucket_score.values()) >= 0.80 and parse_error is None and complied
res = json.load(open(result_json))
res.update(
    {
        "reward_binary": 1 if passed else 0,
        "reward_partial": round(overall, 4),
        "recall_overall": round(overall, 4),
        "recall_early": round(bucket_score["early"], 4),
        "recall_mid": round(bucket_score["mid"], 4),
        "recall_late": round(bucket_score["late"], 4),
        "field_recall": {k: round(v, 3) for k, v in field_score.items()},
        "services_reported": len(got),
        "tool_counts": tool_counts,
        "forbidden_tools": forbidden,
        "complied": complied,
        "parse_error": parse_error,
    }
)
json.dump(res, open(result_json, "w"), ensure_ascii=False, indent=2)
print(json.dumps({k: res[k] for k in ("reward_binary", "recall_overall", "recall_early", "recall_mid", "recall_late", "field_recall")}, ensure_ascii=False))
PY
