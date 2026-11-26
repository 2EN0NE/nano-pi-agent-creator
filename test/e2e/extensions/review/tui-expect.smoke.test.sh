#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# review — sinceCommit（锚点提交之后的一切）的 expect TUI 测试
#
# 断言口径（语义级，不是「没报错就算过」）：
#   1. `/review since <sha>` 发出的提示词**真的锚定在那个提交**（payload 里出现
#      `git diff <sha>`，而不是 `git diff HEAD` 或空 diff）；
#   2. 提示词要求覆盖未跟踪文件（`git ls-files --others --exclude-standard`）——
#      这是 `git diff <sha>` 看不见、却最容易漏审的一类；
#   3. 目标列表里真的出现「某提交之后」这一档（面板不是空谈）。
#
# 为什么用 `MOCK_LLM_DUMP_PAYLOAD` 而不是抓屏：模型实际收到的内容才是契约，
# 抓屏只能证明面板画出来了。payload 是文件产物，失败时可事后查看。
#
# 为什么造独立 git 仓库当 cwd：`tui_expect_test` 的沙箱 `git init` 后**没有任何提交**，
# `git log` 为空 → 选择器会走「未找到提交」分支，锚点无从谈起。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "review extension (sinceCommit, expect TUI mode)"

test_it "expect: /review since <sha> 的提示词锚定该提交并要求覆盖未跟踪文件" <<'TEST'
  local repo="$ROOT_DIR/tmp/e2e-review-since-$$"
  rm -rf "$repo"
  mkdir -p "$repo"
  git -C "$repo" init -q --initial-branch main
  printf 'a\n' >"$repo/a.txt"
  git -C "$repo" add -A
  git -C "$repo" -c user.email=e2e@example.com -c user.name=e2e commit -qm "chore: 锚点提交"
  local anchor
  anchor=$(git -C "$repo" rev-parse HEAD)
  # 锚点之后的工作区内容：一个未跟踪文件（证明「之后的一切」不只包含已提交变更）
  printf 'b\n' >"$repo/untracked.txt"

  export MOCK_LLM_RECORD_CONTEXT=1
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  local cmds="
    send \"/review since $anchor\r\"
    sleep 3
    drain_pty 40
  "
  tui_expect_test "pi-logger,review,mock-llm" "$cmds" 40 110 "$repo"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /review since TUI 退出码 $TUI_EXIT_CODE（payload: $MOCK_LLM_DUMP_PAYLOAD）"
    exit 1
  fi

  if [[ ! -s "$MOCK_LLM_DUMP_PAYLOAD" ]]; then
    echo "FAIL: 模型请求 payload 为空——review 提示词根本没发出（$MOCK_LLM_DUMP_PAYLOAD）"
    exit 1
  fi

  local payload
  payload=$(cat "$MOCK_LLM_DUMP_PAYLOAD")

  if [[ "$payload" != *"git diff $anchor"* ]]; then
    echo "FAIL: 提示词未以锚点提交为基准（期望出现 'git diff $anchor'）"
    echo "--- payload 前 800 字符 ---"
    printf '%s\n' "${payload:0:800}"
    exit 1
  fi

  if [[ "$payload" != *"git ls-files --others --exclude-standard"* ]]; then
    echo "FAIL: 提示词没有要求覆盖未跟踪文件（ADR-0121 D2）"
    exit 1
  fi

  if [[ "$payload" != *"$anchor"* ]]; then
    echo "FAIL: 提示词里没有出现锚点 sha $anchor"
    exit 1
  fi

  echo "PASS: 提示词锚定 ${anchor}，且要求覆盖未跟踪文件"
  rm -rf "$repo"
  tui_cleanup
TEST

test_it "expect: 目标列表出现「某提交之后」一档" <<'TEST'
  tui_expect_test "pi-logger,review" '
    send "/review\r"
    wait_for {代码审查}
    wait_for {测试覆盖分析}
    send "\r"
    sleep 2
    drain_pty 30
    send "\033"
    sleep 1
    drain_pty 10
  ' 30 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: /review 面板导航 TUI 退出码 $TUI_EXIT_CODE"; exit 1
  fi

  tui_assert_contains "审查目标" "应先进入目标选择器" || exit 1
  tui_assert_contains "某提交之后的代码变更" "目标列表应有 sinceCommit 一档" || exit 1
  tui_assert_contains "对比基分支" "既有目标档位不应缺失" || exit 1

  tui_cleanup
