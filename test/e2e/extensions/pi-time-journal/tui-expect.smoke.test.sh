#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# pi-time-journal（票 01）— expect TUI 测试
#
# 断言口径（不看"没崩就行"）：
#   1. 真实按键 + 一轮对话之后，raw 分片里确实出现分钟桶（`"t":"b"`）与 prompt 点事件；
#   2. `/time` 面板渲染出标题、活跃时长与目录计数（数字来自磁盘，不是占位）；
#   3. 数据落在沙箱 HOME 的 extensions-data 下（不污染宿主 ~/.pi）。
# 关闭面板后可继续输入，说明输入路径没被破坏。
# ──────────────────────────────────────────────────────────────────────────────

test_describe "pi-time-journal (local time ledger, expect TUI mode)"

test_it "expect: /time 显示今日活跃并把按键落成 raw 分片" <<'TEST'
  # 让 mock-llm 触发一次工具调用，使 Agent 侧也有记录（CI 下生效）
  export MOCK_LLM_TOOL_CALLS=1
  # 隔离：本机若在 herdr 里跑，HERDR_* 会被 expect 继承，沙箱里的 pi 就会连到**真实** herdr。
  # 这里显式 unset，让沙箱走"herdr 不存在 → 降级 absent"的路径（票 04 的降级链）。
  unset HERDR_ENV HERDR_SOCKET_PATH HERDR_PANE_ID HERDR_SESSION HERDR_WORKSPACE_ID HERDR_TAB_ID HERDR_BIN_PATH

  # 用 wait_for 条件等待替代固定 sleep：面板「已渲染」是可观测条件，
  # 固定 sleep 在 CI 上会与 agent 回合交错（实测偶发 v 键落在面板出现之前）。
  tui_expect_test "pi-logger,pi-time-journal" '
    send "hello there\r"
    sleep 2
    drain_pty 60
    send "/time\r"
    wait_for {pi-time-journal}
    sleep 1
    drain_pty 60
    send "v"
    wait_for {我在操作}
    sleep 1
    drain_pty 60
    send "q"
    sleep 1
    drain_pty 20
  ' 30 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  tui_assert_contains "pi-time-journal" "面板标题" || exit 1
  tui_assert_matches "活跃 [0-9]+(h[0-9]{2})?m|<1m" "活跃时长（真值，不是占位）" || exit 1
  tui_assert_contains "个项目" "项目计数" || exit 1
  # 沙箱 cwd 落在 .pi/tmp 下 → 命中噪声规则，桶标签必须可读可见（A3 的可观测要求）
  tui_assert_contains "临时/测试路径" "噪声桶可见" || exit 1
  tui_assert_contains "噪声" "噪声占比行" || exit 1
  # 票 03：切到时间线视图，介入段必须真的渲染出来（不是空列表）
  tui_assert_contains "段" "时间线段数" || exit 1
  tui_assert_contains "我在操作" "形式图例" || exit 1

  RAW_DIR="$HOME/.pi/agent/extensions-data/pi-time-journal/raw"
  if [[ ! -d "$RAW_DIR" ]]; then
    echo "FAIL: 未生成 raw 目录: $RAW_DIR"; exit 1
  fi
  shard=$(find "$RAW_DIR" -name '*.events-*.jsonl' -type f | head -1)
  if [[ -z "$shard" ]]; then
    echo "FAIL: raw 目录里没有按天分片"; ls -la "$RAW_DIR"; exit 1
  fi
  echo "PASS: 分片 = $shard"
  if ! grep -q '"t":"b"' "$shard"; then
    echo "FAIL: 分片里没有分钟桶记录"; head -5 "$shard"; exit 1
  fi
  if ! grep -q '"t":"prompt"' "$shard"; then
    echo "FAIL: 分片里没有 prompt 点事件"; head -5 "$shard"; exit 1
  fi
  # 只记长度，不落正文
  if grep -q 'hello there' "$shard"; then
    echo "FAIL: raw 日志泄漏了 prompt 正文"; exit 1
  fi
  echo "PASS: 分钟桶 + prompt 点事件已落盘，且未泄漏正文"

  # 票 04：herdr 缺席时必须**降级**而不是静默失联——日志要留痕，且不能出现 focus 记录
  if grep -q '"t":"focus"' "$shard"; then
    echo "FAIL: 沙箱里出现了 focus 记录（说明连上了真实 herdr，隔离被破坏）"; exit 1
  fi
  if ! grep -qi "herdr absent" "$TUI_TEST_HOME"/logs/pi-time-journal_*.log 2>/dev/null \
     && ! grep -rqi "herdr absent" "$TUI_TEST_HOME" --include='pi-time-journal_*.log' 2>/dev/null; then
    echo "WARN: 未在沙箱日志里找到 'herdr absent'（降级留痕缺失，检查日志路径）"
  else
    echo "PASS: herdr 缺席已留痕降级"
  fi

  tui_cleanup
