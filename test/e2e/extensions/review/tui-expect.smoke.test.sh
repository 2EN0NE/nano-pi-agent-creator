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
  # `git init` 半途失败（实测：沙箱拒写 .git 模板 → 只留下 description/hooks/info）时，git 会
  # 沿路向上找到外层仓库：随后的 `add -A` / `commit` 会落到开发者 worktree 上，把工作区
  # 一起暂存甚至提交。这里当场判死，绝不让半初始化的仓库冒充独立仓库。
  if [[ "$(git -C "$repo" rev-parse --show-toplevel 2>/dev/null)" != "$(cd "$repo" && pwd -P)" ]]; then
    echo "FAIL: $repo 不是独立仓库（git init 未完成）——中止，避免 add -A/commit 落到外层仓库" >&2
    return 1
  fi
  printf 'a\n' >"$repo/a.txt"
  git -C "$repo" add -A
  git -C "$repo" -c user.email=e2e@example.com -c user.name=e2e commit -qm "chore: 基线"
  printf 'b\n' >"$repo/a.txt"
}

# 预置会话（配合 `--session`）：$1=session 文件 $2=cwd $3=code-review 的 review-settings 片段 JSON
#   seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'
#   seed_review_session "$sess" "$repo" '{}'   # 不写模式字段 → 取默认值 branch（ADR-0153 D4）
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
# 且循环真的越过了交接继续跑（请求数 == 3：审查 → 修复 → 再审；**收尾不再调 LLM**，ADR-0146 D6）。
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
if len(requests) != 3:
    print(f"FAIL: 发出 {len(requests)} 次请求（期望 3：审查 → 修复 → 再审；收尾不调模型）")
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
# 收敛收尾不再调 pi 分支总结（ADR-0146 D6）：树里应出现会话内报告 entry，而不是 branch_summary
report = next((e for e in E if e.get("customType") == "review-loop-report"), None)
if not (review and handoff and report):
    print(f"FAIL: 树里缺节点 review={bool(review)} handoff={bool(handoff)} report={bool(report)}")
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
    # 报告必须落在**主线上**（收敛后已返回），不能在旁支里——否则用户主线上看不到痕迹。
    report_anc = {e.get("id") for e in ancestry(report.get("id"))}
    if review.get("id") in report_anc:
        print("FAIL: 报告挂在审查旁支里（祖先链含审查提示词）——主线看不到它")
        sys.exit(1)
    if handoff.get("id") in report_anc:
        print("FAIL: 报告的祖先链上有交接消息——说明没回主线就写了报告")
        sys.exit(1)

print(f"PASS: 落点符合 {want} 模式（修复与审查提示词同枝={same_branch}）")
PY
) || rc=$?
  printf '%s\n' "$out"
  [[ "$rc" -eq 0 && "$out" == PASS:* ]]
}

# 断言 review-session 状态的走向（ADR-0136 D4）：`branch` 模式停在旁支时状态必须**保持 active**
# （否则 `/review-end` 会答「没有活跃的审查会话」，人被困在旁支），返回之后才置 active:false。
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
        print("FAIL: 从未出现过带 originId 的 active 状态——/review-end 无从验证")
        sys.exit(1)
print(f"PASS: 审查状态符合 {want}（共 {len(states)} 条 review-session，其中 active {len(live)} 条）")
PY
) || rc=$?
  printf '%s\n' "$out"
  [[ "$rc" -eq 0 && "$out" == PASS:* ]]
}

# 断言「报告进了会话、但没进上下文」（ADR-0146 D1/D2/D6/D7）：
#   - 会话里有 review-loop-report，outcome=converged，两轮的计数与判定依据正确；
#   - 模型 payload 里没有任何报告正文（报告是给人看的，不是给模型的）；
#   - 收敛收尾没有额外请求（截止在第 3 次：审查 → 修复 → 再审），且全程无分支总结前导语。
assert_loop_report_converged() {
  local sess="$1" payload="$2" out rc=0
  out=$(python3 - "$sess" "$payload" <<'PY'
import json, sys

sess, payload = sys.argv[1], sys.argv[2]
E = [json.loads(l) for l in open(sess, encoding="utf-8") if l.strip()]
reports = [e for e in E if e.get("customType") == "review-loop-report"]
if len(reports) != 1:
    print(f"FAIL: review-loop-report 条目数={len(reports)}（期望 1）")
    sys.exit(1)
data = reports[0].get("data") or {}
if data.get("outcome") != "converged":
    print(f"FAIL: outcome={data.get('outcome')}（期望 converged）")
    sys.exit(1)
if data.get("passesUsed") != 2 or len(data.get("passes") or []) != 2:
    print(f"FAIL: passesUsed={data.get('passesUsed')} passes={len(data.get('passes') or [])}（期望 2/2）")
    sys.exit(1)
first, second = data["passes"]
if first.get("blocking") is not True or first.get("basis") != "tag" or first["counts"].get("P1") != 1:
    print(f"FAIL: 第一轮记录不对：{first}")
    sys.exit(1)
if second.get("blocking") is not False:
    print(f"FAIL: 第二轮应为无阻塞：{second}")
    sys.exit(1)
if data.get("remaining"):
    print(f"FAIL: 收敛时 remaining 应为空，实际 {data.get('remaining')}")
    sys.exit(1)
if data.get("mode") != "branch":
    print(f"FAIL: mode={data.get('mode')}（期望 branch）")
    sys.exit(1)
if any(e.get("type") == "branch_summary" for e in E):
    print("FAIL: 收敛收尾仍然产生了 branch_summary（应改为 summarize:false）")
    sys.exit(1)

requests = [json.loads(l) for l in open(payload, encoding="utf-8") if l.strip()]
blob = "\n".join(json.dumps(r, ensure_ascii=False) for r in requests)
if "review-loop-report" in blob or "── review" in blob:
    print("FAIL: 报告正文出现在模型请求里——它不该进上下文")
    sys.exit(1)
PREAMBLE = "The user explored a different conversation branch before returning here."
if PREAMBLE in blob:
    print("FAIL: 请求里出现分支总结前导语")
    sys.exit(1)
if len(requests) != 3:
    print(f"FAIL: 请求数={len(requests)}（期望 3：审查 → 修复 → 再审，收尾不调模型）")
    sys.exit(1)
print(f"PASS: 报告 outcome=converged，2 轮记录正确；payload 无报告正文、无总结前导语；requests={len(requests)}")
PY
) || rc=$?
  printf '%s\n' "$out"
  [[ "$rc" -eq 0 && "$out" == PASS:* ]]
}

