#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# session-analytics — expect TUI 测试（tool / skill 两个能力视图）
#
# 断言口径不看「没崩就行」，而看真实语义：
#   1. 切到 tool 视图后表格出现真实工具名、err% 列与 top-tools 图例；
#   2. 切到 skill 视图后出现真实技能名、source 列与 top-skills 图例。
#
# 沙箱 $HOME 里没有历史会话，所以用 preset_home_dir（第 6 参数）预置一个带
# 工具调用 / 技能激活 / 目录清单的最小会话文件 —— 否则只能断言空表头，
# 那样连「读取路径能否命中目录清单」这类真逻辑都没被覆盖。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "session-analytics (expect TUI mode)"

test_it "expect: tool 与 skill 视图渲染真实工具/技能数据" <<'TEST'
  local preset ts sess_dir
  preset="$(mktemp -d)"
  ts="$(date -u +%Y-%m-%dT%H-%M-%S-000Z)"
  sess_dir="$preset/.pi/agent/sessions/--e2e-analytics--"
  mkdir -p "$sess_dir"

  python3 - "$sess_dir/${ts}_e2e.jsonl" <<'PY'
import json
import sys

skill_path = "/home/e2e/.pi/agent/skills/commit/SKILL.md"
lines = [
    {"type": "session", "id": "s", "cwd": "/tmp/e2e-analytics"},
    {
        "type": "custom",
        "customType": "skills-cache",
        "data": {
            "skills": [
                {
                    "name": "commit",
                    "filePath": skill_path,
                    "sourceInfo": {"source": "auto", "scope": "user"},
                }
            ]
        },
    },
    {
        "type": "message",
        "id": "m1",
        "parentId": None,
        "message": {
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": '<skill name="commit" location="' + skill_path + '">body…</skill>',
                }
            ],
        },
    },
    {
        "type": "message",
        "id": "m2",
        "parentId": "m1",
        "message": {
            "role": "assistant",
            "content": [
                {"type": "toolCall", "id": "t1", "name": "bash", "arguments": {"command": "echo hi"}},
                {"type": "toolCall", "id": "t2", "name": "read", "arguments": {"path": skill_path}},
            ],
        },
    },
    {
        "type": "message",
        "id": "m3",
        "parentId": "m2",
        "message": {
            "role": "toolResult",
            "toolCallId": "t1",
            "toolName": "bash",
            "content": [{"type": "text", "text": "hi"}],
            "isError": True,
        },
    },
]
for i in range(11):
    lines[3]["message"]["content"].append({"type": "toolCall", "id": f"extra-{i}", "name": f"zzz-fixture-tool-{i:02d}", "arguments": {}})
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    fh.write("\n".join(json.dumps(line) for line in lines) + "\n")
PY

  # 每一个按键都用 wait_for 等「该视图的独有文案」出现，而不是固定 sleep：
  # 固定 sleep + drain 会因渲染节流丢键（实测 5 个 j 只有 4 个生效，切不到 skill 视图）。
  # 因此下面每个 STEP_OK 都意味着该视图真的渲染出来了 —— 既是步骤轨迹也是断言。
  tui_expect_test "pi-logger,session-analytics" '
    puts "STEP_BEGIN 01-open /session-analytics 打开面板"
    send "/session-analytics\r"
    wait_for {Session breakdown}
    drain_pty 80
    puts "STEP_OK 01-open"

    puts "STEP_BEGIN 02-cwd j → cwd 视图"
    send "j"
    wait_for {Top directories \(30d palette\):}
    puts "STEP_OK 02-cwd"

    puts "STEP_BEGIN 03-dow j → dow 视图"
    send "j"
    wait_for {share of sessions by weekday}
    puts "STEP_OK 03-dow"

    puts "STEP_BEGIN 04-tod j → tod 视图"
    send "j"
    wait_for {time of day}
    puts "STEP_OK 04-tod"

    puts "STEP_BEGIN 05-tool j → tool 视图"
    send "j"
    wait_for {Top tools \(30d palette\):}
    wait_for {rows 1-8 of 13}
    puts "STEP_OK 05-tool"
    puts "STEP_BEGIN 05-page 能力表翻页"
    send "\033\[6~"
    wait_for {rows 6-13 of 13}
    after 180
    send "\033\[5~"
    wait_for {rows 1-8 of 13}
    puts "STEP_OK 05-page"

    puts "STEP_BEGIN 06-skill j → skill 视图"
    send "j"
    wait_for {Top skills \(30d palette\):}
    puts "STEP_OK 06-skill"

    puts "STEP_BEGIN 07-calls t → calls 口径"
    send "t"
    wait_for {skill activations/day}
    puts "STEP_OK 07-calls"

    puts "STEP_BEGIN 08-sort s → 倒过来（少到多）"
    send "s"
    wait_for {sort: calls asc}
    puts "STEP_OK 08-sort"
    puts "STEP_BEGIN 09-return 退出后可重新提交主输入命令"
    send "\033"
    sleep 0.5
    drain_pty 20
    send "/session-analytics\r"
    wait_for {Session breakdown}
    puts "STEP_OK 09-return"
    send "?"
    wait_for {Enter 回填}
    send "\r"
    wait_for {/session-analytics}
    send -- "-unsent"
    wait_for {/session-analytics-unsent}
    send "\025"
    puts "STEP_OK help-prefill"
    sleep 0.5
    drain_pty 20
  ' 60 120 "" "$preset" "--no-session"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL_MARKER step=expect reason=TUI_EXIT_CODE=$TUI_EXIT_CODE"
    grep -aE "STEP_BEGIN|STEP_OK|FAIL_MARKER" "$TUI_OUTPUT_FILE" 2>/dev/null | tail -10
    echo "FAIL: session-analytics TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  local plain
  plain=$(strip_ansi <"$TUI_OUTPUT_FILE")

  # ── tool 视图 ──────────────────────────────────────────────────────────────
  # 注意：TUI 输出里残留 OSC-8 超链接序列（`\e]8;;\a`），strip_ansi 不会清掉，
  # 因此每行行首可能带着非空白前缀 —— 所有断言都不加 `^` 锚点。
  if ! grep -qF "Top tools (30d palette):" <<<"$plain"; then
    echo "FAIL_MARKER step=05-tool reason=未见图例"
    echo "FAIL: 未见 tool 视图的 top-tools 图例"; exit 1
  fi
  echo "PASS: tool 视图图例渲染"

  if ! grep -qE "tool[[:space:]]+calls[[:space:]]+sess[[:space:]]+err%[[:space:]]+share[[:space:]]+first" <<<"$plain"; then
    echo "FAIL_MARKER step=05-tool reason=表头不符"
    echo "FAIL: tool 表头不是 tool/calls/sess/err%/share/first"; exit 1
  fi
  echo "PASS: tool 表头含 calls / sess / err% / share / first"

  # 预置数据：bash 1 次调用且 isError=true → calls=1 sess=1 err%=100%
  if ! grep -qE "bash[[:space:]]+1[[:space:]]+1[[:space:]]+100%" <<<"$plain"; then
    echo "FAIL_MARKER step=05-tool reason=bash 行数据不符"
    echo "FAIL: bash 行与预置数据不符（期望 1 / 1 / 100%）"
    grep -E "bash[[:space:]]+[0-9]" <<<"$plain" || true
    exit 1
  fi
  echo "PASS: err% 由 isError 正确计入（bash 1/1/100%）"

  # 未失败的 read 必须是 0%，不能把 err% 一律渲染成同一个值
  if ! grep -qE "read[[:space:]]+1[[:space:]]+1[[:space:]]+0%" <<<"$plain"; then
    echo "FAIL_MARKER step=05-tool reason=read err% 应为 0%"
    echo "FAIL: read 行 err% 应为 0%"
    grep -E "read[[:space:]]+[0-9]" <<<"$plain" || true
    exit 1
  fi
  echo "PASS: 未失败的调用 err% = 0%"

  # ── skill 视图 ─────────────────────────────────────────────────────────────
  if ! grep -qF "Top skills (30d palette):" <<<"$plain"; then
    echo "FAIL_MARKER step=06-skill reason=未见图例"
    echo "FAIL: 未见 skill 视图的 top-skills 图例"; exit 1
  fi
  echo "PASS: skill 视图图例渲染"

  if ! grep -qE "skill[[:space:]]+calls[[:space:]]+sess[[:space:]]+source[[:space:]]+share[[:space:]]+first" <<<"$plain"; then
    echo "FAIL_MARKER step=06-skill reason=表头不符"
    echo "FAIL: skill 表头不是 skill/calls/sess/source/share/first"; exit 1
  fi
  echo "PASS: skill 表头含 source 列"

  # 摘要行必须用技能激活数（marker 与目录校验读取的并集），而不是工具调用总数。
  if ! grep -qF "1 skill activations" <<<"$plain"; then
    echo "FAIL_MARKER step=07-calls reason=摘要行未用技能激活数"
    echo "FAIL: skill 视图摘要行应显示技能激活数"
    grep -F "Last 30 days:" <<<"$plain" || true
    exit 1
  fi
  if ! grep -qF "graph: skill activations/day" <<<"$plain"; then
    echo "FAIL_MARKER step=07-calls reason=图例仍为 calls/day"
    echo "FAIL: skill 视图的 graph 描述应为 skill activations/day"
    exit 1
  fi
  echo "PASS: skill 视图摘要行用技能激活数"

  # 同一会话里 marker + 目录校验过的读取是同一次激活 → calls=1 sess=1（并集，不叠加）；来源来自目录清单
  if ! grep -qE "commit[[:space:]]+1[[:space:]]+1[[:space:]]+auto" <<<"$plain"; then
    echo "FAIL_MARKER step=06-skill reason=commit 行数据不符"
    echo "FAIL: commit 行与预置数据不符（期望 calls=1 sess=1 source=auto）"
    grep -E "commit[[:space:]]+[0-9]" <<<"$plain" || true
    exit 1
  fi
  echo "PASS: 技能激活 = marker ∪ 目录校验读取（commit 1/1/auto）"

  # 能力表表尾：说明当前窗口 / 排序口径与方向。预置数据只有 1 个技能，
  # 因此技能视图没有翻页提示；工具视图的翻页在上面的 PTY 步骤验证。
  if ! grep -qE "rows 1-1 of 1 .*sort: calls asc" <<<"$plain"; then
    echo "FAIL_MARKER step=08-sort reason=表尾未反映升序"
    echo "FAIL: 按 s 后表尾应报 rows 1-1 of 1 · sort: calls asc"
    grep -E "rows [0-9]" <<<"$plain" || true
    exit 1
  fi
  echo "PASS: s 键切排序方向，表尾如实反映"

  rm -rf "$preset"
  tui_cleanup