TEST

test_it "expect: PI_TIMEJOURNAL=off 时不产生任何落盘" <<'TEST'
  export PI_TIMEJOURNAL=off

  tui_expect_test "pi-logger,pi-time-journal" '
    send "hello again\r"
    sleep 2
    drain_pty 40
    send "/time\r"
    sleep 2
    drain_pty 40
    send "q"
    sleep 1
    drain_pty 20
  ' 25 110

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  RAW_DIR="$HOME/.pi/agent/extensions-data/pi-time-journal/raw"
  if [[ -d "$RAW_DIR" ]] && find "$RAW_DIR" -name '*.jsonl' -type f | grep -q .; then
    echo "FAIL: off 开关下仍然落盘了"; find "$RAW_DIR" -name '*.jsonl'; exit 1
  fi
  # 面板仍应给出可读反馈（停用提示），而不是崩溃或空白
  tui_assert_contains "pi-time-journal" "面板/通知文本" || exit 1
  echo "PASS: off 开关零落盘"

  tui_cleanup
TEST

test_it "expect: 历史回填把既有 journal 变成账本，并标注回填精度" <<'TEST'
  unset HERDR_ENV HERDR_SOCKET_PATH HERDR_PANE_ID HERDR_SESSION HERDR_WORKSPACE_ID HERDR_TAB_ID HERDR_BIN_PATH

  preset=$(mktemp -d)
  day=$(date +%Y-%m-%d)
  # 可移植 epoch：BSD `date -j -f` 在 GNU 上不存在（输出为空 → JSON `:000` → 解析失败被静默跳过，
  # CI 与本地行为不一致）。用 node 换算，两个平台都成立。
  gen_start=$(node -e "process.stdout.write(String(Date.parse(process.argv[1])))" "${day}T09:02:00Z")
  mkdir -p "$preset/.pi/agent/sessions/seed"
  cat >"$preset/.pi/agent/sessions/seed/${day}T09-00-00-000Z_seed.jsonl" <<JSON
{"type":"session","id":"seed-1","timestamp":"${day}T09:00:00.000Z","cwd":"/tmp/seed-project"}
{"type":"message","timestamp":"${day}T09:01:00.000Z","message":{"role":"user","content":"please refactor the parser"}}
{"type":"message","timestamp":"${day}T09:02:00.000Z","message":{"role":"assistant","provider":"p","model":"m","timestamp":${gen_start},"durationMs":90000,"stopReason":"stop","usage":{"inputTokens":10}}}
{"type":"message","timestamp":"${day}T09:04:00.000Z","message":{"role":"toolResult","toolName":"bash","toolCallId":"c1","isError":false,"durationMs":120000,"content":"ok"}}
{"type":"turn_end","timestamp":"${day}T09:05:00.000Z"}
{"type":"session_info","timestamp":"${day}T09:06:00.000Z","name":"重构解析器"}
JSON

  # 第一次打开让回填跑完（异步、不阻塞会话），第二次打开读回收敛后的数据
  tui_expect_test "pi-logger,pi-time-journal" '
    send "/time\r"
    wait_for {单位：分钟}
    sleep 2
    send "q"
    sleep 1
    drain_pty 30
    send "/time\r"
    wait_for {pi-time-journal}
    sleep 1
    drain_pty 40
    send "v"
    wait_for {我在操作}
    sleep 1
    drain_pty 40
    send "q"
    sleep 1
    drain_pty 20
  ' 30 120 "" "$preset"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  RAW_DIR="$HOME/.pi/agent/extensions-data/pi-time-journal/raw"
  shard=$(find "$RAW_DIR" -name '*backfill*.jsonl' -type f 2>/dev/null | head -1)
  if [[ -z "$shard" ]]; then
    echo "FAIL: 没有生成回填分片"; ls -la "$RAW_DIR" 2>/dev/null; exit 1
  fi
  if ! grep -q '"origin":"backfill"' "$shard"; then
    echo "FAIL: 回填记录没有 origin 标记"; head -3 "$shard"; exit 1
  fi
  if ! grep -q '"t":"label"' "$shard"; then
    echo "FAIL: 会话标题没有被回填"; head -5 "$shard"; exit 1
  fi
  if grep -q 'refactor the parser' "$shard"; then
    echo "FAIL: 回填泄漏了 prompt 正文"; exit 1
  fi
  echo "PASS: 回填分片含 origin=backfill 与 label，且未泄漏正文"

  # 面板必须标出回填精度，并把会话标题显示出来
  tui_assert_contains "[b]" "回填精度标记" || exit 1
  tui_assert_contains "重构解析器" "会话标题" || exit 1

  tui_cleanup
  rm -rf "$preset"