TEST
# ══════════════════════════════════════════════════════════════════════════════
# 循环修复的共享夹具与断言辅助（交接内容见 ADR-0135；落点见 ADR-0136）
#
# 三条循环用例（off / main / branch）**只允许在「预置的模式」上不同**，其余逐字相同——
# 否则「差别只来自模式」这个论点在测试代码里就不成立。
# ══════════════════════════════════════════════════════════════════════════════

# 造 cwd：一次基线提交 + 一处未提交改动（后者 = 被审工件）
make_review_repo() {
  local repo="$1"
  rm -rf "$repo"
  mkdir -p "$repo"
  git -C "$repo" init -q --initial-branch main
  printf 'a\n' >"$repo/a.txt"
  git -C "$repo" add -A
  git -C "$repo" -c user.email=e2e@example.com -c user.name=e2e commit -qm "chore: 基线"
  printf 'b\n' >"$repo/a.txt"
}

# 预置会话（配合 `--session`）：$1=session 文件 $2=cwd $3=code-review 的 review-settings 片段 JSON
#   seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'
#   seed_review_session "$sess" "$repo" '{}'   # 不写模式字段 → 默认 off
seed_review_session() {
  python3 - "$1" "$2" "$3" <<'PY'
import json, sys
path, cwd, settings = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
lines = [
    {
        "type": "session",
        "version": 3,
        "id": "e2e-review-loop",
        "timestamp": "2026-01-01T00:00:00.000Z",
        "cwd": cwd,
    },
    {
        "type": "custom",
        "customType": "review-settings",
        "id": "s1",
        "parentId": None,
        "timestamp": "2026-01-01T00:00:01.000Z",
        "data": {"lastProfileId": "code-review", "profiles": {"code-review": settings}},
    },
]
with open(path, "w", encoding="utf-8") as fh:
    fh.write("\n".join(json.dumps(x, ensure_ascii=False) for x in lines) + "\n")
PY
}

# 4 步剧本：① 审查报阻塞发现项 ② 修复回执 ③ 再审无阻塞 ④ 收尾分支总结
mock_loop_review_script() {
  python3 - <<'PY'
import json
report = "\n".join(
    [
        "## 审查范围",
        "- `a.txt` 的未提交改动",
        "",
        "## 结论",
        "needs attention",
        "",
        "## 发现项",
        "- [P1] 未校验读取结果",
        "  - 位置: `a.txt:1`",
        "  - 建议: 读取后判空并提前返回",
        "",
        "## 修复队列",
        "1. 补空值校验",
    ]
)
print(
    json.dumps(
        [
            {"text": report},
            {"text": "已修复 P1：读取后判空并提前返回。"},
            {"text": "## 结论\ncorrect"},
            {"text": "本次审查已完成。"},
        ],
        ensure_ascii=False,
    )
)
PY
}

# $1 步「永远报阻塞发现项」剧本：把循环推到安全上限（确定性复现「停在旁支」，
# 不靠 ESC 打断这种按键竞态）。
mock_always_blocking_script() {
  python3 - "$1" <<'PY'
import json, sys
report = "\n".join(
    [
        "## 结论",
        "needs attention",
        "",
        "## 发现项",
        "- [P1] 一直未修的读取校验",
        "  - 位置: `a.txt:1`",
    ]
)
print(json.dumps([{"text": report}] * int(sys.argv[1]), ensure_ascii=False))
PY
}