# 断言「未收敛也产出报告，且列出剩余条目」（ADR-0146 D7）：
# 报告是用户事后唯一能回看的东西，跑满上限恰恰是最需要它的场合。
assert_loop_report_not_converged() {
  local sess="$1" out rc=0
  out=$(python3 - "$sess" <<'PY'
import json, sys

E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e for e in E if e.get("customType") == "review-loop-report"]
if len(reports) != 1:
    print(f"FAIL: review-loop-report 条目数={len(reports)}（期望 1）")
    sys.exit(1)
data = reports[0].get("data") or {}
if data.get("outcome") != "not-converged":
    print(f"FAIL: outcome={data.get('outcome')}（期望 not-converged）")
    sys.exit(1)
if not data.get("remaining"):
    print("FAIL: 未收敛报告没有列出剩余阻塞条目")
    sys.exit(1)
if not str(data["remaining"][0]).startswith("- [P1]"):
    print(f"FAIL: 剩余条目不是原文引用：{data['remaining'][0]}")
    sys.exit(1)
if data.get("passesUsed") != data.get("maxPasses"):
    print(f"FAIL: passesUsed={data.get('passesUsed')} maxPasses={data.get('maxPasses')}（未收敛应跑满）")
    sys.exit(1)
print(f"PASS: 未收敛报告 outcome=not-converged，剩余 {len(data['remaining'])} 条，跑满 {data.get('passesUsed')} 轮")
PY
) || rc=$?
  printf '%s\n' "$out"
  [[ "$rc" -eq 0 && "$out" == PASS:* ]]
}

# ── 基础设施故障：同分支退避重试耗尽后自动回主线并清状态（ADR-0147 D1/D2/D4 修订）──
#
# 判据是「人在哪」「状态是什么」「是否先在同分支重试」「/review resume 是否回到原旁支」：
# 使用不触发 Pi 内置短重试的熔断错误文案（避开 503/upstream 等内置关键词），让错误直达
# review 的同分支退避逻辑：原地重试 2 次仍失败后自动回主线、清状态、在主线恢复点留下
# `branchLeafId`，随后 `/review resume` 跳回原审查旁支发短续跑提示并收敛。
test_it "expect: 模型报错后原地重试耗尽回主线，/review resume 跳回原旁支继续并收敛" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-infra-error-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  export PI_REVIEW_ERROR_RETRY_DELAYS_MS="150,250"
  export MOCK_LLM_RECORD_CONTEXT=1
  export MOCK_LLM_TOOL_SCRIPT
  # 3 次报错（首轮 + 2 次原地重试）→ 回主线；第 4 次供 `/review resume` 跳回原旁支后收敛
  MOCK_LLM_TOOL_SCRIPT='[{"stopReason":"error","errorMessage":"mock circuit breaker open"},{"stopReason":"error","errorMessage":"mock circuit breaker open"},{"stopReason":"error","errorMessage":"mock circuit breaker open"},{"text":"## 结论\ncorrect"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复失败" { }
      timeout { }
    }
    sleep 1
    send "/review resume\r"
    expect {
      -re "循环修复完成" { }
      timeout { }
    }
    drain_pty 200
  ' 60 110 "$repo" "" "--session $sess"
  unset PI_REVIEW_ERROR_RETRY_DELAYS_MS

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（payload: $MOCK_LLM_DUMP_PAYLOAD）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  tui_assert_contains "已返回主分支" "基础设施故障应自动回主线（ADR-0147 D1）" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  assert_review_state "$sess" cleared || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  python3 - "$sess" "$MOCK_LLM_DUMP_PAYLOAD" <<'PY' || {
import json, sys
E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e.get("data") or {} for e in E if e.get("customType") == "review-loop-report"]
if [r.get("outcome") for r in reports] != ["infra-error", "converged"]:
    print(f"FAIL: reports outcomes={[r.get('outcome') for r in reports]}（期望 ['infra-error', 'converged']）")
    sys.exit(1)
