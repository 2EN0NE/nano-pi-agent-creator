# Agent Stuff

[![CI](https://github.com/2EN0NE/nano-pi-agent-creator/actions/workflows/ci.yml/badge.svg)](https://github.com/2EN0NE/nano-pi-agent-creator/actions/workflows/ci.yml)

> 这个仓库forked from mitsuhiko/agent-stuff，是我在不同项目里复用的 Pi 代理资源集合。

## 🚀 快速开始

要在本地 Pi 代理中使用这些扩展、技能和主题，请按以下步骤操作：

### 1. 安装依赖

```bash
# 在工程根目录执行
npm install
```

这会安装所有必需的依赖，包括通过 `file:` 协议引用的本地包 `@zenone/pi-logger`。

> ⚠️ `@zenone/pi-logger` 是一个本地 npm 包（位于 `extensions/meta/pi-logger/`），**不发布到 npm registry**。
> `npm install` 会通过 `file:extensions/meta/pi-logger` 将其软链接到 `node_modules/@zenone/pi-logger`，
> 供 Pi 的 jiti 加载器解析使用。

### 2. 配置同步 Profile

编辑 [`scripts/sync-profiles.yaml`](scripts/sync-profiles.yaml)，按需调整 Profile：

```yaml
profiles:
    user-install:
        description: '安装所有资源到用户全局 Pi 代理目录'
        target: '~/.pi/agent' # 目标目录
        extensions: '*' # 同步全部扩展
        skills: '*' # 同步全部技能
        themes: '*' # 同步全部主题
        prompts: ['*'] # 同步全部命令提示
        exclude:
            extensions: ['sandbox'] # 排除某些扩展（如需要手动 npm install 的）
```

你也可以创建多个 Profile 用于不同场景（开发测试、生产安装等）。

### 3. 同步到本地 Pi 代理

```bash
# 默认同步到项目目录（.pi/），供 Pi 自动发现所有扩展、技能和主题
npx tsx scripts/sync-to-local-pi.ts

# 也可指定 Profile
npx tsx scripts/sync-to-local-pi.ts --profile user-install
```

### 4. 启动 Pi

同步完成后，启动 Pi 即可自动发现这些扩展、技能和主题：

```bash
pi
```

## 跨平台支持

macOS / Linux 全功能。Windows 原生可用：能 clone、跑测试、跑 `sync`；不能跑 `e2e` 与离线打包。
**没有列出"支持"的，就是没有承诺**——完整边界、例外清单与排障步骤见 [docs/platform-support.md](docs/platform-support.md)（决策见 [ADR-0151](docs/adr/0151-windows-portability-baseline.md) `D6`）。

| 能力                                               | macOS / Linux        | Windows（原生）          | Windows（Git Bash / WSL） |
| -------------------------------------------------- | -------------------- | ------------------------ | ------------------------- |
| `git clone` / `npm install`                        | ✅                   | ✅                       | ✅                        |
| `npm test`（vitest）、`format:check`、`lint*`      | ✅                   | ✅ ※                     | ✅                        |
| `npm run sync`（含 `@zenone/*` 链接、npm install） | ✅                   | ✅（junction，无需特权） | ✅                        |
| `npm run e2e`                                      | ✅                   | ❌                       | ✅                        |
| `scripts/offline.sh` 打包 / `install.sh`           | ✅（目标是老 Linux） | ❌                       | ❌                        |

※ 少量用例依赖 POSIX shell 或符号链接特权（Windows 原生下要额外一步），清单见 [例外清单](docs/platform-support.md#例外清单)。

## 🧪 测试

工程提供两层测试框架：

### bash e2e 测试（全量覆盖）

```bash
# 运行指定扩展的 e2e 测试
bash test/e2e/scripts/run-e2e.sh --ext pi-logger

# 运行指定技能的 e2e 测试
bash test/e2e/scripts/run-e2e.sh --skill e2e-test

# CI 模式（自动注入 mock-llm，无需 API Key）
CI=true bash test/e2e/scripts/run-e2e.sh --ext btw
```

### Vitest 结构化测试（推荐新扩展）

```bash
npm test           # 运行一次
npm run test:watch # 监听模式
npm run test:ci    # CI 模式（输出 JUnit XML）
```

测试结果统一存放于 `test/results/`，CI 中自动上传为 artifact。

### TUI Headless 测试（组件级）

对 TUI 组件的渲染输出和交互逻辑进行 **headless snapshot 测试**，无需启动真实终端。通过 MockTerminal + any 桥接技术，在 Node.js 进程内获取含完整 ANSI 颜色的渲染结果。

```typescript
import {
	MockTerminal,
	InteractiveMockTerminal,
	renderToSnapshot,
	stripAnsi,
	assertWithinWidth,
	diffSnapshots,
} from './src/tui-testing/index.js';
```

**所有涉及 TUI 渲染的开发必须使用此框架验证。** 详见 [`AGENTS.md` 的 TUI 测试强制要求](AGENTS.md#tui-测试强制要求-强制) 和 [`docs/ui/template-ui/tui-headless-testing.md`](docs/ui/template-ui/tui-headless-testing.md)。

## 🔄 CI 与 Git Hooks

项目采用分层校验策略：**CI 是绝对标准（全部阻塞对齐），本地 hook 轻重分层。**

| 检查项                       | CI（阻塞） | pre-push                    | pre-commit            |
| ---------------------------- | ---------- | --------------------------- | --------------------- |
| **format:check** (Prettier)  | ✅ 阻塞    | —                           | ✅ 阻塞（~2s）        |
| **typecheck** (tsc --noEmit) | ✅ 阻塞    | ✅ 有 .ts 变更时阻塞        | —                     |
| **lint** (ESLint)            | ✅ 阻塞    | —                           | ✅ auto-fix 仅 staged |
| **test** (Vitest)            | ✅ 阻塞    | ✅ 阻塞                     | ✅ 阻塞               |
| **e2e** (bash 集成测试)      | ✅ 阻塞    | —（默认交 CI，见 ADR-0149） | —                     |
| **semgrep** ERROR            | ✅ 阻塞    | —                           | —                     |

> `npm run check` 里含 `semgrep:ci`，需要**本机已安装 semgrep**（`brew install semgrep`，或 `uv tool install semgrep`），否则该步直接失败。
> `semgrep:ci` 只阻塞 **ERROR** 级（与 CI 的阻塞 job 一致）；WARNING 级用 `npm run semgrep:report` 看，不阻塞。

### CI Pipeline

在 GitHub Actions（`.github/workflows/ci.yml`）中自动运行。所有 job 均为阻塞（merge gate）：

- **Prettier** — `npm run format:check`
- **TypeScript** — `npm run typecheck`
- **ESLint** — `npm run lint`
- **Vitest** — `npm test`（单元测试）
- **E2E Tests** — `bash test/e2e/scripts/run-e2e.sh`（集成测试，使用 mock-llm 自动注入，无需 API Key）
- **生成文档过期** — `npm run docs:extensions` 后 `git diff --exit-code -- docs/extensions-reference.md`
  （`docs/extensions-reference.md` 是自动生成的，不重跑生成器就会被判过期）
- **Semgrep** — ERROR 级别阻塞，WARNING 参考
- **ADR 索引一致性** — `npm run lint:adr` 内含 `gen-adr-index --check`：改了 ADR 却没重跑
  `npm run adr:index`（`docs/adr/INDEX.md` 未更新）即红
- **SPEC 结构** — `npm run lint:specs`：编号/H1/状态词/`governed-by` 归口/章节骨架/全仓引用可达
  （`docs/specs/TEMPLATE.md`）
- **nightly 全量 e2e**（`schedule`，非 merge gate）— 每日 UTC 18:00 在 **`dev`** 上跑 8 分片矩阵
    - 3 个专用 job（ADR-0118；`schedule` 只在默认分支触发，故用 `CI_CHECKOUT_REF` 显式锚 dev）
- **Maintenance health**（非 merge gate）— `node scripts/health.mjs` 的输出写进 job summary
  （AGENTS.md 余量 / 全量停摆 / ADR 索引漂移 / `test/results` 保留量）。本地同样可跑：
  `node scripts/health.mjs [--json]`；`--prune [--dry-run]` 按保留策略清理 `test/results/`

### Git Hooks（husky v9）

| Hook                              | 触发时机     | 耗时 | 检查内容                                                                                                                                |
| --------------------------------- | ------------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [`pre-commit`](.husky/pre-commit) | `git commit` | ~5s  | lint-staged auto-fix + format:check + vitest                                                                                            |
| [`pre-push`](.husky/pre-push)     | `git push`   | 中   | typecheck（.ts 变更时）+ vitest（e2e 默认交 CI，需本地跑用 `PI_PREPUSH_E2E=1`，见 [ADR-0149](docs/adr/0149-prepush-hook-e2e-to-ci.md)） |

> **对 coding agent**：commit/sync/ci-watch 等工具已被约束不使用 `--no-verify` 跳过 hook。
> 手动维护时，提交前确保 `npm run format:check && npm run typecheck` 通过。

## 🌿 分支与 worktree 工作流

本项目采用三层分支模型，worktree 按 extensions 子类划分：

```
worktree(特性分支)  --squash-->  dev(集成主干)  --merge-->  main(发布分支)
```

| 边界           | 方式                 | 说明                                                                     |
| -------------- | -------------------- | ------------------------------------------------------------------------ |
| worktree → dev | `git merge --squash` | dev 历史干净，1 特性 = 1 提交；worktree 复用前需 `reset --hard dev` 对齐 |
| dev → main     | `git merge --no-ff`  | dev 永不 reset、连续开发；main 历史 = dev 历史 + 1 个 release merge 提交 |

### worktree 一键重建

6 个 worktree 对应 extensions 子类（bugfix 为跨类修复）：

| worktree      | 分支               | 对应                       |
| ------------- | ------------------ | -------------------------- |
| bugfix        | `wt/bugfix`        | 跨类 bug 修复              |
| context       | `wt/context`       | `extensions/context`       |
| observability | `wt/observability` | `extensions/observability` |
| security      | `wt/security`      | `extensions/security`      |
| tool          | `wt/tool`          | `extensions/accuracy`      |
| verification  | `wt/verification`  | `extensions/verification`  |

```bash
# 清空并重建全部 worktree（从当前 dev 拉）
bash scripts/recreate-worktrees.sh

# 仅重建某一个
bash scripts/recreate-worktrees.sh context
```

> ⚠️ 脚本会删除对应 worktree 目录及其分支，**未提交改动会丢失**。运行前请确认各 worktree 无未提交工作。

### 发版流程

```bash
# ① 特性开发在 worktree 完成 → 合入 dev（squash）
git checkout dev && git merge --squash wt/xxx && git commit -m "feat(xxx): ..."

# ② 发版：dev → main（merge，不打乱 main）；tag 用 annotated 并一并推送
git checkout main && git merge --no-ff dev -m "release: vX.Y.Z" \
  && git tag -a "vX.Y.Z" -m "release: vX.Y.Z" \
  && git push --follow-tags origin main
```

详细规范见 [`AGENTS.md`](AGENTS.md#分支管理规范)。

## 📦 同步脚本

详细用法、配置文件参考、内联模式、增量同步机制、npm install 处理等请参见 [docs/sync-tool.md](docs/sync-tool.md)。

### 快速参考

```bash
# 查看帮助
npx tsx scripts/sync-to-local-pi.ts --help

# 同步到项目目录（默认 Profile）
npx tsx scripts/sync-to-local-pi.ts

# 同步到用户全局目录（供 Pi 自动发现）
npx tsx scripts/sync-to-local-pi.ts --profile user-install

# 开发时快速测试（内联模式，无需编辑配置文件）
npx tsx scripts/sync-to-local-pi.ts --ext sandbox --target ./.pi/test
```

## 本地依赖解析

当扩展通过 `file:` 协议引用本地包（如 `@zenone/pi-logger`）时，同步脚本会自动处理依赖解析。详见 [docs/sync-tool.md](docs/sync-tool.md#本地依赖处理)。

## 🌐 离线环境部署

把 pi 运行时 + 本仓库插件体系（扩展/技能/主题/提示）+ 第三方插件带到**无网、无 sudo 的老 Linux** 上。
一条命令打包、一条命令安装；决策与取舍见 [ADR-0069](docs/adr/0069-offline-bundle-source-install-and-degradation.md)，
完整操作手册（升级 / 迁移 / 排障 / 老 glibc 对照）见 [docs/offline-deployment.md](docs/offline-deployment.md)。

```bash
# ① 源机（macOS，有网）打包 → 产物在 tmp/offline/
bash scripts/offline.sh pack --arch x64
#   常用选项：--arch arm64 | --with-node（目标机没有 node 时自带）| -o DIR

# ② 目标机（Linux，离线）：把 tar.gz、其 .sha256、install.sh 拷到同一目录后
bash install.sh pi-offline-<版本>-x64.tar.gz
```

### 离线环境要点

- **交付物是三个文件**：`pi-offline-<版本>-<arch>.tar.gz`、`.sha256`、独立 `install.sh`（目标机不需要仓库、npm、网络）。
- **安装位置全在 `$HOME`**：运行时 `~/.local/share/pi-offline/runtime/`，启动器 `~/.local/bin/pi`（自动注入
  `PI_OFFLINE=1`），agent 目录 `~/.pi/agent/`，并在 `~/.bashrc` 维护带标记的 PATH 块。
- **升级是"备份后替换"**：`settings.json` / `extensions-data/` / `skills/` / `themes/` / `prompts/` 先备份到
  `.config-backup-<时间戳>/` 再替换（`--restore-config <ts>` 可回填）；`auth.json` / `models.json` 与
  `sessions/` 等历史缓存**完全不读不写**。
- **旧版 `restore` 布局的机器（例如 0.7x）会被识别为迁移安装**：配置照样先备份；旧扩展默认保留并在日志里列出
  （加 `--prune-unknown-extensions` 移入 `extensions-disabled/`）；旧运行时 `~/.local/share/pi-runtime`
  加 `--remove-legacy-runtime` 清理。
- **失败隔离**：安装后跑加载探针，把**入口导入失败**的扩展移入 `extensions-disabled/`，pi 仍能启动；
  原生包（sharp/fff/ast-grep…）失败只如实报告，由人工核对——老 glibc 上的降级清单见操作手册 §6。
- **模型配置**：`models.json` 需指向离线可达的本地模型（如 ollama `http://localhost:11434/v1`），否则 pi 报无 API key。
- **源机预览**：`bash scripts/offline/e2e.sh` 在本机沙箱里预演「全新安装 → 升级 → 迁移 → 回填」全流程（本机约 4~5 分钟，CI 最小 agent 目录约 90s）。

## 目录说明

### Skills

所有技能都在 [skills](skills) 目录中：

- [`/apple-mail`](skills/apple-mail) - 查看和搜索 Apple Mail 本地存储中的邮件，并提取附件。
- [`/commit`](skills/commit) - 使用简洁的 Conventional Commits 风格创建 git 提交。
- [`/frontend-design`](skills/frontend-design) - 设计并实现有特色的前端界面。
- [`/github`](skills/github) - 通过 gh CLI 与 GitHub 交互（Issue、PR、Run、API）。
- [`/librarian`](skills/librarian) - 缓存并刷新 ~/.cache/checkouts 下的远程 Git 仓库。
- [`/mermaid`](skills/mermaid) - 使用 Mermaid CLI 创建和校验 Mermaid 图表。
- [`/native-web-search`](skills/native-web-search) - 触发本机网页搜索，并生成简洁总结与来源链接。
- [`/sentry`](skills/sentry) - 获取并分析 Sentry 的问题、事件、事务和日志。
- [`/summarize`](skills/summarize) - 通过 uvx markitdown 将文件/URL 转为 Markdown，并生成摘要。
- [`/tmux`](skills/tmux) - 通过按键与 pane 输出抓取来驱动 tmux 会话。
- [`/update-changelog`](skills/update-changelog) - 根据用户可见的改动更新仓库变更日志。
- [`/uv`](skills/uv) - 使用 uv 管理 Python 依赖并执行脚本。
- [`/web-browser`](skills/web-browser) - 通过 Chrome/Chromium CDP 实现浏览器自动化。

### Pi Coding Agent Extensions

Pi Coding Agent 的扩展在 [extensions](extensions) 目录中，按功能分类存放：

#### 🏛️ 插件体系架构（先读这一节）

整个体系只认三条硬约定（详细判据、运行期桥清单、新代码归属速查见
[`docs/plugin-architecture.md`](docs/plugin-architecture.md)）：

1. **只向下依赖**：功能插件 → `extensions/meta/` 共享库 → Pi 内核 API。
   `meta/` 不得反向依赖功能分类，功能插件之间不得用相对路径互相 import。
2. **跨插件交接走运行期桥**（`globalThis.__xxxApi`）：对端在场就交接，不在场就**降级**。
   不因「没装那个插件」而让本插件报错，也不赌扩展加载顺序。
3. **两个同步 profile 互斥**：`user-install` 装到 `~/.pi/agent/`（所有项目共用），
   `project` 装到 `<repo>/.pi/`（仅本项目）。同一插件两侧都在，pi 启动时 flag/tool 重复注册会报错。

```mermaid
flowchart TB
    PI["Pi runtime<br/>ExtensionAPI · 事件总线 · 会话树 · provider"]
    subgraph FEAT["功能插件层 extensions/（按核心功能分类，一个插件只在一个分类）"]
        direction LR
        T["tui/<br/>交互界面"]
        C["context/<br/>上下文组装"]
        S["security/<br/>审计与安全"]
        A["auto/<br/>自动化"]
        AC["accuracy/<br/>更精准的工具"]
        V["verification/<br/>验证与评估"]
        O["observability/<br/>观察分析<br/>必须导出四件套"]
        BR["插件间交接：globalThis 桥<br/>__labApi · __shortcutsApi · __skillsApi …<br/>弱依赖，对端缺失即降级"]
    end
    subgraph SHARED["共享库层 extensions/meta/"]
        direction LR
        L1["pi-config 配置 · pi-logger 日志<br/>pi-state 状态 · pi-tui-helpers TUI 基元"]
        L2["pi-journal 事实流水 + 中央 marker 过滤<br/>pi-selector 无人值守判定 · pi-session-tree 树原语"]
        L3["pi-lab 实验 · pi-shortcuts 快捷键中枢<br/>preset 策略源 · pi-analytics-export 导出"]
    end
    FEAT -->|"import @zenone/*"| SHARED
    SHARED -->|"只用内核 API"| PI
```

```mermaid
flowchart LR
    SRC["本仓: extensions/ skills/ themes/ prompts/"]
    SRC -->|"sync --profile user-install"| G["~/.pi/agent/<br/>所有项目共用"]
    SRC -->|"sync --profile project"| P[".pi/<br/>仅本项目"]
    G -.->|"互斥：同一插件不得两侧同在"| P
```

具体名单以 [`scripts/sync-profiles.yaml`](scripts/sync-profiles.yaml) 为准，不要以本文档为权威。

#### 🖥️ [tui/](extensions/tui) — 交互界面

| 扩展                                                        | 说明                                                               | 快捷键          |
| ----------------------------------------------------------- | ------------------------------------------------------------------ | --------------- |
| [`answer.ts`](extensions/tui/answer/index.ts)               | 逐个回答问题的交互式 TUI                                           | `a`             |
| [`btw.ts`](extensions/tui/btw/index.ts)                     | 简易的 `/btw` 侧边聊天弹窗，关闭时可把摘要回注入主会话             |                 |
| [`files.ts`](extensions/tui/files.ts)                       | 统一的文件浏览器，整合 git 状态、会话引用、reveal/open/edit/diff   | `f o, f r, f q` |
| [`questionnaire.ts`](extensions/tui/questionnaire/index.ts) | 问卷工具，支持单选/多标签页                                        |                 |
| [`split-fork.ts`](extensions/tui/split-fork/index.ts)       | `/split-fork` 命令，分叉到 Ghostty 分屏新 pi 进程                  |                 |
| [`whimsical/`](extensions/tui/whimsical/)                   | working 行显示「Pi 此刻在干什么」的俏皮话（事件驱动，见 ADR-0114） |                 |
| [`session-tree-label/`](extensions/tui/session-tree-label/) | 快捷键给会话树节点打标签（子键 `l` + g/b 标记）                    | `l`             |

#### 🧩 [context/](extensions/context) — 上下文组装

| 扩展                                                                                            | 说明                                                                                   | 快捷键 |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------ |
| [`claude-rules.ts`](extensions/context/claude-rules/index.ts)                                   | 扫描 `.claude/rules/` 注入 system prompt                                               |        |
| [`custom-compaction/`](extensions/context/custom-compaction/)                                   | 自定义 compaction（触发时机 + 压缩机制双维度、adapter 插件体系、/custom-compact 命令） |        |
| [`goal.ts`](extensions/context/goal/index.ts)                                                   | 可选的 `/goal` 模式，支持长期目标持久化、状态控制                                      |        |
| [`demo-input-transform-streaming/`](extensions/context/demo-input-transform-streaming/index.ts) | 流式输入转换（演示：streamingBehavior）                                                |        |
| [`demo-prompt-customizer/`](extensions/context/demo-prompt-customizer/index.ts)                 | 根据活跃工具和技能自定义 system prompt（演示）                                         |        |
| [`prompt-editor.ts`](extensions/meta/prompt-editor.ts)                                          | 检查和控制 Pi 发送给模型的 prompt 组装过程，支持组件启用/禁用和内容编辑                | `e`    |
| [`resources-tree/`](extensions/context/resources-tree/)                                         | 资源树扫描，在 system header 中展示可用资源                                            | `r`    |

#### 🔒 [security/](extensions/security) — 审计与安全

| 扩展                                                                         | 说明                                              | 快捷键 |
| ---------------------------------------------------------------------------- | ------------------------------------------------- | ------ |
| [`confirm-destructive.ts`](extensions/security/confirm-destructive/index.ts) | 破坏性操作前确认（clear/switch/branch）           |        |
| [`dirty-repo-guard.ts`](extensions/security/dirty-repo-guard/index.ts)       | 有未提交变更时阻止会话切换                        |        |
| [`permission-gate/`](extensions/security/permission-gate/)                   | 危险 bash 命令前确认（rm -rf / sudo / chmod 777） |        |
| [`protected-paths.ts`](extensions/security/protected-paths/index.ts)         | 阻止 write/edit 到敏感路径（.env / .git/）        |        |
| [`trust-github-repos.ts`](extensions/security/trust-github-repos/index.ts)   | 自动记住受信 GitHub 所有者的检出信任状态          |        |
| [`sandbox/`](extensions/security/sandbox/)                                   | OS 级沙箱执行 bash（sandbox-exec / bubblewrap）   |        |

#### ⚙️ [auto/](extensions/auto) — 自动化

| 扩展                                                                   | 说明                                                                   | 快捷键 |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------ |
| [`auto-stage-on-exit.ts`](extensions/auto/auto-stage-on-exit/index.ts) | 退出时自动暂存变更文件                                                 |        |
| [`file-trigger.ts`](extensions/auto/file-trigger/index.ts)             | 文件触发器，外部系统可通过写入文件发消息                               |        |
| [`pi-rewind/`](extensions/auto/pi-rewind/)                             | 自动 checkpoint + `/rewind`/`/checkpoint` 回滚与存储管理               |        |
| [`loop.ts`](extensions/auto/loop/index.ts)                             | 快速迭代编码的提示循环，支持可选自动继续                               |        |
| [`no-sleep.ts`](extensions/auto/no-sleep/index.ts)                     | 防止 macOS 在 agent 运行时休眠                                         |        |
| [`notify.ts`](extensions/auto/notify/index.ts)                         | 代理任务结束后发送桌面原生通知                                         |        |
| [`continue.ts`](extensions/auto/continue/index.ts)                     | `/continue` 隐形续跑（模型零文本），忙时排队；落一条 `resume` 事件条目 | `c`    |
| [`control/`](extensions/auto/control/)                                 | 会话控制辅助工具（列出可控会话、跨会话通信，需 --session-control）     |        |
| [`pi-rate-limiter/`](extensions/auto/pi-rate-limiter/)                 | 速率限制，主动节流 + 自动恢复                                          |        |
| [`spin-guard/`](extensions/auto/spin-guard/)                           | 检测工具空转并记录 `hold`；不回退、不自动续跑                          |        |

#### 🎯 [accuracy/](extensions/accuracy) — 更精准强大信息获取与操作工具

| 扩展                                                                     | 说明                                                        | 快捷键 |
| ------------------------------------------------------------------------ | ----------------------------------------------------------- | ------ |
| [`bash-timeout.ts`](extensions/accuracy/bash-timeout/index.ts)           | bash 工具默认超时兜底（mac 无 GNU timeout，默认 300s 可配） |        |
| [`edit/`](extensions/accuracy/edit/)                                     | 替换内置 edit，支持批量 multi 和 Codex 风格 patch 及预检验  |        |
| [`structured-output.ts`](extensions/accuracy/structured-output/index.ts) | 结构化输出工具，支持 terminate: true                        |        |
| [`todos/`](extensions/accuracy/todos/)                                   | 基于文件存储的 todo 管理扩展                                |        |
| [`truncated-tool.ts`](extensions/accuracy/truncated-tool/index.ts)       | 工具输出截断示例（rg 包装器）                               |        |
| [`uv/`](extensions/accuracy/uv/)                                         | 面向 uv 的 Python 工作流辅助工具                            |        |

#### ✅ [verification/](extensions/verification) — 验证与评估

| 扩展                                        | 说明                                                      | 快捷键 |
| ------------------------------------------- | --------------------------------------------------------- | ------ |
| [`review/`](extensions/verification/review) | 代码评审 + 测试覆盖分析（profile 驱动，/review 先选方案） |        |

#### 🔭 [observability/](extensions/observability) — 观察分析

| 扩展                                                                        | 说明                                                                                                 | 快捷键 |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------ |
| [`session-analytics/`](extensions/observability/session-analytics/index.ts) | 7/30/90 天会话用量分析面板（日历热力图 + 维度分解）；面板内按 `e` 导出快照（CSV + meta + 静态 HTML） |        |

#### 🔧 [meta/](extensions/meta) — 元插件

| 扩展                                                     | 说明                                                           | 快捷键 |
| -------------------------------------------------------- | -------------------------------------------------------------- | ------ |
| [`commands.ts`](extensions/meta/commands.ts)             | `/commands` 列出所有可用命令                                   |        |
| [`preset.ts`](extensions/meta/preset.ts)                 | 预设配置管理（model/tools/instructions），支持 CLI/命令/快捷键 | `p`    |
| [`skills.ts`](extensions/meta/skills.ts)                 | `/skills` 交互式启停技能，持久化配置                           |        |
| [`tools.ts`](extensions/meta/tools.ts)                   | `/tools` 交互式启停工具，支持 MCP 延迟注册                     |        |
| [`pi-logger/`](extensions/meta/pi-logger/)               | 统一日志基础设施，所有扩展通过 `createLogger()` 接入           |        |
| [`pi-journal/`](extensions/meta/pi-journal/)             | 会话事实流水（埋点事实 + 隐形 marker 中央过滤 + `/journal`）   |        |
| [`_widget-wrangler/`](extensions/meta/_widget-wrangler/) | `/wrangle` 统一管理所有 widget/status 显示隐藏                 | `w`    |

### 文档（ADR / SPEC / 索引）

三层按「它回答哪个问题」切分（ADR-0120 D1）；「一条约束该由谁执行」是另一件事（ADR-0119 D3）。
术语见 [`GLOSSARY.md`](GLOSSARY.md#文档体系adr--spec--门禁分层)：

- `AGENTS.md` — 唯一被 pi 自动加载的仓库文档；常驻预算 400 行（`node scripts/health.mjs` 可查余量）
- [`docs/adr/`](docs/adr) — 决策记录（`accepted` 后冻结）。[`INDEX.md`](docs/adr/INDEX.md) 由
  `npm run adr:index` **纯派生**（编号 / 标题 / 状态 / 日期），改 ADR 后必须重生成
- [`docs/specs/`](docs/specs) — 系统**现在必须为真**且可判 yes/no 的约束，用 `governed-by: ADR-XXXX D<n>`
  指回决策；模板见 [`docs/specs/TEMPLATE.md`](docs/specs/TEMPLATE.md)

### Pi Coding Agent Themes

主题文件在 [themes](themes) 目录中：

- [`nightowl.json`](themes/nightowl.json) - Night Owl-inspired theme.
- [`modern-dark.json`](themes/modern-dark.json) - Modern Dark theme.