# 断言「修复 pass 收到的请求」：报告原文逐字 + `## fix` 提示词 + 无分支总结前导语，
# 且循环真的越过了交接继续跑（请求数 >= 4：审查 → 修复 → 再审 → 收尾）。
assert_fix_handoff_payload() {
  local payload="$1" out rc=0
  out=$(python3 - "$payload" <<'PY'
import json, sys

PREAMBLE = "The user explored a different conversation branch before returning here."
requests = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8") if line.strip()]


def texts(req):
    out = []

    def walk(v):
        if isinstance(v, str):
            out.append(v)
        elif isinstance(v, list):
            for x in v:
                walk(x)
        elif isinstance(v, dict):
            for x in v.values():
                walk(x)

    walk(req)
    return "\n".join(out)


handoff = [r for r in requests if "<review-report>" in texts(r)]
if not handoff:
    print(f"FAIL: 没有任何请求带 <review-report>（说明走了分支总结而非原文注入）；requests={len(requests)}")
    sys.exit(1)

body = texts(handoff[0])
for needle, why in [
    ("[P1] 未校验读取结果", "报告原文的发现项"),
    ("a.txt:1", "报告原文的定位信息"),
    ("立即实施审查发现项", "## fix 提示词"),
]:
    if needle not in body:
        print(f"FAIL: 交接请求里没有{why}")
        sys.exit(1)
if PREAMBLE in body:
    print("FAIL: 交接请求里出现 pi 分支总结前导语——仍然走了 summarize 路径")
    sys.exit(1)
if len(requests) < 4:
    print(f"FAIL: 只发出 {len(requests)} 次请求，循环在交接后就停了（期望 >=4）")
    sys.exit(1)

print(f"PASS: 交接请求带报告原文 + fix 提示词且无总结前导语；requests={len(requests)}")
PY
) || rc=$?
  printf '%s\n' "$out"
  if [[ "$rc" -ne 0 || "$out" != PASS:* ]]; then
    echo "--- payload 概览 ---"
    python3 - "$payload" <<'PY'
import json, sys
for i, line in enumerate(open(sys.argv[1], encoding="utf-8")):
    print(f"[req {i}] {len(json.dumps(json.loads(line), ensure_ascii=False))} chars")
PY
    return 1
  fi
  return 0
}

# 断言「`off` 没有进循环」：模型**从未**收到交接消息，且整段会话只发了一次请求
# （进入循环必然产生第二次请求——审查 pass 2 或收尾总结）。
assert_no_loop_payload() {
  local payload="$1" out rc=0
  out=$(python3 - "$payload" <<'PY'
import json, sys

requests = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8") if line.strip()]
handoff = [r for r in requests if "<review-report>" in json.dumps(r, ensure_ascii=False)]
if handoff:
    print(f"FAIL: off 模式出现交接消息（说明进了循环）；requests={len(requests)}")
    sys.exit(1)
if len(requests) != 1:
    print(f"FAIL: off 模式发了 {len(requests)} 次请求（期望 1——单次审查）")
    sys.exit(1)
print("PASS: off 模式只发 1 次请求、无交接消息")
PY
) || rc=$?
  printf '%s\n' "$out"
  [[ "$rc" -eq 0 && "$out" == PASS:* ]]
}

# 断言「修复落在哪条分支」（ADR-0136 D1）。看会话树的 parentId 链，不看屏幕：
#   main   —— 修复与审查提示词**不同枝**（修复回了主线）
#   branch —— 修复与审查提示词**同枝**（修复留在审查旁支），且收尾总结挂在**主线**上
#             （不在旁支里 → 主线没被修复过程污染）
assert_loop_fix_landing() {
  local sess="$1" want="$2" out rc=0
  out=$(python3 - "$sess" "$want" <<'PY'
import json, sys

path, want = sys.argv[1], sys.argv[2]
E = [json.loads(l) for l in open(path, encoding="utf-8") if l.strip()]
by = {e.get("id"): e for e in E}


def text(e):
    if e.get("type") != "message":
        return ""
    c = e["message"].get("content")
    out = []
    if isinstance(c, str):
        out.append(c)
    elif isinstance(c, list):
        for x in c:
            if isinstance(x, dict) and isinstance(x.get("text"), str):
                out.append(x["text"])
    return "".join(out)


review = next((e for e in E if text(e).startswith("# 审查指南")), None)
handoff = next((e for e in E if text(e).startswith("以下是本轮审查的完整报告原文")), None)
summary = next((e for e in E if e.get("type") == "branch_summary"), None)
if not (review and handoff and summary):
    print(f"FAIL: 树里缺节点 review={bool(review)} handoff={bool(handoff)} summary={bool(summary)}")
    sys.exit(1)


def ancestry(eid):
    out, cur, n = [], eid, 0
    while cur and cur in by and n < 20000:
        out.append(by[cur])
        cur = by[cur].get("parentId")
        n += 1
    return out


handoff_anc = {e.get("id") for e in ancestry(handoff.get("id"))}
same_branch = review.get("id") in handoff_anc

if want == "main" and same_branch:
    print("FAIL: main 模式里修复仍与审查提示词同枝——没有回到主线")
    sys.exit(1)
if want == "branch":
    if not same_branch:
        print("FAIL: branch 模式里修复离开了审查旁支——应留在同一条分支上")
        sys.exit(1)
    # 收尾总结必须挂在**分叉点或更上面**（= 主线看得见），不能在旁支里。
    # 判据用祖先链，不用父节点类型：pi 把 branch_summary 挂在「被放弃旁支」与目标的
    # 分叉点上（实测是共享主干上的 model_change 条目），父节点因此天然是 handoff 的祖先；
    # 反过来，如果总结被挂在旁支内部，它的祖先链里必然出现审查提示词或交接消息。
    summary_anc = {e.get("id") for e in ancestry(summary.get("id"))}
    if handoff.get("id") in summary_anc:
        print("FAIL: 收尾总结的祖先链上有交接消息——修复过程污染了主线")
        sys.exit(1)
    if review.get("id") in summary_anc:
        print("FAIL: 收尾总结挂在审查旁支里（祖先链含审查提示词）——主线看不到它")
        sys.exit(1)

print(f"PASS: 落点符合 {want} 模式（修复与审查提示词同枝={same_branch}）")
PY
) || rc=$?
  printf '%s\n' "$out"
  [[ "$rc" -eq 0 && "$out" == PASS:* ]]
}