first_report, final_report = reports[0], reports[1]
if "circuit breaker" not in str(first_report.get("failureDetail")) or "已原地重试 2 次" not in str(first_report.get("failureDetail")):
    print(f"FAIL: failureDetail 未体现原因或原地重试次数：{first_report.get('failureDetail')}")
    sys.exit(1)
if final_report.get("runId") != first_report.get("runId") or final_report.get("passesUsed") != 1 or final_report.get("resumedCount") != 1:
    print(f"FAIL: final_report={final_report}")
    sys.exit(1)
states = [e.get("data") or {} for e in E if e.get("customType") == "review-loop-state"]
if not any(s.get("branchLeafId") for s in states):
    print(f"FAIL: 主线补写恢复点缺少 branchLeafId：{states}")
    sys.exit(1)
reqs = [json.loads(l) for l in open(sys.argv[2], encoding="utf-8") if l.strip()]
if len(reqs) != 4:
    print(f"FAIL: 模型请求数={len(reqs)}（期望 4：首轮 + 2 次原地重试 + resume 原旁支续跑）")
    sys.exit(1)
if "继续完成本次审查" not in json.dumps(reqs[3], ensure_ascii=False):
    print("FAIL: 第 4 次请求（/review resume）不是跳回原旁支的短续跑提示")
    sys.exit(1)
print("PASS: 原地重试耗尽回主线写 branchLeafId，/review resume 跳回原旁支继续并 1 轮收敛")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── 同分支报错瞬时恢复：首次熔断报错后原地退避重试成功，不弃枝、直接收敛 ────────
test_it "expect: 审查轮瞬时报错后原地退避重试成功并直接收敛" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-error-retry-ok-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  export PI_REVIEW_ERROR_RETRY_DELAYS_MS="150,250"
  export MOCK_LLM_RECORD_CONTEXT=1
  export MOCK_LLM_TOOL_SCRIPT='[{"stopReason":"error","errorMessage":"mock circuit breaker open"},{"text":"## 结论\ncorrect"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复完成" { }
      timeout { }
    }
    drain_pty 200
  ' 60 110 "$repo" "" "--session $sess"
  unset PI_REVIEW_ERROR_RETRY_DELAYS_MS

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（同分支原地重试成功）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  python3 - "$sess" "$MOCK_LLM_DUMP_PAYLOAD" <<'PY' || {
import json, sys
E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e.get("data") or {} for e in E if e.get("customType") == "review-loop-report"]
if len(reports) != 1 or reports[0].get("outcome") != "converged":
    print(f"FAIL: reports={reports}")
    sys.exit(1)
if reports[0].get("passesUsed") != 1:
    print(f"FAIL: passesUsed={reports[0].get('passesUsed')}（期望 1，原地重试不重复计轮）")
    sys.exit(1)
reqs = [json.loads(l) for l in open(sys.argv[2], encoding="utf-8") if l.strip()]
if len(reqs) != 2:
    print(f"FAIL: 模型请求数={len(reqs)}（期望 2：首次报错 + 原地续跑成功）")
    sys.exit(1)
req2_text = json.dumps(reqs[1], ensure_ascii=False)
if "继续完成本次审查" not in req2_text:
    print("FAIL: 第 2 次请求不是同分支短续跑提示")
    sys.exit(1)
print("PASS: 审查轮瞬时报错后原地退避重试成功，1 轮收敛")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── 输出被截断（length）：续写后仍超限时按 output-truncated 自动回主线 ────────
test_it "expect: 输出被截断（length）后也自动回到主线" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-length-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT='[{"stopReason":"length","text":"## Verdict\nneeds att"},{"stopReason":"length","text":"## Verdict\nneeds att"},{"stopReason":"length","text":"## Verdict\nneeds att"},{"stopReason":"length","text":"## Verdict\nneeds att"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "输出截断停止" { }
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

  tui_assert_contains "已返回主分支" "length 也应自动回主线（ADR-0147 D1）" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  assert_review_state "$sess" cleared || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  python3 - "$sess" <<'PY' || {
import json, sys
E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e for e in E if e.get("customType") == "review-loop-report"]
if len(reports) != 1:
    print(f"FAIL: 报告条目数={len(reports)}（期望 1）")
    sys.exit(1)
data = reports[0].get("data") or {}
if data.get("outcome") != "output-truncated":
    print(f"FAIL: outcome={data.get('outcome')}（期望 output-truncated）")
    sys.exit(1)
if "length" not in str(data.get("failureDetail")):
    print(f"FAIL: failureDetail 没说明是截断：{data.get('failureDetail')}")
    sys.exit(1)
print("PASS: 截断归入 output-truncated 且自动回主线，原因可见")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── 用户中止：留在旁支并保持状态（ADR-0147 D1）──────────────────────────────
#
# 与上一条的唯一差别是停止原因（aborted）。中止是用户的意图，插件不擅自导航——
# 但必须保持状态 active，否则 `/review-end` 会答「没有活跃的审查会话」，人被困住。
test_it "expect: 中止后留在审查旁支且状态保持 active" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-aborted-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT='[{"stopReason":"aborted"},{"stopReason":"aborted"},{"stopReason":"aborted"},{"stopReason":"aborted"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复已中止" { }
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

  assert_review_state "$sess" active || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  python3 - "$sess" <<'PY' || {
import json, sys
E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e for e in E if e.get("customType") == "review-loop-report"]
if len(reports) != 1:
    print(f"FAIL: 报告条目数={len(reports)}（期望 1）")
    sys.exit(1)
data = reports[0].get("data") or {}
if data.get("outcome") != "aborted":
    print(f"FAIL: outcome={data.get('outcome')}（期望 aborted）")
    sys.exit(1)
print("PASS: 中止报告 outcome=aborted，且状态保持 active")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── off：不进入循环，只发一次审查（ADR-0136 D1 的第三面）─────────────────────
#
# 判据是「模型实际收到什么」：off 下不应存在交接消息，且整段会话只有一次请求。
# 剧本按 main 的 4 步给（多给的步骤不会被消费），这样三条用例共用同一份剧本。
test_it "expect: 不开循环时只发一次审查、不产生交接" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-loop-off-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "off"}'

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

# ── 默认模式与列表页状态（ADR-0153 D4/D5）───────────────────────────────────
#
# 两层断言，都不依赖模型：
#   1. 会话里**没有**模式记录时，`/review setting` 报「模式：分支修复」与「默认值」——默认值就是分支修复，
#      且它被显式标成默认值（不是「已显式设置」，那会让「某个提交」档从降级变拦截，D4 修订）；
#   2. 目标列表的「设置」入口行自带当前模式与上限，不必进二级页确认（D5 的可观测面）。
test_it "expect: 未记录模式时默认分支修复，且列表页直接显示当前模式" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-default-mode-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{}'

  tui_expect_test "pi-logger,review" '
    send "/review setting\r"
    wait_for {循环策略}
    sleep 1
    drain_pty 20
    send "/review\r"
    wait_for {代码审查}
    send "\r"
    sleep 2
    drain_pty 30
    send "\033"
    sleep 1
    drain_pty 10
  ' 30 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE"; exit 1
  fi

  tui_assert_contains "模式：分支修复" "未记录模式时应取默认分支修复（ADR-0153 D4）" || exit 1
  # 同一行必须能读出「默认值 / 已显式设置」：它决定「某个提交」是拦还是降级（D4 修订）
  tui_assert_contains "，默认值）" "不是用户选的模式要标成默认值，而不是已显式设置" || exit 1
  # 整串断言：入口行的中性文案是「设置 · 循环修复」，只断言到那里时把状态摘要整个删掉也依旧全绿
  tui_assert_contains "设置 · 循环修复：分支修复" "设置入口行应显示当前模式（ADR-0153 D5）" || exit 1
  tui_assert_contains "上限 10 轮" "入口行说明列应带轮次上限与判定等级（不是 /review setting 的回显）" || exit 1
  tui_assert_contains "判定 P0/P1" "入口行说明列应带判定等级" || exit 1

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

# ── 收敛收尾：报告进会话、不进上下文，且不再调分支总结（ADR-0146 D1/D6/D7）───────
#
# 断言口径：看会话条目与模型 payload 两处「事实」，不看日志措辞：
#   1. 会话里恰好一条 review-loop-report，outcome=converged，两轮的计数/依据都记对；
#   2. 会话里**没有** branch_summary（收尾不再调 LLM）；
#   3. 模型 payload 里没有报告正文，请求数停在 3（审查 → 修复 → 再审）。
test_it "expect: 收敛收尾写入会话内报告，且报告不进模型上下文" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-report-$$"
  make_review_repo "$repo"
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
  if [[ ! -s "$MOCK_LLM_DUMP_PAYLOAD" ]]; then
    echo "FAIL: 模型请求 payload 为空"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  assert_loop_report_converged "$sess" "$MOCK_LLM_DUMP_PAYLOAD" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  assert_review_state "$sess" cleared || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── 收敛判定等级可配：项目级配置 P2 阻塞后，P2 发现项真的拦住收敛（ADR-0146 D10）──
#
# 为什么不能只靠单测：等级来自**策略层文件**，而配置文件的位置/锚点（仓库根）与「读到的值是否
# 真的进了循环」是两件事。这条用例把 P2 写进项目级 config，再让模型只报 P2 + verdict=correct，
# 证明拦住它的是**配置的等级**而不是 verdict 词。
test_it "expect: 配置 P2 为阻塞等级后，P2 发现项阻止收敛" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-blocking-levels-$$"
  make_review_repo "$repo"
  mkdir -p "$repo/.pi/extensions-data/review"
  printf '%s' '{"loopFixing":{"blockingLevels":["P0","P1","P2"]}}' \
    >"$repo/.pi/extensions-data/review/config.json"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT=$(python3 - <<'PY'
import json
p2 = "\n".join(
    [
        "## 结论",
        "correct",  # verdict 说不阻塞，拦住它的必须是配置的 P2 等级
        "",
        "## 发现项",
        "- [P2] src/a.ts:1 · 命名不清晰",
    ]
)
print(json.dumps([{"text": p2}, {"text": "已重命名。"}, {"text": "## 结论\ncorrect"}], ensure_ascii=False))
PY
)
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

  python3 - "$sess" <<'PY' || {
import json, sys
E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e for e in E if e.get("customType") == "review-loop-report"]
if len(reports) != 1:
    print(f"FAIL: 报告条目数={len(reports)}（期望 1）")
    sys.exit(1)
data = reports[0].get("data") or {}
if data.get("blockingLevels") != ["P0", "P1", "P2"]:
    print(f"FAIL: 报告记录的等级={data.get('blockingLevels')}（期望项目级配置生效）")
    sys.exit(1)
first = (data.get("passes") or [{}])[0]
if first.get("blocking") is not True or first.get("basis") != "tag":
    print(f"FAIL: 第一轮未被 P2 拦住：{first}")
    sys.exit(1)
if first.get("counts", {}).get("P2") != 1:
    print(f"FAIL: 第一轮 P2 计数不对：{first.get('counts')}")
    sys.exit(1)
if data.get("outcome") != "converged" or data.get("passesUsed") != 2:
    print(f"FAIL: 结局/轮次不对：outcome={data.get('outcome')} passes={data.get('passesUsed')}")
    sys.exit(1)
print("PASS: 项目级 blockingLevels 生效，P2 标签行按 tag 拦住第一轮")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── 分支修复停在中途：状态仍是 active，`/review-end` 能送回主分支（ADR-0136 D4）──
#
# 这是三态里唯一「必须有人兜底」的一条：停在旁支时若清了审查状态，`/review-end` 会回答
# 「当前没有活跃的审查会话」，人被留在旁支里无路可回。用「每轮都报阻塞 → 撞安全上限」
# 确定性地制造中途停下（比按 ESC 打断更好：没有按键竞态）。
test_it "expect: 分支修复停在中途时 /review-end 能送回主分支" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-branch-stop-$$"
  make_review_repo "$repo"
  # 上限调成 3 轮（本项目级配置）：本用例要验的是「撞上限后停在旁支」，
  # 跑满 10 轮与跑满 3 轮是**同一条代码路径**，但前者要 20 次真实 agent turn
  # （实测占掉整个插件预算的一半），后者 6 次。省下的时间留给语义断言，不是省断言。
  mkdir -p "$repo/.pi/extensions-data/review"
  printf '%s' '{"loopFixing":{"maxPasses":3}}' >"$repo/.pi/extensions-data/review/config.json"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  # 3 轮 × 每轮 2 请求（审 + 修）= 6，给 10 步剧本留余量
  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT=$(mock_always_blocking_script 10)
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复未收敛" { }
      timeout { }
    }
    drain_pty 200
    send "/review-end\r"
    expect {
      -re "结束审查" { }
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

  assert_loop_report_not_converged "$sess" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  # 停在旁支时：状态是 active（D4 的前提），且提示里明确给出路
  assert_review_state "$sess" cleared || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  tui_assert_contains "你仍在分支上" "停在旁支时应提示 /review-end 的出路（D4）" || {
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

# ── /review-end 总结失败：「返回并修复」仍回主线，且修复任务真的被安排（ADR-0147 D3 修订）──
#
# 判据不是「有报错」也不是「文案对」，而是**动作没被丢掉**：
#   ① 人回到主线（审查状态 cleared，且新的修复提示词不在审查旁支的祖先链上）；
#   ② 修复提示词（不带 `<review-report>` 的那种，即降级路径注入的裸 fix 提示词）
#      真的作为模型请求发了出去——这只能由 payload 证明，纯函数与源码扫描都证明不了；
#   ③ 通知里点明「未生成总结」，否则用户以为总结成功、只是没显示。
#
# 为什么把 `maxPasses` 压到 1：跑满即停在旁支（状态 active），循环的请求数固定为
# 2（审查 → 修复），于是「第 3 个请求 = 分支总结」是确定的，不必数十步去猜剧本位置。
test_it "expect: 总结失败时「返回并修复」仍回主线并真的开始修复" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-end-fix-summary-fail-$$"
  make_review_repo "$repo"
  mkdir -p "$repo/.pi/extensions-data/review"
  printf '%s' '{"loopFixing":{"maxPasses":1}}' \
    >"$repo/.pi/extensions-data/review/config.json"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "branch"}'

  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT=$(python3 - <<'PY'
import json
report = "\n".join(
    [
        "## 结论",
        "needs attention",
        "",
        "## 发现项",
        "- [P1] 未校验读取结果",
        "  - 位置: `a.txt:1`",
    ]
)
print(
    json.dumps(
        [
            {"text": report},           # ① 审查（唯一一轮）
            {"text": "未修复。"},        # ② 修复回执 → 跑满上限，停在旁支
            {                            # ③ /review-end 的分支总结：模型服务不可用
                "stopReason": "error",
                "errorMessage": "summary model unavailable",
            },
        ],
        ensure_ascii=False,
    )
)
PY
  )
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复未收敛" { }
      timeout { }
    }
    drain_pty 200
    send "/review-end\r"
    expect {
      -re "结束审查" { }
      timeout { }
    }
    sleep 1
    send "\x1b\[B"
    sleep 0.3
    send "\r"
    # 就绪门看「修复提示词的回复已到」而不是看通知文案：那是长句，TUI 折行会让
    # 字面串在原始流里断开（`expect -re` 匹配的是原始字节，不是抽出的可见文本）。
    # 它同时证明降级后真的又跑了一轮：剧本第 4 步已耗尽，只能以这句收尾。
    expect {
      -re {Mock LLM script finished\.} { }
      timeout { }
    }
    drain_pty 100
  ' 90 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（payload: $MOCK_LLM_DUMP_PAYLOAD）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  # ② 通知必须点明未生成总结，且说明修复已安排
  tui_assert_contains "未生成总结" "总结失败的通知里必须说明没生成总结" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }
  # 通知文案会按 110 列折行，`tui_assert_contains` 匹配的是抽出后的可见文本（含换行），
  # 故断言「不跨折行点」的短片段；完整语义由下面的会话树/payload 断言补齐。
  tui_assert_contains "安排了后续修复" "「返回并修复」的第二个动作不能被静默丢掉" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  # ① 落点：审查状态被关掉
  assert_review_state "$sess" cleared || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  # ①+② 会话树与 payload：修复提示词落在主线、且真的发给了模型
  python3 - "$sess" "$MOCK_LLM_DUMP_PAYLOAD" <<'PY' || {
import json, sys

sess, payload = sys.argv[1], sys.argv[2]
E = [json.loads(l) for l in open(sess, encoding="utf-8") if l.strip()]
by = {e.get("id"): e for e in E}
FIX_MARKER = "立即实施审查发现项"


def text(e):
    if e.get("type") != "message":
        return ""
    c = e.get("message", {}).get("content")
    out = []
    if isinstance(c, str):
        out.append(c)
    elif isinstance(c, list):
        for x in c:
            if isinstance(x, dict) and isinstance(x.get("text"), str):
                out.append(x["text"])
    return "".join(out)


review = next((e for e in E if text(e).startswith("# 审查指南")), None)
if review is None:
    print("FAIL: 会话里没有审查提示词——循环根本没跑起来")
    sys.exit(1)

fix_msg = next(
    (e for e in E if FIX_MARKER in text(e) and "<review-report>" not in text(e)),
    None,
)
if fix_msg is None:
    print("FAIL: 降级后没有注入裸修复提示词——「返回并修复」被降成了「仅返回」")
    sys.exit(1)

anc, cur, n = set(), fix_msg.get("id"), 0
while cur and cur in by and n < 20000:
    anc.add(cur)
    cur = by[cur].get("parentId")
    n += 1
if review.get("id") in anc:
    print("FAIL: 修复提示词挂在审查旁支上——没有回到主线")
    sys.exit(1)

requests = [json.loads(l) for l in open(payload, encoding="utf-8") if l.strip()]
bare_fix = [
    i
    for i, r in enumerate(requests)
    if FIX_MARKER in json.dumps(r, ensure_ascii=False)
    and "<review-report>" not in json.dumps(r, ensure_ascii=False)
]
if not bare_fix:
    print(f"FAIL: 模型从未收到裸修复提示词（requests={len(requests)}）——修复任务没有真的开始")
    sys.exit(1)
print(f"PASS: 修复提示词落在主线且已发给模型（第 {bare_fix[-1] + 1}/{len(requests)} 个请求）")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ── /review-end 总结加载中按 Esc 取消后，仍能改选「仅返回」（回归）──
#
# 旧实现里 BorderedLoader 的 Esc 只 `done(null)`，`navigateTree(summarize)` 仍在后台跑：
# 重试 `/review-end` 撞 pi 的「Wait for the current … tree navigation」守卫；等后台摘要
# 跑完自行切回主线并广播 session_tree，state 条目又在审查旁支上读不到 → 被判定「没有
# 活跃的审查会话」，返回入口彻底消失。
#
# 判据（不看文案，看会话树）：
#   ① 重试 `/review-end` 选「仅返回」能成功（屏幕出现「已返回原位置」）；
#   ② 会话树里**没有 branch_summary 条目**——Esc 真的中止了分支总结，而不是放任它落盘；
#   ③ 审查状态落成 cleared。
test_it "expect: /review-end 总结中按 Esc 取消后仍能仅返回" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-end-review-escape-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "off"}'

  export MOCK_LLM_TOOL_SCRIPT
  MOCK_LLM_TOOL_SCRIPT=$(python3 - <<'PY'
import json
report = "\n".join(
    [
        "## 结论",
        "needs attention",
        "",
        "## 发现项",
        "- [P1] 未校验读取结果",
        "  - 位置: `a.txt:1`",
    ]
)
print(
    json.dumps(
        [
            {"text": report},                      # ① 审查（off：只有这一轮）
            {"text": "分支摘要正文", "delayMs": 3500},  # ② /review-end 分支总结（挂住供 Esc 打断）
        ],
        ensure_ascii=False,
    )
)
PY
  )

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re {\[P1\] 未校验读取结果} { }
      timeout { }
    }
    drain_pty 100
    send "/review-end\r"
    expect {
      -re "结束审查" { }
      timeout { }
    }
    sleep 1
    send "\x1b\[B"
    sleep 0.3
    send "\r"
    # 就绪门：等总结加载框真出现再按 Esc，不靠 `sleep` 卡时间窗——CI 争用下 Esc 迟到会让
    # 分支总结先跑完，屏幕永远不出「总结已取消」，用例白等 90s 超时才判失败。
    expect {
      -re "正在返回并总结" { }
      timeout { }
    }
    send "\033"
    expect {
      -re "总结已取消" { }
      timeout { }
    }
    sleep 1
    send "/review-end\r"
    expect {
      -re "结束审查" { }
      timeout { }
    }
    sleep 1
    send "\r"
    expect {
      -re "已返回原位置" { }
      timeout { }
    }
    drain_pty 200
  ' 90 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（Esc 取消后 /review-end 仍应可用）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  tui_assert_contains "已返回原位置" "Esc 取消后重试「仅返回」应真的回到主线" || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  assert_review_state "$sess" cleared || {
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  # ② Esc 必须中止在途的分支总结：树里不能落下 branch_summary
  python3 - "$sess" <<'PY' || {
import json, sys

E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
summaries = [e for e in E if e.get("type") == "branch_summary"]
if summaries:
    print(f"FAIL: 会话树里落了 {len(summaries)} 条 branch_summary——Esc 没有中止分支总结")
    sys.exit(1)
print("PASS: Esc 中止了分支总结，未落 branch_summary")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ══════════════════════════════════════════════════════════════════════════════
# 审查循环恢复点（ADR-0189）
# ══════════════════════════════════════════════════════════════════════════════

# 在已 seed 的会话里追加一条有效的 reviewing 恢复点（供启动/reload 提示与 fork 拒绝用例）
seed_recovery_point() {
  local sess="$1" repo="$2" mode="$3" sid="$4"
  local head branch root
  head=$(git -C "$repo" rev-parse HEAD)
  branch=$(git -C "$repo" branch --show-current)
  root=$(cd "$repo" && git rev-parse --show-toplevel)
  python3 - "$sess" "$repo" "$head" "$branch" "$root" "$mode" "$sid" <<'PY'
import json, sys
path, cwd, head, branch, root, mode, sid = sys.argv[1:]
lines = [json.loads(l) for l in open(path, encoding="utf-8") if l.strip()]
lines.append({
    "type": "custom",
    "customType": "review-loop-state",
    "id": "r1",
    "parentId": "s1",
    "timestamp": "2026-01-01T00:00:02.000Z",
    "data": {
        "v": 1,
        "runId": "e2e-recovery-run",
        "status": "reviewing",
        "pass": 1,
        "profileId": "code-review",
        "mode": mode,
        "target": {"type": "uncommitted"},
        "maxPasses": 10,
        "blockingLevels": ["P0", "P1"],
        "originId": "s1",
        "sessionId": sid,
        "cwd": cwd,
        "repoRoot": root,
        "branch": branch,
        "headSha": head,
        "passes": [],
        "targetDegrades": [],
        "branchLabels": ["code-review p1"],
        "remaining": [],
        "resumedCount": 0,
        "savedAt": "2026-12-27T00:00:00.000Z",
    },
})
with open(path, "w", encoding="utf-8") as fh:
    fh.write("\n".join(json.dumps(x, ensure_ascii=False) for x in lines) + "\n")
PY
}

# ① 审查轮中止 → /review resume 重做当前轮，不重复计轮
test_it "expect: 审查轮中止后 /review resume 重做当前轮" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-recovery-review-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "main"}'

  export MOCK_LLM_TOOL_SCRIPT='[{"stopReason":"aborted"},{"text":"## 结论\ncorrect"}]'
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复已中止" { }
      timeout { }
    }
    sleep 1
    send "/review resume\r"
    expect {
      -re "循环修复完成" { }
      timeout { }
    }
    drain_pty 200
  ' 60 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（审查中止→resume）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  python3 - "$sess" "$MOCK_LLM_DUMP_PAYLOAD" <<'PY' || {
import json, sys
E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e.get("data") or {} for e in E if e.get("customType") == "review-loop-report"]
if [r.get("outcome") for r in reports] != ["aborted", "converged"]:
    print(f"FAIL: reports outcomes={[r.get('outcome') for r in reports]}")
    sys.exit(1)
if reports[0].get("runId") != reports[1].get("runId") or not reports[0].get("runId"):
    print("FAIL: 恢复前后报告的 runId 不一致")
    sys.exit(1)
if reports[1].get("passesUsed") != 1 or reports[1].get("resumedCount") != 1:
    print(f"FAIL: passesUsed/resumedCount={reports[1].get('passesUsed')}/{reports[1].get('resumedCount')}")
    sys.exit(1)
states = [e.get("data") or {} for e in E if e.get("customType") == "review-loop-state"]
reviewing = [s for s in states if s.get("status") == "reviewing"]
finished = [s for s in states if s.get("status") == "finished"]
if not reviewing or reviewing[0].get("pass") != 1 or reviewing[0].get("passes") != []:
    print(f"FAIL: reviewing 恢复点不符合预期: {reviewing[:1]}")
    sys.exit(1)
if not finished or finished[-1].get("finishReason") != "converged":
    print(f"FAIL: finished 终态不符合预期: {finished[-1:]}")
    sys.exit(1)
reqs = [l for l in open(sys.argv[2], encoding="utf-8") if l.strip()]
if len(reqs) != 2:
    print(f"FAIL: 模型请求数={len(reqs)}（期望 2：中止的审查 + 恢复后的审查）")
    sys.exit(1)
print("PASS: 审查轮中止→resume 重做第 1 轮，runId 合并、resumedCount=1、请求数=2")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ② 修复轮中止 → /review resume 按当前工作区重审为第 2 轮（不重放旧报告）
test_it "expect: 修复轮中止后 /review resume 重审为第 2 轮" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-recovery-fix-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "main"}'

  export MOCK_LLM_TOOL_SCRIPT=$(python3 - <<'PY'
import json
report = "\n".join([
    "## 结论",
    "needs attention",
    "",
    "## 发现项",
    "- [P1] 未校验读取结果",
    "  - 位置: `a.txt:1`",
])
print(json.dumps([
    {"text": report},
    {"stopReason": "aborted"},
    {"text": "## 结论\ncorrect"},
], ensure_ascii=False))
PY
)
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review uncommitted\r"
    expect {
      -re "循环修复已中止" { }
      timeout { }
    }
    sleep 1
    send "/review resume\r"
    expect {
      -re "循环修复完成" { }
      timeout { }
    }
    drain_pty 200
  ' 60 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（修复中止→resume）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi

  python3 - "$sess" "$MOCK_LLM_DUMP_PAYLOAD" <<'PY' || {
import json, sys
E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e.get("data") or {} for e in E if e.get("customType") == "review-loop-report"]
if [r.get("outcome") for r in reports] != ["aborted", "converged"]:
    print(f"FAIL: reports outcomes={[r.get('outcome') for r in reports]}")
    sys.exit(1)