TEST

# ──────────────────────────────────────────────────────────────────────────────
# 导出：按 `e` 落盘**全量快照**（CSV + 自述元数据 + 静态 HTML）
#
# 断言分层（都落在产物上，不看屏幕文本凑数）：
#   1. 面板回显导出目录（人要知道文件在哪）；
#   2. 目录里四件套齐全，`daily.csv` 行数 = 7+30+90 天（证明是**全量**而不是当前视图）；
#   3. `run-meta.json` 自述出处，且其指纹出现在 `index.html` 里（三份产物同源）。
# ──────────────────────────────────────────────────────────────────────────────

test_it "expect: e 导出全量快照（CSV + meta + 静态 HTML）" <<'TEST'
  local preset ts sess_dir
  preset="$(mktemp -d)"
  ts="$(date -u +%Y-%m-%dT%H-%M-%S-000Z)"
  sess_dir="$preset/.pi/agent/sessions/--e2e-export--"
  mkdir -p "$sess_dir"

  python3 - "$sess_dir/${ts}_e2e-export.jsonl" <<'PY'
import json
import sys

lines = [
    {"type": "session", "id": "s", "cwd": "/tmp/e2e-export"},
    {
        "type": "message",
        "id": "m1",
        "parentId": None,
        "message": {
            "role": "assistant",
            "content": [{"type": "toolCall", "id": "t1", "name": "bash", "arguments": {}}],
            "usage": {"input": 10, "output": 5, "totalTokens": 15, "cost": {"total": 0.25}},
        },
    },
]
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    fh.write("\n".join(json.dumps(line) for line in lines) + "\n")
PY

  tui_expect_test "pi-logger,session-analytics" '
    puts "STEP_BEGIN 01-open /session-analytics 打开面板"
    send "/session-analytics\r"
    wait_for {Session breakdown}
    drain_pty 80
    puts "STEP_OK 01-open"

    puts "STEP_BEGIN 02-export e 导出快照"
    send "e"
    wait_for {exported → }
    puts "STEP_OK 02-export"
  ' 60 120 "" "$preset" "--no-session"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL_MARKER step=expect reason=TUI_EXIT_CODE=$TUI_EXIT_CODE"
    grep -aE "STEP_BEGIN|STEP_OK|FAIL_MARKER" "$TUI_OUTPUT_FILE" 2>/dev/null | tail -10
    echo "FAIL: session-analytics 导出用例 TUI 退出码 $TUI_EXIT_CODE"; exit 1
  fi

  local plain
  plain=$(strip_ansi <"$TUI_OUTPUT_FILE")
  if ! grep -qF "exported → " <<<"$plain"; then
    echo "FAIL_MARKER step=02-export reason=面板未回显导出路径"
    echo "FAIL: 按 e 后面板应回显 exported → <绝对路径>"
    grep -E "export|Session breakdown" <<<"$plain" | tail -5 || true
    exit 1
  fi
  echo "PASS: 面板回显导出绝对路径"

  local exports_dir="$HOME/.pi/agent/extensions-data/session-analytics/exports"
  if [[ ! -d "$exports_dir" ]]; then
    echo "FAIL_MARKER step=02-export reason=导出目录不存在 ($exports_dir)"
    exit 1
  fi

  local newest
  newest=$(ls -1d "$exports_dir"/*/ 2>/dev/null | sort | tail -1)
  if [[ -z "$newest" ]]; then
    echo "FAIL_MARKER step=02-export reason=没有时间戳目录"
    exit 1
  fi
  newest="${newest%/}"

  local f
  for f in daily.csv breakdown.csv run-meta.json index.html; do
    if [[ ! -s "$newest/$f" ]]; then
      echo "FAIL_MARKER step=02-export reason=缺文件 $f"
      echo "FAIL: 导出目录缺少 $f（内容: $(ls -1 "$newest"))"
      exit 1
    fi
  done
  echo "PASS: 导出台账四件套齐全（CSV ×2 + meta + HTML）"

  # 全量快照：daily.csv = 7+30+90 天 + 表头。若只导当前视图/当前窗口，这里会远小于 128。
  local rows
  rows=$(wc -l <"$newest/daily.csv" | tr -d ' ')
  if [[ "$rows" -ne 128 ]]; then
    echo "FAIL_MARKER step=02-export reason=daily.csv 行数 $rows ≠ 128（非全量快照）"
    exit 1
  fi
  echo "PASS: daily.csv 覆盖 127 个窗口日（7/30/90 全量）"

  # 元数据自述 + 三产物同源：指纹同时出现在 meta 与 HTML
  local fingerprint today
  fingerprint=$(python3 - "$newest/run-meta.json" <<'PY'
import json, re, sys
meta = json.load(open(sys.argv[1]))
assert meta["source"]["sessionsRoot"].endswith("/.pi/agent/sessions"), meta["source"]
assert meta["source"]["filesScanned"] >= 1, meta["source"]
assert [w["days"] for w in meta["windows"]] == [7, 30, 90], meta["windows"]
# 插件版本必须真的读出来：读不到时 runner 会降级成 "unknown"（只留 warn），
# 这里断言它没降级 —— 否则元数据会长期缺一项而无人发现。
assert re.match(r"^\d+\.\d+\.\d+", meta["plugin"]["version"]), meta["plugin"]
assert meta["scannedAt"] and meta["scannedAt"] <= meta["exportedAt"], meta
print(meta["fingerprint"])
PY
) || {
    echo "FAIL_MARKER step=02-export reason=run-meta.json 内容不符"
    cat "$newest/run-meta.json"
    exit 1
  }
  if ! grep -qF "$fingerprint" "$newest/index.html"; then
    echo "FAIL_MARKER step=02-export reason=HTML 未携带快照指纹"
    echo "FAIL: index.html 里找不到 run-meta.json 的指纹 $fingerprint（三份产物不同源）"
    exit 1
  fi
  echo "PASS: run-meta.json 自述出处，指纹在 index.html 中一致"

  # HTML 不变量：单文件自足，不含外部请求
  if grep -qiE "https?://|<script" "$newest/index.html"; then
    echo "FAIL_MARKER step=02-export reason=HTML 含外部请求或脚本"
    exit 1
  fi
  echo "PASS: index.html 单文件自足（零外部请求、零 JS）"

  rm -rf "$preset"
  tui_cleanup
TEST

# ──────────────────────────────────────────────────────────────────────────────
# 版本快照（ADR-0165 D2）：session_start 把「工具/技能 → 版本」写进会话文件
#
# 这个用例**故意不加 `--no-session`**：它验证的正是会话持久化产物 —— 沙箱 HOME 的
# 会话 jsonl 里必须出现 `session-analytics:versions` 快照条目；且 `/reload` 后版本
# 未变时不重复追加（去重）。这正是「调试/测试默认 --no-session」的唯一例外场景。
# ──────────────────────────────────────────────────────────────────────────────
test_it "expect: session_start 写入版本快照，/reload 同版本不重复写" <<'TEST'
  tui_expect_test "pi-logger,session-analytics" '
    puts "STEP_BEGIN 01-boot 启动并打开面板"
    send "/session-analytics\r"
    wait_for {Session breakdown}
    drain_pty 80
    send "q"
    sleep 0.5
    puts "STEP_OK 01-boot"

    puts "STEP_BEGIN 01b-turn 发一条消息（会话文件在一次真实轮次后落盘）"
    send "hi\r"
    wait_for {Mock LLM is ready}
    puts "STEP_OK 01b-turn"

    puts "STEP_BEGIN 02-reload /reload 触发 session_start 重放"
    send "/reload\r"
    wait_for {Reloaded keybindings}
    sleep 1
    drain_pty 40
    puts "STEP_OK 02-reload"
  ' 40 120 "" "" ""

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL_MARKER step=expect reason=TUI_EXIT_CODE=$TUI_EXIT_CODE"
    grep -aE "STEP_BEGIN|STEP_OK|FAIL_MARKER" "$TUI_OUTPUT_FILE" 2>/dev/null | tail -10
    echo "FAIL: session-analytics 版本快照用例 TUI 退出码 $TUI_EXIT_CODE"; exit 1
  fi

  local sess_file
  sess_file=$(find "$TUI_TEST_HOME/home/.pi/agent/sessions" -name '*.jsonl' -type f 2>/dev/null | head -1)
  if [[ -z "$sess_file" ]]; then
    echo "FAIL_MARKER step=01-boot reason=沙箱会话文件不存在"
    find "$TUI_TEST_HOME/home/.pi" -maxdepth 4 2>/dev/null | head -20 || true
    exit 1
  fi

  if ! python3 - "$sess_file" <<'PY'
import json
import sys

snaps = []
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        obj = json.loads(line)
    except Exception:
        continue
    if obj.get("type") == "custom" and obj.get("customType") == "session-analytics:versions":
        snaps.append(obj.get("data") or {})

assert len(snaps) == 1, f"版本未变时 /reload 不应重复写快照，实际 {len(snaps)} 条"
snap = snaps[0]
assert snap.get("v") == 1, snap
assert isinstance(snap.get("tools"), dict), snap
assert isinstance(snap.get("skills"), dict), snap
assert isinstance(snap.get("builtins"), list), snap
print("snapshot tools=%d skills=%d builtins=%d" % (
    len(snap["tools"]), len(snap["skills"]), len(snap["builtins"])))
PY
  then
    echo "FAIL_MARKER step=01-boot reason=版本快照内容不符"
    exit 1
  fi
  echo "PASS: session_start 写出 session-analytics:versions 快照，且 /reload 同版本不重复写"

  tui_cleanup
TEST