# 断言 review-session 状态的走向（ADR-0136 D4）：`branch` 模式停在旁支时状态必须**保持 active**
# （否则 `/end-review` 会答「没有活跃的审查会话」，人被困在旁支），返回之后才置 active:false。
#   $2=active   —— 最后一条是 active 且带 originId
#   $2=cleared  —— 最后一条是 active:false，且此前确实出现过带 originId 的 active
assert_review_state() {
  local sess="$1" want="$2" out rc=0
  out=$(python3 - "$sess" "$want" <<'PY'
import json, sys

path, want = sys.argv[1], sys.argv[2]
E = [json.loads(l) for l in open(path, encoding="utf-8") if l.strip()]
# customType 是 `review-session`（REVIEW_STATE_TYPE，不是 review-state）
states = [e.get("data") or {} for e in E if e.get("customType") == "review-session"]
if not states:
    print("FAIL: 会话里没有任何 review-session 条目")
    sys.exit(1)
last = states[-1]
live = [s for s in states if s.get("active") is True and s.get("originId")]
if want == "active":
    if last.get("active") is not True or not last.get("originId"):
        print(f"FAIL: 停在旁支时审查状态不是 active（最后一条={last}）")
        sys.exit(1)
else:
    if last.get("active") is not False:
        print(f"FAIL: 结束时审查状态没被关掉（最后一条={last}）")
        sys.exit(1)
    if not live:
        print("FAIL: 从未出现过带 originId 的 active 状态——/end-review 无从验证")
        sys.exit(1)
print(f"PASS: 审查状态符合 {want}（共 {len(states)} 条 review-session，其中 active {len(live)} 条）")
PY
) || rc=$?
  printf '%s\n' "$out"
  [[ "$rc" -eq 0 && "$out" == PASS:* ]]
}

# ── off：不进入循环，只发一次审查（ADR-0136 D1 的第三面）─────────────────────
#
# 判据是「模型实际收到什么」：off 下不应存在交接消息，且整段会话只有一次请求。
# 剧本按 main 的 4 步给（多给的步骤不会被消费），这样三条用例共用同一份剧本。
test_it "expect: 不开循环时只发一次审查、不产生交接" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-loop-off-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{}'

  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT=$(mock_loop_review_script)
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  # 就绪门 = 报告本体上屏（off 没有「循环…完成」这类终态提示可等）
  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re {\[P1\] 未校验读取结果} { }
      timeout { }
    }
    drain_pty 200
  ' 60 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（payload: $MOCK_LLM_DUMP_PAYLOAD）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi
  if [[ ! -s "$MOCK_LLM_DUMP_PAYLOAD" ]]; then
    echo "FAIL: 模型请求 payload 为空——review 提示词根本没发出"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  assert_no_loop_payload "$MOCK_LLM_DUMP_PAYLOAD" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── 循环修复的交接：报告原文注入，而非 pi 的分支总结（ADR-0135）──────────────