TEST

test_it "expect: e 导出四件套（127 行 / 指纹同源 / 零外链）" <<'TEST'
  unset HERDR_ENV HERDR_SOCKET_PATH HERDR_PANE_ID HERDR_SESSION HERDR_WORKSPACE_ID HERDR_TAB_ID HERDR_BIN_PATH
  export MOCK_LLM_TOOL_CALLS=1

  tui_expect_test "pi-logger,pi-time-journal" '
    send "hello export\r"
    sleep 2
    drain_pty 40
    send "/time\r"
    # 面板就绪判据必须是面板自己的文本：`{pi-time-journal}` 会被启动横幅的 [Extensions] 行提前命中
    wait_for {单位：分钟}
    sleep 1
    drain_pty 40
    send "e"
    wait_for {exported}
    sleep 1
    drain_pty 40
    send "q"
    sleep 1
    drain_pty 20
  ' 30 120

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  exports_root="$HOME/.pi/agent/extensions-data/pi-time-journal/exports"
  dir=$(find "$exports_root" -maxdepth 1 -mindepth 1 -type d | sort | tail -1)
  if [[ -z "$dir" ]]; then
    echo "FAIL: 没有导出目录: $exports_root"; ls -la "$exports_root" 2>/dev/null; exit 1
  fi
  echo "PASS: 导出目录 = $dir"

  for f in daily.csv breakdown.csv run-meta.json index.html; do
    if [[ ! -f "$dir/$f" ]]; then echo "FAIL: 缺 $f"; ls -la "$dir"; exit 1; fi
  done
  echo "PASS: 四件套齐全"

  rows=$(wc -l <"$dir/daily.csv" | tr -d ' ')
  if [[ "$rows" -ne 128 ]]; then echo "FAIL: daily.csv 行数 = $rows（应为 127 数据行 + 表头）"; head -2 "$dir/daily.csv"; exit 1; fi
  echo "PASS: daily.csv 127 数据行"

  head -1 "$dir/breakdown.csv" | grep -qx 'window,view,key,metric,value' || { echo "FAIL: breakdown 表头不对"; head -1 "$dir/breakdown.csv"; exit 1; }

  fp=$(python3 -c "import json,sys;print(json.load(open('$dir/run-meta.json'))['fingerprint'])")
  if [[ -z "$fp" ]]; then echo "FAIL: run-meta 缺 fingerprint"; cat "$dir/run-meta.json"; exit 1; fi
  grep -q "$fp" "$dir/index.html" || { echo "FAIL: 指纹没有出现在 index.html"; exit 1; }
  echo "PASS: 指纹同源 = ${fp:0:12}…"

  if grep -qEi '<script|https?://' "$dir/index.html"; then echo "FAIL: HTML 含脚本或外部请求"; exit 1; fi
  echo "PASS: HTML 零脚本零外链"

  scope=$(python3 -c "import json;print(json.load(open('$dir/run-meta.json'))['scope']['kind'])")
  [[ "$scope" == "global" ]] || { echo "FAIL: 默认 scope 应为 global，实际 $scope"; exit 1; }
  python3 -c "
import json
m=json.load(open('$dir/run-meta.json'))
assert m['scannedAt'] != m['exportedAt'], 'scannedAt 与 exportedAt 必须分离'
assert m['gaps']['humanMinutes'] == 10
assert 'episode' in m['metricTaxonomy'] and 'label' in m['metricTaxonomy']
print('PASS: run-meta 字段齐备（scannedAt≠exportedAt / gaps / taxonomy）')
"

  # ---- 日历档（ADR-0122 D2/D3/D4）：周/月必须出现在长表与报告里 ----
  python3 -c "
import csv, json, sys
d = '$dir'
rows = list(csv.DictReader(open(d + '/breakdown.csv')))
period = [r for r in rows if r['view'] == 'period']
assert period, 'breakdown.csv 里没有 view=period 行'
wins = {r['window'] for r in period}
assert wins == {'W', 'M'}, f'period 行的 window 应为 W/M，实际 {wins}'
assert all(r['window'].isdigit() for r in rows if r['view'] != 'period'), '非 period 行的 window 必须是数字'
wkeys = [r['key'] for r in period if r['window'] == 'W' and r['metric'] == 'active_minutes']
mkeys = [r['key'] for r in period if r['window'] == 'M' and r['metric'] == 'active_minutes']
# 片数由 horizon 导出（ADR-0122 D5）：8 个自然月 → 31~36 片周，随「今天是几号」浮动，
# 不钉具体值（钉 33 会有约 28% 的日期必红）；只断言「不多不少地覆盖了整段 horizon」
assert len(wkeys) >= 30, f'周片应覆盖 8 个月 horizon（≥30），实际 {len(wkeys)}'
assert len(mkeys) == 8, f'月片应为 8 个，实际 {len(mkeys)}'
assert all(len(k.split('-W')) == 2 for k in wkeys), f'周键必须是 ISO 周格式: {wkeys[:3]}'
assert all(len(k) == 7 and k[4] == '-' for k in mkeys), f'月键必须是 YYYY-MM: {mkeys[:3]}'
# 「这个月投在哪些项目」是账期问题的本体（ADR-0122 D2）：period 必须带 projects
pkeys = [r['key'] for r in period if r['window'] == 'M' and r['metric'] == 'projects']
assert sorted(pkeys) == sorted(mkeys), 'monthly period 缺 projects metric'
meta = json.load(open(d + '/run-meta.json'))
periods = meta['periods']
assert len([p for p in periods if p['window'] == 'W']) == len(wkeys)
assert len([p for p in periods if p['window'] == 'M']) == 8
assert all('complete' in p and 'from' in p and 'to' in p for p in periods), 'periods 必须自述 complete/from/to'
assert not all(p['complete'] for p in periods), '当前周/月不应是 complete=true'
# 覆盖自述（ADR-0122 D6）：缺口必须自述出来，不能静默出空片
src = meta['source']
assert 'coverageShortfallDays' in src, 'run-meta.source 缺 coverageShortfallDays'
gap = src['coverageShortfallDays']
days = src['coverageDays']
assert isinstance(gap, int) and gap >= 0, f'coverageShortfallDays 必须是非负整数: {gap}'
assert days >= 1, f'本次导出前应有回填覆盖，实际 {days} 天'
# 回填 horizon 与导出 horizon 同源（ADR-0122 D5/D6）：无缺口时
#   ① 回填首日 == 最早的那一片的起点（周片片首会早于月首，所以取全窗口最小值）
#   ② 首片的完整区间都被覆盖 → 首片不会被低估却仍标 complete=true
horizon_from = min(p['from'] for p in periods)
first_w = min(p['from'] for p in periods if p['window'] == 'W')
cf = src['coverageFrom']
if gap == 0:
    assert cf == horizon_from, f'回填首日应与 horizon 首日一致: {cf} vs {horizon_from}'
    assert first_w == horizon_from, f'首片起点必须被完整覆盖: {first_w} vs {horizon_from}'
print(f'PASS: 日历档（W ×{len(wkeys)} / M ×8，periods 自述 complete，覆盖 {days} 天 / 缺口 {gap} 天）')
"
  grep -q 'data-window="W"' "$dir/index.html" || { echo "FAIL: index.html 缺 W 段"; exit 1; }
  grep -q 'data-window="M"' "$dir/index.html" || { echo "FAIL: index.html 缺 M 段"; exit 1; }
  grep -q '截至目前' "$dir/index.html" || { echo "FAIL: 不完整周期没有可见标记"; exit 1; }
  echo "PASS: index.html 含 W/M 段与不完整周期标记"

  # 覆盖缺口与报告必须一致：有缺口就要就地显示，没缺口就不要制造假警报
  gap=$(python3 -c "import json;print(json.load(open('$dir/run-meta.json'))['source']['coverageShortfallDays'])")
  if [[ "$gap" -gt 0 ]]; then
    grep -q '历史覆盖缺口' "$dir/index.html" || { echo "FAIL: 缺口 $gap 天但报告没显示"; exit 1; }
    echo "PASS: 覆盖缺口 $gap 天在报告里可见"
  else
    ! grep -q '历史覆盖缺口' "$dir/index.html" || { echo "FAIL: 无缺口却显示了警报"; exit 1; }
    echo "PASS: 无覆盖缺口（报告不制造假警报）"
  fi

  tui_assert_contains "exported" "面板回显导出路径" || exit 1

  tui_cleanup
TEST

test_it "expect: 项目级导出锚 repoRoot，purge 清原始分片" <<'TEST'
  unset HERDR_ENV HERDR_SOCKET_PATH HERDR_PANE_ID HERDR_SESSION HERDR_WORKSPACE_ID HERDR_TAB_ID HERDR_BIN_PATH
  export MOCK_LLM_TOOL_CALLS=1

  # 造一个临时 git 仓库当 cwd：项目级导出必须落到 <repoRoot>/.pi，而不是沙箱或真实仓库
  repo=$(mktemp -d)
  git init -q "$repo"
  printf '.pi/\n' >"$repo/.gitignore"

  tui_expect_test "pi-logger,pi-time-journal" '
    send "hello project\r"
    sleep 4
    drain_pty 60
    send "/time export --project\r"
    sleep 4
    drain_pty 60
    # 导出幂等（每次一个新时间戳目录）：重发一次兜住「忙碌期首条命令被吞」
    send "/time export --project\r"
    sleep 4
    drain_pty 60
  ' 40 120 "$repo"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi

  proj_dir=$(find "$repo/.pi/extensions-data/pi-time-journal/exports" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | sort | tail -1)
  if [[ -z "$proj_dir" ]]; then
    echo "FAIL: 项目级导出没有落到 repoRoot/.pi"; find "$repo" -maxdepth 4 -type d | head; exit 1
  fi
  echo "PASS: 项目级导出落在 repoRoot = $proj_dir"
  python3 -c "
import json
m=json.load(open('$proj_dir/run-meta.json'))
assert m['scope']['kind']=='project', m['scope']
assert m['gitIgnored'] is True, m.get('gitIgnored')
print('PASS: scope=project 且 gitIgnored=true（.pi 已被忽略，不弄脏 git status）')
"

  tui_cleanup
  rm -rf "$repo"
TEST

test_it "expect: purge --all 清空原始分片且不复活" <<'TEST'
  unset HERDR_ENV HERDR_SOCKET_PATH HERDR_PANE_ID HERDR_SESSION HERDR_WORKSPACE_ID HERDR_TAB_ID HERDR_BIN_PATH

  # 用预置 journal 让回填产生分片；本案例**不发起任何 agent 回合**，
  # 所以 purge 之后不该再有任何记录被写回（这正好验证 drop 缓冲的修复）。
  preset=$(mktemp -d)
  day=$(date +%Y-%m-%d)
  # 可移植 epoch：BSD `date -j -f` 在 GNU 上不存在（输出为空 → JSON `:000` → 解析失败被静默跳过，
  # CI 与本地行为不一致）。用 node 换算，两个平台都成立。
  gen_start=$(node -e "process.stdout.write(String(Date.parse(process.argv[1])))" "${day}T09:02:00Z")
  mkdir -p "$preset/.pi/agent/sessions/seed"
  cat >"$preset/.pi/agent/sessions/seed/${day}T08-00-00-000Z_seed.jsonl" <<JSON
{"type":"session","id":"seed-2","timestamp":"${day}T08:00:00.000Z","cwd":"/tmp/seed-project"}
{"type":"message","timestamp":"${day}T08:01:00.000Z","message":{"role":"user","content":"purge me"}}
{"type":"turn_end","timestamp":"${day}T08:02:00.000Z"}
JSON

  tui_expect_test "pi-logger,pi-time-journal" '
    send "/time\r"
    wait_for {单位：分钟}
    sleep 2
    send "q"
    sleep 1
    drain_pty 30
    send "/time purge --all\r"
    wait_for {删除时间账本}
    sleep 1
    drain_pty 40
    send "\r"
    sleep 2
    drain_pty 40
  ' 35 120 "" "$preset"

  if [[ "$TUI_EXIT_CODE" -ne 0 ]]; then
    echo "FAIL: TUI exited with code $TUI_EXIT_CODE"; exit 1
  fi
  tui_assert_contains "已删除" "purge 回显" || exit 1

  # 断言"删掉的数据没有复活"，而不是"目录空"：
  # purge 之后任何**新**按键都应当被正常记录（那是新数据，不是复活）。
  # 回填数据带 origin=backfill、种子 journal 带 prompt 记录——它们必须一个都不剩。
  raw_dir="$HOME/.pi/agent/extensions-data/pi-time-journal/raw"
  if grep -rq '"origin":"backfill"' "$raw_dir" 2>/dev/null; then
    echo "FAIL: purge 之后回填数据复活了"; grep -rh 'origin":"backfill' "$raw_dir" | head -2; exit 1
  fi
  if grep -rq '"t":"prompt"' "$raw_dir" 2>/dev/null; then
    echo "FAIL: purge 之后种子 journal 的 prompt 复活了"; grep -rh '"t":"prompt"' "$raw_dir" | head -2; exit 1
  fi
  echo "PASS: purge --all 删掉的回填/种子数据没有复活"

  tui_cleanup
  rm -rf "$preset"
TEST