if reports[0].get("runId") != reports[1].get("runId") or not reports[0].get("runId"):
    print("FAIL: 修复中断前后报告 runId 不一致")
    sys.exit(1)
if reports[1].get("passesUsed") != 2 or reports[1].get("resumedCount") != 1:
    print(f"FAIL: passesUsed/resumedCount={reports[1].get('passesUsed')}/{reports[1].get('resumedCount')}")
    sys.exit(1)
if [p.get("pass") for p in reports[1].get("passes", [])] != [1, 2]:
    print(f"FAIL: passes={reports[1].get('passes')}")
    sys.exit(1)
states = [e.get("data") or {} for e in E if e.get("customType") == "review-loop-state"]
if not any(s.get("status") == "fixing" and s.get("pass") == 1 for s in states):
    print("FAIL: 缺少 fixing(1) 恢复点")
    sys.exit(1)
if not any(s.get("status") == "finished" and s.get("finishReason") == "converged" for s in states):
    print("FAIL: 缺少 finished(converged) 终态")
    sys.exit(1)
reqs = [json.loads(l) for l in open(sys.argv[2], encoding="utf-8") if l.strip()]
if len(reqs) != 3:
    print(f"FAIL: 模型请求数={len(reqs)}（期望 3：审查→修复→恢复后重审）")
    sys.exit(1)
if "<review-report>" not in json.dumps(reqs[1], ensure_ascii=False):
    print("FAIL: 第 2 次请求不是带报告原文的修复交接")
    sys.exit(1)
if "<review-report>" in json.dumps(reqs[2], ensure_ascii=False):
    print("FAIL: 第 3 次请求（恢复后的新审查轮）仍重放了旧报告")
    sys.exit(1)
print("PASS: 修复轮中止→resume 重审为第 2 轮，新审查不重放旧报告")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ③ 可恢复点在启动与 /reload 只提示一行，不自动执行、不写报告
test_it "expect: 恢复点启动与 /reload 仅提示，不自动运行" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-recovery-hint-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "main"}'
  seed_recovery_point "$sess" "$repo" main e2e-review-loop

  export MOCK_LLM_RECORD_CONTEXT=1
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    expect {
      -re "检测到可恢复的审查循环" { }
      timeout { }
    }
    sleep 1
    send "/reload\r"
    expect {
      -re "检测到可恢复的审查循环" { }
      timeout { }
    }
    drain_pty 100
  ' 45 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（启动/reload 提示）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi
  if [[ -s "$MOCK_LLM_DUMP_PAYLOAD" ]]; then
    echo "FAIL: 仅提示不应自动发起任何模型请求（payload 非空）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi
  python3 - "$sess" <<'PY' || {
import json, sys
E = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
reports = [e for e in E if e.get("customType") == "review-loop-report"]
after = [e for e in E if e.get("customType") == "review-loop-state" and (e.get("data") or {}).get("status") == "finished"]
if reports or after:
    print(f"FAIL: 仅提示不应写报告/终态（reports={len(reports)}, terminal={len(after)}）")
    sys.exit(1)
print("PASS: 启动与 /reload 只提示可恢复点，不自动执行")
PY
    rm -rf "$repo"
    tui_cleanup
    exit 1
  }

  rm -rf "$repo"
  tui_cleanup
TEST

# ④ fork/clone 副本旧 sessionId 的显式恢复被拒绝，且不发起模型请求
test_it "expect: fork 副本显式 /review resume 被身份校验拒绝" <<'TEST'
  local repo sess
  repo="$ROOT_DIR/tmp/e2e-review-recovery-fork-$$"
  make_review_repo "$repo"
  sess="$repo/seeded.jsonl"
  seed_review_session "$sess" "$repo" '{"loopFixingMode": "main"}'
  seed_recovery_point "$sess" "$repo" main original-session

  export MOCK_LLM_RECORD_CONTEXT=1
  export MOCK_LLM_DUMP_PAYLOAD="$repo/payload.jsonl"

  tui_expect_test "pi-logger,review,mock-llm" '
    send "/review resume\r"
    expect {
      -re "另一个会话" { }
      timeout { }
    }
    drain_pty 100
  ' 45 110 "$repo" "" "--session $sess"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI 退出码 $TUI_EXIT_CODE（fork 拒绝恢复）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi
  if [[ -s "$MOCK_LLM_DUMP_PAYLOAD" ]]; then
    echo "FAIL: 被拒绝的恢复不应发起模型请求（payload 非空）"
    rm -rf "$repo"
    tui_cleanup
    exit 1
  fi
  rm -rf "$repo"
  tui_cleanup
TEST