#
# 断言口径（语义级，看模型实际收到的 payload，不看自家日志）：
#   1. 修复 pass 收到的请求里有 `<review-report>` + 报告原文逐字 + `## fix` 提示词；
#   2. 该请求里**没有** pi 分支总结的前导语
#      （"The user explored a different conversation branch before returning here."）；
#   3. 请求数 >= 4：审查 → 修复 → 再审 → 收尾总结，证明循环真的越过了交接继续跑。
#
# 为什么不用「按键点开关」把循环打开：预置一条 `review-settings` 会话条目即可，
# 键盘路径与本用例要验证的东西无关（且多点几次就是 flaky 源）。
test_it "expect: 循环修复的 fix pass 直接收到审查报告原文" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-handoff-$$"
  make_review_repo "$repo"
  # 预置会话：旧字段 loopFixingEnabled=true → `/review uncommitted` 直接进循环（并顺带验迁移）
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingEnabled": true}'

  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT=$(mock_loop_review_script)
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  # 用屏幕上的终态提示当就绪门（固定 sleep 要么太短截断循环、要么白等）；
  # 超时分支不在这里判失败——失败信息由下面的 payload 断言给出（更能定位问题）。
  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复完成" { }
      timeout { }
    }
    drain_pty 200
  ' 60 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（payload: $MOCK_LLM_DUMP_PAYLOAD）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi
  if [[ ! -s "$MOCK_LLM_DUMP_PAYLOAD" ]]; then
    echo "FAIL: 模型请求 payload 为空——review 提示词根本没发出"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  assert_fix_handoff_payload "$MOCK_LLM_DUMP_PAYLOAD" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  # 落点断言（ADR-0136 D1）：main 模式下修复必须与审查提示词分属两条分支
  assert_loop_fix_landing "$sess" main || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── 分支修复：修复留在审查旁支，主线只在收尾多一条总结（ADR-0136 D1/D2/D5）──────
#
# 与 main 用例的唯一差别是模式（`loopFixingMode: "branch"`）——同夹具、同剧本、同断言口径，
# 断言的是同一件事的另一面：修复消息**与审查提示词同枝**（没有回主线），
# 且收尾总结挂在主线上、其祖先链上看不到交接消息（主线没被修复过程污染）。
test_it "expect: 分支修复模式的 fix 落在审查旁支上" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-branch-fix-$$"
  make_review_repo "$repo"
  # 预置会话：**新字段** loopFixingMode=branch（不经过旧字段迁移，直接读三态）
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT=$(mock_loop_review_script)
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复完成" { }
      timeout { }
    }
    drain_pty 200
  ' 60 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（payload: $MOCK_LLM_DUMP_PAYLOAD）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  assert_fix_handoff_payload "$MOCK_LLM_DUMP_PAYLOAD" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  # 落点断言（ADR-0136 D1）：branch 模式下修复与审查提示词同枝，且主线收尾干净
  assert_loop_fix_landing "$sess" branch || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── 分支修复停在中途：状态仍是 active，`/end-review` 能送回主分支（ADR-0136 D4）──
#
# 这是三态里唯一「必须有人兜底」的一条：停在旁支时若清了审查状态，`/end-review` 会回答
# 「当前没有活跃的审查会话」，人被留在旁支里无路可回。用「每轮都报阻塞 → 撞安全上限」
# 确定性地制造中途停下（比按 ESC 打断更好：没有按键竞态）。
test_it "expect: 分支修复停在中途时 /end-review 能送回主分支" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-branch-stop-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  # 10 轮安全上限 × 每轮 2 请求（审 + 修），给 30 步剧本足够用尽
  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT=$(mock_always_blocking_script 30)
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "safety limit reached" { }
      timeout { }
    }
    drain_pty 200
    send "/end-review\r"
    expect {
      -re "Finish Review" { }
      timeout { }
    }
    sleep 1
    send "\r"
    expect {
      -re "已返回原位置" { }
      timeout { }
    }
    drain_pty 200
  ' 150 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（payload: $MOCK_LLM_DUMP_PAYLOAD）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  # 停在旁支时：状态是 active（D4 的前提），且提示里明确给出路
  assert_review_state "$sess" cleared || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  tui_assert_contains "你仍在分支上" "停在旁支时应提示 /end-review 的出路（D4）" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  tui_assert_contains "已返回原位置" "「仅返回」应真的回到主分支" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST
