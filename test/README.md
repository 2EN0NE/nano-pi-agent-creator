# Test Infrastructure

本仓库采用双层测试架构：**Vitest 单元/组件测试** + **bash 集成 e2e 测试**。

## 目录结构

```
test/
├── vitest/                              # Layer 1: 单元 + 组件测试（headless / mock）
│   ├── extensions/                       # 每个扩展的 vitest 测试
│   │   ├── pi-logger.test.ts
│   │   ├── pi-session-tree-*.test.ts
│   │   └── ...
│   ├── helpers/
│   │   ├── sandbox.ts                    # 沙箱管理 + pi 执行
│   │   └── tui-runner.ts                 # node-pty TUI runner
│   └── experiments/                     # POC 测试（非正式）
│
├── e2e/                                 # Layer 2: 集成 e2e 测试（真实 Pi，仅 mock LLM）
│   ├── extensions/                       # 每个扩展的 bash 测试
│   │   ├── pi-logger/
│   │   │   ├── smoke.test.sh            # print 模式
│   │   │   └── tui-expect.smoke.test.sh # TUI 模式（expect，唯一推荐形态）
│   │   └── ...
│   ├── skills/                           # 每个技能的 bash 测试
│   │   └── e2e-test/
│   │       └── smoke.test.sh
│   ├── helpers/
│   │   ├── mock-llm.ts                   # Mock LLM 扩展（唯一允许的 mock）
│   │   ├── tui-functions.sh             # TUI 测试辅助函数
│   │   └── tui-layout-helper.ts
│   └── scripts/
│       └── run-e2e.sh                    # 主 e2e 运行器
│
├── results/                              # 测试结果输出（gitignored）
│   └── <timestamp>/
│       ├── summary.md                    # 全局汇总
│       └── extensions/<name>/summary.md  # 模块级汇总
│
├── fixtures/                             # 标定/回放用例的固定输入
│   └── permission-gate/
│       └── endorsement-cases.json        # 模型背书标定（回放：scripts/replay-endorsement.ts）
│
└── README.md                             # 本文件
```

## 分层设计

```
test/vitest/  — 单元 + 组件测试（headless）
    Mock:  MockTerminal, 内存 sessionManager, 手造 annotate, mock keybindings
    目标:  快速验证逻辑正确性（渲染布局、API 生命周期、handleInput 调用）
    时长:  <30s，每次 commit 运行
    约束:  不测 Pi runtime 行为（pi.appendEntry / pi.setLabel / 真实 key dispatch）

test/e2e/     — 集成端到端测试（真实 Pi 进程）
    Mock:  仅 LLM API（mock-llm）
    目标:  验证扩展在真实 Pi 进程中的行为
    时长:  **硬预算 ≤5min/插件**（默认 300s，超预算判失败），CI + 提交前手动运行
    约束:  每个测试只 mock 大模型服务商，其他 Pi API 均走真实路径
```

> **铁律**：`test/e2e/` 下的所有测试，如果 mock 了 LLM 以外的任何 Pi API（sessionManager、annotate、keybinding），视为不合规。

详见 ADR：[`docs/adr/0004-tui-e2e-layered-testing.md`](../docs/adr/0004-tui-e2e-layered-testing.md)。

## 耗时预算与过程日志（必读）

**单插件 e2e 总耗时硬预算 300s，超出即判失败**——要么用例挂起/等待异常，要么用例冗余需精简。
完整规范见 [`docs/e2e-performance.md`](../docs/e2e-performance.md)。

| 关注点             | 怎么用                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| 预算覆盖           | `E2E_EXT_BUDGET_SEC=600` 或 `--ext-budget 600`；`0` = 禁用（仅排障）                                            |
| 插件级例外         | `test/e2e/budget-overrides.conf`（`type/name=秒`，须写理由）；临商用 `E2E_EXT_BUDGET_OVERRIDES`                 |
| 排除模块           | `--exclude worktree,permission-gate`（全量/shard 模式跳过；已有专用 CI job 覆盖的模块用它去重）                 |
| CI 分片            | `--shard N/8`（分桶规则与排除模块见「CI 模式」）；CI 上 `E2E_BUDGET_STRICT=1`，超预算**不降级**为 WARN          |
| 看耗时             | `summary.md` → `## Time Budget`；`summary.json` → `cases[].duration_seconds`、模块 `duration_seconds`           |
| 超时定位           | 用例 TUI 日志里最后一条 `[tui-stage]`（`expect-start` / `pi-ready-raw` / `pi-ready` / `commands-done`）         |
| 合并用例的步骤轨迹 | `STEP_BEGIN` / `STEP_OK` / `FAIL_MARKER step=<id> reason=<...>`                                                 |
| 结果统计           | 文件驱动 `.results/<type>__<name>.tsv` → 主流程 `aggregate_results()`（**不得**依赖跨子 shell 内存变量）        |
| 链用例沙箱根       | `PI_E2E_CHAIN_WORK=<目录>` 覆写 `preset` 策略链用例的沙箱父目录（默认 `${TMPDIR:-/tmp}`）；见下方「链用例沙箱」 |

> **两条最容易踩的坑**（都表现为"每用例白等几十秒"，已修）：
> ① 就绪检测不要依赖状态栏正则（`expect <file>` 路径不匹配 → 白等 `timeout_seconds`）；
> ② 收尾前要关覆盖层（`ESC`），否则 `/quit` 被吞 → 白等收尾超时。

### 链用例沙箱（`preset` 策略链，ADR-0072）

链用例（`test/e2e/extensions/preset/` 的 `chain：*` 与对应 TUI 用例）要把 cwd 放在**仓库外**，
因为策略链会从 cwd 一路扫到 `/`：仓库在 `~/Projects` 之下，开发机真实存在的
`~/.agents/preset.jsonc` 会作为祖先层渗进用例，让「净效果 = 本用例那几层」的绝对断言不可控。

| 项         | 说明                                                                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 沙箱根     | `${PI_E2E_CHAIN_WORK:-${TMPDIR:-/tmp}}/mitsupi-e2e-preset-chain/<slug>`                                                                                                    |
| 覆写       | `PI_E2E_CHAIN_WORK=<目录>`（换到更大的盘，或让 `$TMPDIR` 少攒垃圾）                                                                                                        |
| 危险根护栏 | `test/e2e/helpers/preset-ancestor-guard.sh` 的 `chain_guard_work_root` 在 **source 期** fail-fast：`/`、`$HOME`、仓库根及其祖先、仓库内路径一律拒绝（该目录下会 `rm -rf`） |
| 清理       | **不自动清理**：只用例启动时 `rm -rf` 同名 slug，`$TMPDIR` 会累积；需要时手工删 `mitsupi-e2e-preset-chain/`                                                                |
| 祖先洁净性 | 根仍被宿主策略文件污染时，`chain_require_clean_ancestors` 会**可见地 SKIP**（而非假红）                                                                                    |

## 使用方法

### Vitest 测试（Layer 1）

```bash
npm test                 # 运行一次
npm run test:watch       # 监听模式
npm run test:ci          # CI 模式（JUnit XML）
```

`test:ci` 由 `scripts/vitest-ci.mjs` 拉起：环境变量前缀（`CI=true`）在 cmd.exe / PowerShell 下不合法
（ADR-0151 `D3`），改由 Node 注入后再跑 vitest。它仍等价于 CI 环境（`CI=true`）——`test/vitest/helpers/sandbox.ts`
的 `useMockLLM` 默认值依赖这一点。需要定点跑时把用例路径追加在后面：`npm run test:ci -- test/vitest/scripts/materialize.test.ts`。

> ⚠️ **worktree 系 vitest 用例**（`test/vitest/extensions/worktree*.test.ts`）会执行真实 git 操作
> （worktree/merge/rebase），与 `git commit` 环境冲突：pre-commit 的 `npm test` 会排除它们，
> 但 **pre-push / CI 必须全量跑**（CI `e2e-worktree` job 跑 `worktree*.test.ts` 全 glob）。

TUI 组件的 headless 用例写法见 `test/vitest/extensions/pi-logger.test.ts`（最简样例）与 `docs/ui/template-ui/tui-headless-testing.md`。

### bash e2e 测试（Layer 2）

```bash
# 运行指定模块
bash test/e2e/scripts/run-e2e.sh --ext pi-logger
bash test/e2e/scripts/run-e2e.sh --skill e2e-test

# TUI 模式测试
bash test/e2e/scripts/run-e2e.sh --ext quit --tui

# CI 模式（自动注入 mock-llm，无需 API Key）
CI=true bash test/e2e/scripts/run-e2e.sh --ext pi-logger
```

### 查看结果

```bash
LATEST=$(ls -1t test/results/ | head -1)
cat test/results/$LATEST/summary.md
cat test/results/$LATEST/extensions/pi-logger/summary.md
```

运行基座的留痕位置（ADR-0063；**只留痕、不作阻塞断言**）：

| 看哪儿                 | 内容                                                          |
| ---------------------- | ------------------------------------------------------------- |
| `summary.json`         | `pi_version`（本轮实际跑的 pi 版本）、`pi_path`（二进制路径） |
| e2e runner 启动横幅    | `pi runtime base: <版本> (<路径>)`                            |
| vitest TUI 用例 stdout | `[pi-bin] <路径> → <版本>`（`resolvePiBin()` 的解析结果）     |

基座来源：`npm ci` 装出的 lock 版本（`scripts/setup-ci.sh` 以它为唯一来源全局安装；
`PIPELINE=<版本>` 仅为**显式覆盖开关**）。vitest 侧默认优先 `<repo>/node_modules/.bin/pi`，
`PI_BIN` 仍是最优先级——想刻意用全局新版跑一次就设 `PI_BIN="$(command -v pi)"`。

## Mock 边界

### Layer 1 (vitest) 允许的 mock

- `MockTerminal` / `InteractiveMockTerminal`（替代真实终端）
- 内存版 sessionManager / annotate
- mock keybindings / theme
- mock LLM（`registerFauxProvider()`）

### Layer 2 (e2e) 允许的 mock

- **仅 LLM**：`test/e2e/helpers/mock-llm.ts` 提供的 `mock-llm` 扩展

### CI 模式

`CI=true` 时自动注入 mock-llm（无需 API Key），并启用**阻塞式**判定：

- **耗时预算**：CI 各 e2e job 设 `E2E_BUDGET_STRICT=1` —— 超过插件预算**判失败**，不因机器负载降级为 WARN。
- **分片矩阵**：`ci.yml` 的 `e2e` job 跑 `--shard N/8 --exclude worktree,permission-gate,org`；分片按模块名**确定性 hash** 分桶（`run-e2e.sh` 的 `_shard_match`），
  新增模块必然落在某个 shard 上。被排除的三个模块各有专用 job
  （`e2e-worktree` / `e2e-permission-gate-smoke`+`e2e-permission-gate-tui` / `e2e-org`+`e2e-org-tui`），**改分片策略时不得引入硬编码模块清单**（否则新模块会静默无覆盖）。
- **本地对齐**：pre-push **默认不跑 e2e**（[ADR-0149](../docs/adr/0149-prepush-hook-e2e-to-ci.md)：`git push` 先建远端连接再跑 hook，长 hook 期间 ssh 空闲被断开 → 推送以 SIGPIPE(141) 静默失败）。
  受影响模块的 e2e 由 CI 分片矩阵阻塞覆盖；需要本地跑时用 `PI_PREPUSH_E2E=1 git push`，此时按变更模块逐条跑，
  若变更的是 `test/e2e/scripts/*` 或 `test/e2e/helpers/*`（影响所有模块）再额外跑 `--shard 0/8` 当金丝雀。

### 压缩/继续类集成链路必须用 TUI 模式验证

`ctx.compact()` 是 fire-and-forget：`--no-session` 下 pi 处理完 prompt 立即退出，
摘要→onComplete 异步链来不及完成，只能验证「触发信号」而无法确定性验证
压缩完成 + auto-continue。验证「压缩成功 → 后续动作（如 auto-continue）→ 新 turn」
这类链路，必须用 `pi -a`（TUI 交互模式，pi 不退出）。

同时注意：Pi 的 `prepareCompaction` 以 `keepRecentTokens=20000` 从后往前累积找
切分点，单条超长 user 消息会把切分点顶到第一条消息（报 "Nothing to compact"）。
需多条 user 消息（每条 <20000 tokens，累积 >20000）才能让切分点落在中间。

完整用例参考 `test/e2e/extensions/custom-compaction/tui-expect.smoke.test.sh`
的「invisible continue full chain」。

## 编写测试

### Vitest 测试

```typescript
import { describe, it, expect } from 'vitest';
import {
	MockTerminal,
	renderToSnapshot,
	dispatchInput,
	stripAnsi,
	assertWithinWidth,
} from '../../src/tui-testing/index.js';
import { TUI } from '@earendil-works/pi-tui';

describe('MyPanel TUI', () => {
	it('不超宽', () => {
		const tui = new TUI(new MockTerminal(80, 24));
		tui.addChild(new MyPanel());
		const snapshot = renderToSnapshot(tui, 80, 24);
		assertWithinWidth(snapshot, 80);
	});
});
```

### bash e2e 测试

```bash
test_describe "my-extension"

test_it "loads without errors" <<'TEST'
  run_pi_and_check \
    --extensions "pi-logger,my-ext" \
    --prompt "hi" \
    --expect-no-error
TEST
```

## 测试时区固定为 UTC

单元测试一律跑在 **`TZ=UTC`** 下：`TZ` 的**唯一注入点**是 `vitest.config.ts` 的 `test.env`，`npm test` / `test:watch` / `test:ci` 与直接 `npx vitest run` 一律生效。npm 脚本里**不得**再加 `TZ=UTC` 前缀——那是 POSIX shell 语法，`cmd.exe` / PowerShell 下 `npm test` 会直接报错（[ADR-0151](adr/0151-windows-portability-baseline.md) `D3`）。

**为什么**：日期、时间戳、CSV/指纹基线一旦用**本地时区**构造（`new Date(2026, 10, 3, 13, 14, 15)`）又写死结果，就会在"本地 UTC+8 绿、CI（UTC）红"之间反复横跳 —— 实测 CI 的 `Vitest` job 曾因此红了两例（`pi-time-journal` 指纹基线、`session-analytics` 的 `exportedAt`）。

**写测试的两条规矩**：

1. 需要确定时刻时用显式 UTC：`new Date(Date.UTC(2026, 10, 3, 13, 14, 15))`，不要依赖运行机器时区。
2. 断言里出现 ISO 时间串时，确认它来自上面的 UTC 构造；写死 `+08:00` 换算后的值是错的。

> 若某条用例**故意**要验证本地时区行为（如按本地日分桶），在该用例内显式设 `process.env.TZ` 并在结束时还原，且断言要能在两种时区下都成立。

## Git Ident 注入约定

测试沙箱里的 `git commit` / `rebase` / `merge` 需要明确的 user 身份。统一约定：**只用环境变量无条件覆盖**，禁止在测试里写 `git config user.name/email`（local 或 global）。

**根因**：e2e 测试给 pi 进程隔离 HOME（`HOME="$isolated_home"`），`git config --global` 写在真实 `~/.gitconfig` 里、对隔离 HOME 的进程不可见 → `empty ident`。而 `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_NAME` / `GIT_COMMITTER_EMAIL` 这四个环境变量优先级高于 git config、且不依赖 HOME，能穿透隔离，对 bash 脚本、node 进程、被隔离 HOME 的 pi 进程统一生效。

**两个注入点**：

| 层          | 注入点                           | 方式                                                                    |
| ----------- | -------------------------------- | ----------------------------------------------------------------------- |
| e2e（bash） | `test/e2e/scripts/run-e2e.sh`    | 顶层 `export GIT_*`（无条件覆盖）                                       |
| vitest      | `test/vitest/setup/git-ident.ts` | `process.env.GIT_* = ...`（经 `vitest.config.ts` 的 `setupFiles` 加载） |

**统一身份值**：`CI Bot <ci@nano-pi-agent-creator.invalid>`（`.invalid` 是 RFC 2606 保留域名，声明非真实邮箱）。

**写测试时**：直接 `git commit`，不要 `git config user.*`，也不要给 `execSync`/`spawnSync` 传 `env: {...GIT_*...}`——环境变量已由注入点统一提供。

## TUI 模式测试

所有 TUI e2e 测试统一使用 **expect** 作为 PTY 后端。

> **TUI 用例卡在 `Radius extends your Pi / enter to sign up`**（300s 预算被打爆，看起来像用例挂起）＝ pi 1.9.x
> 在全新 HOME 里首次启动会播「Pi → Radius」一次性登场动画，应用界面根本没渲染，`wait_for` 永远等不到。
> 修法已在 `test/e2e/helpers/tui-functions.sh` 的 `tui_setup_sandbox_home` 里：往沙箱
> `<HOME>/.pi/agent/settings.json` 合并写 `"radiusIntroShown": true`（pi 1.10.0 起默认不播，但 e2e 要跑在 1.9.x 上）。
> 自建沙箱的 print-mode 用例也要照抄这一行，否则同一台机器上 `--tui` 与自有沙箱的行为会不一致。
>
> **本地排障：`posix_spawnp failed`**（vitest TUI 用例全红，连 `/bin/echo` 都 spawn 不了）＝ `node-pty` 的
> `prebuilds/<platform>-<arch>/spawn-helper` 丢了可执行位（`npm ci` / `npm i` 解包后常见）。修复：
> `chmod +x node_modules/node-pty/prebuilds/$(node -p "process.platform+'-'+process.arch")/spawn-helper`，
> 或 `npm rebuild node-pty`。**与被测 pi 版本无关**（CI 由 `scripts/setup-ci.sh` 的 rebuild 步骤兜住）。

### 两种测试模式

| 模式 | 函数              | 适用场景                      | 文件                       |
| ---- | ----------------- | ----------------------------- | -------------------------- |
| bash | `tui_expect_test` | 所有 TUI 交互（含多轮按键块） | `tui-expect.smoke.test.sh` |

> 独立 `.exp` 脚本**不再作为新测试的形态**：脱离 `tui_expect_test` 就拿不到沙箱、就绪门与两段式收尾，
> pi 1.0 起 fullscreen 场景下长期假失败（`quit/tui-integration.test.exp` 已删除）。
> **已登记的唯一例外：`extensions/sync-tool/tui-integration.test.exp`**（被 runner 执行并通过）。
> 它测的是 `scripts/sync-to-local-pi.ts` 的 raw-mode 多选**命令行提示**（不经 pi TUI、不涉 fullscreen，
> 自建 `mktemp` 沙箱并直接驱动 `tsx`），因此不受上面那条 fullscreen 假失败的影响；改成
> `tui-expect.smoke.test.sh` 反而要额外起一个 pi 会话。
> 该例外由 `test/vitest/scripts/e2e-exp-allowlist.test.ts` 固定：新增 `.exp` 必须在白名单里登记理由，
> 否则 `npm test` 失败。

> **`tui_run_pi_test` 已废弃**：原 script+heredoc 函数保留但不再用于新测试。所有 TUI 测试已迁移至 expect。

### bash 测试（tui_expect_test）

```bash
test_it "loads in TUI mode without crash" <<'TEST'
  tui_expect_test "pi-logger,my-ext" '
    send "/command\r"
    sleep 3
  ' 15
  if [[ "$TUI_EXIT_CODE" -eq 0 ]]; then
    echo "PASS"
  fi
  tui_assert_contains "expected text"
  tui_cleanup
TEST
```

### 交互测试（tui_expect_test）

```bash
test_it "opens panel and responds to keys" <<'TEST'
  tui_expect_test "pi-logger,my-ext" '
    send "/command\r"
    sleep 1
    expect -re {Panel Title} { }
    send "m"
    sleep 0.3
    expect -re {Marked} { }
    send "\033"
  ' 15
  tui_cleanup
TEST
```

### 集中式长树测试（重前置场景）

当多个交互都依赖**相同的重前置**（如构造 20 条消息的长会话树，每个进程都要重发一遍），
应合并到**单个 pi 进程**，共享一次前置构造，避免重复支付固定等待。

参考实现：`test/e2e/extensions/pi-session-tree/tui-expect.smoke.test.sh` 的
`consolidated long-tree panel interactions` 用例（8 个交互合并，~85s，替代原 8×~30s）。

**失败定位约定**（合并用例内必须遵守）：

```tcl
proc fail {step reason} { puts "FAIL_MARKER step=$step reason=$reason"; exit 1 }
proc step_begin {id name} { puts "STEP_BEGIN $id $name" }
proc step_ok   {id name} { puts "STEP_OK   $id $name" }
```

- 每个交互前后输出 `STEP_BEGIN <id> <名称>` / `STEP_OK <id> <名称>`
- 断言失败统一走 `fail <id> <原因>`（输出 `FAIL_MARKER step=<id> reason=<原因>` 后退出）
- bash 层 `TUI_EXIT_CODE != 0` 时 grep `FAIL_MARKER` + 末尾可见输出，直接定位失败步骤

**日志搜集位置**（每次运行自动持久化到 `test/results/<ts>/extensions/<name>/cases/`）：

| 日志            | 路径                   | 内容                                          |
| --------------- | ---------------------- | --------------------------------------------- |
| expect 完整输出 | `<NNN>-tui-output.log` | 全部 PTY 输出 + STEP/FAIL_MARKER 轨迹         |
| pi-logger 日志  | `<NNN>-logs/`          | 扩展自身 error/warn（按插件分文件）           |
| pi-tui 渲染诊断 | `render-*.log`         | `PI_TUI_DEBUG=1` 时的 diff 渲染帧（重影排查） |

## 结果解读

- **PASS** — 自动化断言通过
- **FAIL** — 自动化断言失败
- **[REVIEW]** — 需 AI 人工衡量（如渲染效果、超宽检测等）

`[REVIEW]` 数量 ≤20 时由 AI 逐条衡量，>20 时建议用户手动比对。

## Husky Hook 体系（CI 是绝对标准，本地分层对齐）

项目使用 husky v9 管理 git hooks，按分层策略组织：**CI 是绝对标准（全部阻塞），本地 hook 轻重分层对齐 CI，但跳过耗时步骤。**

| 层             | 触发时机     | 耗时 | format:check | typecheck            | lint/eslint + config/ADR 门禁                 | test (vitest) | e2e                         | semgrep       |
| -------------- | ------------ | ---- | ------------ | -------------------- | --------------------------------------------- | ------------- | --------------------------- | ------------- |
| **CI**         | `git push`   | 全量 | ✅ 阻塞      | ✅ 阻塞              | ✅ 阻塞（含 `lint:config:anchor`/`lint:adr`） | ✅ 阻塞       | ✅ 阻塞（分片矩阵）         | ✅ ERROR 阻塞 |
| **pre-push**   | `git push`   | 中   | —            | ✅ 有 .ts 变更时阻塞 | ✅ ADR 门禁（无条件）+ config 锚点（.ts）     | ✅ 阻塞       | —（默认交 CI，见 ADR-0149） | —             |
| **pre-commit** | `git commit` | ~5s  | ✅ 阻塞      | —                    | ✅ auto-fix 仅 staged                         | ✅ 阻塞       | —                           | —             |

> CI `config-compliance` job 里 **`npm run lint:config:anchor` 是阻塞项**（仓库级配置必须显式锚仓库根，见
> [`extensions/meta/pi-config/README.md`](../extensions/meta/pi-config/README.md)「项目级配置的解析锚点」）；历史欠账较多的 `lint:config`（规则 1/2）仍为 WARN。
> 同一 job 还有一步**生成物过期检查**：`npm run docs:extensions && git diff --exit-code -- docs/extensions-reference.md`
> —— 该文档自称「自动生成、勿手改」，不重跑生成器就会悄悄落后（2026-11 实测 4 个新插件缺席）。

**① pre-commit：提交前轻量校验（`.husky/pre-commit`）**

只跑快速检查（~5s），重量级留给 pre-push 和 CI：

1. **`lint-staged`** — 对 staged 文件自动运行 `prettier --write` + `eslint --fix`
2. **`format:check`** — `prettier --check .` 全局格式校验（prettier ~2s，对齐 CI `format` job）
3. **`npm test`** — Vitest 单元测试（对齐 CI `unit-tests` job）

```bash
# 手动触发 pre-commit 测试
npx husky run pre-commit
```

**② pre-push：推送前较重校验（`.husky/pre-push`）**

1. **`lint:adr`** — **无条件**运行（纯文本扫描 <1s，放在「无变更文件即退出」之前，对齐 CI `config-compliance` job）
2. **`typecheck`** — 仅当有 `.ts/.tsx` 变更时运行 `tsc --noEmit`（阻塞，对齐 CI）
3. **`lint:config:anchor`** — 仅当有 `.ts/.tsx` 变更时运行（阻塞，对齐 CI `config-compliance` job）
4. **`npm test`** — Vitest 单元测试（阻塞，对齐 CI `unit-tests` job）
5. **e2e 测试** — **默认不跑**（[ADR-0149](../docs/adr/0149-prepush-hook-e2e-to-ci.md)）：`git push` 的执行顺序是「先建立远端连接、再跑 pre-push hook」，
   本仓的模块数下逐模块 e2e 会让连接空闲到被 GitHub 断开，hook 退出后 git 写死连接 → **SIGPIPE，退出码 141，
   且无任何 push 输出**（现象上很像权限/网络问题，极易误判）。受影响模块的 e2e 改由 CI 分片矩阵阻塞覆盖。
   本地需要该信号时用 `PI_PREPUSH_E2E=1 git push`：此时自动检测本次推送变更的扩展/技能，只运行受影响模块；
   若变更的是 `test/e2e/scripts/*` 或 `test/e2e/helpers/*`（运行器/助手，影响**所有**模块），额外跑 `--shard 0/8`
   代表分片当金丝雀（脚本语法、参数解析、分片选择、沙箱/expect 助手失效这类全局回归），全量仍由 CI 覆盖。
6. **ssh 保活**（[ADR-0149](../docs/adr/0149-prepush-hook-e2e-to-ci.md) D2）—— 仓库级 `core.sshCommand` 带 `ServerAliveInterval`，
   防止任何「连接已建立但长时间无字节」的推送被对端按空闲断开。

```bash
# 修改 extensions/auto/loop/index.ts → 推送前想本地跑该模块 e2e:
PI_PREPUSH_E2E=1 git push            # hook 自动跑到 loop 模块
bash test/e2e/scripts/run-e2e.sh --ext loop   # 或手动指定
```

> pre-commit 是 `git commit` 时触发，pre-push 是 `git push` 时触发。若需要跳过 hook 使用 `--no-verify` 参数。
>
> **⚠️ 对 coding agent 的约束**：本项目的 commit/sync 工具和 ci-watch 修复流程中，prompt 已约束 agent 不得使用 `--no-verify` 跳过 hook。如需手动维护，请在 commit 前确保 `npm run format:check && npm run typecheck` 通过。

## Mock LLM 测试辅助扩展（e2e 只 mock 大模型）

一种特殊的测试辅助扩展是 **mock-llm**，用于在 e2e 测试中替代真实 LLM API 调用。实现原理：

1. 使用 `@earendil-works/pi-ai` 内置的 `registerFauxProvider()` 创建虚假 provider
2. 通过 `pi.registerProvider(name, config)` 将模型注册到 ModelRegistry
3. 在 `session_start` 中用 `pi.setModel()` 切换到 mock 模型

**关键实现要点：**

```typescript
// 注意：registerFauxProvider 只在 `@earendil-works/pi-ai/compat` 子路径导出，
// 主入口 `@earendil-works/pi-ai` 无此导出（会导致类型推断为 any）。
import {
	registerFauxProvider,
	fauxAssistantMessage,
	fauxToolCall,
} from '@earendil-works/pi-ai/compat';
import type { ExtensionAPI, ProviderConfig } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	const faux = registerFauxProvider({
		provider: 'mock-llm',
		models: [{ id: 'mock-model-1', name: 'Mock Model' }],
	});
	// registerFauxProvider 已内部注册 streamSimple，无需额外传入
	// 只需将模型注册到 ModelRegistry 使 ctx.modelRegistry.find() 可用
	pi.registerProvider('mock-llm', {
		name: 'Mock LLM Provider',
		api: faux.api as ProviderConfig['api'],
		baseUrl: 'http://localhost:0',
		apiKey: 'mock-key-noop',
		models: faux.models.map((m) => ({
			id: m.id,
			name: m.name ?? m.id,
			api: faux.api as ProviderConfig['api'],
			provider: 'mock-llm',
			apiKey: 'mock-key-noop',
			baseUrl: 'http://localhost:0',
			input: m.input ?? (['text', 'image'] as const),
			reasoning: m.reasoning ?? false,
		})),
	});
	faux.setResponses([fauxAssistantMessage('Mock LLM is ready.')]);
	pi.on('session_start', async (_event, ctx) => {
		const model = ctx.modelRegistry.find('mock-llm', 'mock-model-1');
		if (model) await pi.setModel(model);
	});
}
```

**在 smoke 测试中使用：** 因 mock-llm 在 `test/` 下，需手动搭建沙箱 + HOME 隔离：

```bash
mkdir -p "$test_home/.pi/extensions/mock-llm"
cp "$ROOT_DIR/test/e2e/extensions/<target>/helpers/mock-llm.ts" \
  "$test_home/.pi/extensions/mock-llm/index.ts"
HOME="$test_home/home" pi -a --no-session -p "hi"
```

**完整示例：** `test/e2e/extensions/pi-rate-limiter/smoke.test.sh`

**环境变量（可叠加）：**

| 变量                                                                     | 作用                                                                               |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `MOCK_LLM_REPEAT=N`                                                      | 补足 N 个相同响应，构造多条消息的稳定长树（>20 节点触发滚动路径）                  |
| `MOCK_LLM_TOOL_CALLS=N`                                                  | 前 N 轮返回 bash 工具调用（echo），让 agent 执行产生多轮 entry                     |
| `MOCK_LLM_RECORD_CONTEXT=1`                                              | 记录每次请求的 provider 序列化 context 到 stdout，供断言「LLM 收到零文本」         |
| `MOCK_LLM_COST='{"input":3,"output":15,"cacheRead":0.3,"cacheWrite":3}'` | 按 USD/1M tokens 给 mock 消息算出 `usage.cost`，供「读/改 `usage.cost`」的插件断言 |

> `MOCK_LLM_COST` 存在的原因：faux provider 在流里把 `usage.cost` 显式写成 0，pi 核心不会替它重算，
> 于是「按倍数折算成本」这类扩展拿到的永远是 0，断言无从下手。该 handler 必须排在**被测扩展之前**
> （`run-e2e.sh` 把 `mock-llm` 排在扩展列表首位），否则被测扩展看到的是 0 而不是价目。
> 用法参考 `test/e2e/extensions/pi-dynamic-pricing/tui-expect.smoke.test.sh`。字段缺失会直接抛错（不静默按 0 处理）。

**压缩/继续类集成链路必须用 TUI 模式验证。** 两个关键事实：

1. `ctx.compact()` 是 fire-and-forget——`-p`（打印模式）下 pi 处理完 prompt 立即退出，
   摘要→onComplete 异步链来不及完成，日志只见「触发信号」、无 onComplete/onError。
   只有 `pi -a`（TUI 交互模式，pi 不退出）才能确定性验证压缩完成 + auto-continue。
   `--no-session` **不影响**这条链路（内存会话同样有 branch，`prepareCompaction` 照常返回 preparation）：
   实测 `pi -a --no-session` 连发 12 条 prompt 一样压缩成功并 auto-continue，故按
   「Pi 启动参数约定」默认加 `--no-session` 即可。真正的不确定项是 `-p`（打印模式处理完即退出）。
2. Pi 的 `prepareCompaction` 用 `keepRecentTokens=20000` 从后往前累积找切分点。
   **单条超长 user 消息会把切分点顶到第一条消息**，`messagesToSummarize` 为空
   （报 "Nothing to compact"）。要触发成功压缩，需**多条 user 消息**（每条 <20000
   tokens，累积 >20000）让切分点落在中间——可通过连续发多个 prompt，或用
   `MOCK_LLM_TOOL_CALLS` 叠加 `MOCK_LLM_RECORD_CONTEXT` 让工具调用积累多轮 entry。

完整链路用例参考：`test/e2e/extensions/custom-compaction/tui-expect.smoke.test.sh`
的「invisible continue full chain」用例。

详见上文「[Mock LLM 测试辅助扩展](#mock-llm-测试辅助扩展e2e-只-mock-大模型)」一节。

## TUI 测试速查表（`tui_expect_test` API / 注意事项）

**和普通测试的区别：**

| 维度     | 普通测试 (smoke.test.sh)   | TUI 测试 (tui-expect.smoke.test.sh) |
| -------- | -------------------------- | ----------------------------------- |
| Pi 模式  | `pi -a -p`（`-p` = print） | `pi -a`（TUI 交互）                 |
| 测试手段 | 发送 prompt，检查 stdout   | 通过 PTY 发送按键，捕获屏幕输出     |
| 验证方式 | exit code + 日志 grep      | ANSI 输出剥离后文本匹配             |
| 适用场景 | 加载、工具调用、日志       | 覆盖层渲染、键盘交互、快捷键        |

**快速参考：**

```bash
# 运行 TUI 测试
bash test/e2e/scripts/run-e2e.sh --ext quit --tui

# 不指定 --tui 时会自动补充运行 tui-expect.smoke.test.sh
bash test/e2e/scripts/run-e2e.sh --ext quit    # 同时跑 smoke + tui
```

**TUI 测试文件命名：** `test/e2e/extensions/<name>/tui-expect.smoke.test.sh`

**核心 API（定义在 `test/e2e/helpers/tui-functions.sh`）：**

| 函数                                          | 用途                   |
| --------------------------------------------- | ---------------------- |
| `tui_expect_test <exts> <commands> <timeout>` | expect 驱动的 TUI 测试 |
| `tui_assert_contains <text>`                  | 断言 TUI 输出包含文本  |
| `tui_assert_matches <regex>`                  | 断言 TUI 输出匹配正则  |
| `tui_cleanup`                                 | 清理临时文件           |

**注意事项：**

- TUI 测试在隔离沙箱中运行，会自动创建 `node_modules/@zenone/pi-logger` 链接
- **自建沙箱必须种 `radiusIntroShown`**：pi 内置的「Pi to Radius」开场动画只在首次启动播放，
  全新 HOME 会让它每轮都盖住 TUI（等不到 `wait_for` 的画面，表现为 300s 硬超时）。用
  `tui_seed_sandbox_settings "$HOME/.pi/agent"`（bash 侧）／`sandbox.ts` 已内置（node 侧）
- **避免触发 LLM 调用**（不要发 `hi`/`hello`），直接发 `/command` 即可
- `session_shutdown` 中的输出可能因 PTY 关闭而丢失
- 退出码 124（timeout）在 LLM 未返回时是预期的

**已有样例：** `test/e2e/extensions/quit/tui-expect.smoke.test.sh`（卡片内容断言）、
`test/e2e/extensions/tools/tui-expect.smoke.test.sh`（面板 + 开关 + 计数变化）。

> 独立 `.exp` 脚本（如已删除的 `quit/tui-integration.test.exp`）不再是推荐形态：它拿不到
> `tui_expect_test` 的沙箱/就绪门/收尾兜底，pi 1.0 起 fullscreen 后长期失败。多轮 expect/send 一律写成
> `test_it ... <<'TEST'` 里的命令块。

完整文档见本文件与 [`skills/tooling/e2e-test/SKILL.md`](../skills/tooling/e2e-test/SKILL.md)。

## 测试辅助扩展示例（跨扩展交互）

**`test/e2e/extensions/tools/helpers/dynamic-registrar.ts`**

- 通过 `pi.registerTool()` 模拟 MCP 工具的注册行为
- 测试用例中通过手动拷贝 + `pi -a --no-session` 运行，不使用 `run_pi_and_check`（因其只搜索 `extensions/` 目录）
- 参考模板：

```typescript
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('my-helper');

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: 'mock_tool',
		label: 'Mock Tool',
		description: '...',
		parameters: { type: 'object', properties: {}, required: [] },
		execute: async () => ({
			content: [{ type: 'text', text: 'mock result' }],
			details: undefined,
		}),
	});
	log.info('mock_tool registered');
}
```

测试用例中使用手动隔离环境（见 `test/e2e/extensions/tools/smoke.test.sh` 的场景 4/5）。
