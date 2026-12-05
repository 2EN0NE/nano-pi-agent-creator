# pi-rewind

**一句话**：给会话内文件改动打 checkpoint，可回滚到之前的状态。
**解决什么**：改坏了一片文件之后，想退回“刚才还好”的那一刻。
**别用它**：它只记录**会话 cwd 内、未被排除**的文件：cwd 外（`/tmp`、`~`、别的 worktree）既不入账也无法回滚。

自动 checkpoint + 自主回滚扩展（`/rewind` `/checkpoint`），取代已删除的 `git-checkpoint`。

> 移植自 oh-my-pi 的 `@ayulab/pi-rewind` + `@ayulab/pi-checkpoint`（GPL-3.0）；引擎内联本包 `engine/`。设计见 `docs/adr/0038`（存储与回滚模型）、`docs/adr/0039`（架构分层与跨插件边界）。

## 能力

| 能力            | 说明                                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 自动 checkpoint | `checkpointTrigger` 三态：`message`（每条用户消息）、`event`（仅 fork/clone/tree 导航前打快照）、`off`                                                       |
| `/rewind`       | 列出历史 checkpoint，选目标后按恢复模式回滚（对话 + 代码）                                                                                                   |
| `/checkpoint`   | 存储管理 UI：查看各会话 checkpoint 存储、手动删除（当前会话受 active 保护）                                                                                  |
| 安全回滚        | `safeCheckout`：dirty guard + safety commit + 失败自动 rollback；**不写用户真实 git refs**                                                                   |
| 存储            | 每会话一个独立 bare repo（`~/.pi/agent/rewind/checkpoints/<sid>/`），元数据以 `pi-checkpoint` custom entry 写入会话树                                        |
| retention GC    | `retentionDays` 按 storage manifest `updatedAt` 清理过期存储（0 = 永不清理）                                                                                 |
| 体积保护        | `maxFileMB` / `skipBinary` / `includeUntracked` 三 knob，stage 时跳过超大/二进制/untracked 文件                                                              |
| 跨插件抑制      | `globalThis.__piRewind.suppressTreeRestore(sessionId)` / `clearSuppressTreeRestore(sessionId)`，供其它插件（如 review 开审查分支）跳过下一次树导航的文件回滚 |

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-selector`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/pi-rewind`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称          | 说明                                                          |
| ---- | ------------- | ------------------------------------------------------------- |
| 命令 | `/checkpoint` | 管理当前目录的检查点存储                                      |
| 命令 | `/rewind`     | 回退到之前的检查点                                            |
| 帮助 | `?`           | 选择器内列出 `/rewind`、`/checkpoint`；`Enter` 只回填，不执行 |

## 配置

双层路径（项目级覆盖用户级），由 `@zenone/pi-config` 读写：

- 用户级：`~/.pi/agent/extensions-data/pi-rewind/config.json`
- 项目级：`<cwd>/.pi/extensions-data/pi-rewind/config.json`

```jsonc
{
	"enabled": true,
	"checkpointTrigger": "message", // message | event | off
	"restoreOnTree": "ask", // /tree 导航恢复策略：never | ask | always
	"restoreOnFork": "ask", // /fork 恢复策略
	"restoreOnClone": "never", // fork 的 "at" 位（clone）恢复策略
	"restoreOnResume": false, // resume/启动选中旧会话时是否回滚文件
	"retentionDays": 30, // 0 = 永不清理
	"maxFileMB": 25, // 0 = 不设限
	"skipBinary": true,
	"includeUntracked": true,
	"exclude": [], // 追加排除路径
	"include": [], // 以 ! 重新包含
}
```

## 范围边界（重要）

快照与回滚**只覆盖会话 cwd（pi 启动/会话工作目录）内、且未被排除的普通文件**：

- **cwd 之外不可记录、不可回滚**：`/tmp`、`~` 其它项目、`../`、绝对路径写入的文件不产生 checkpoint，`/rewind` 也不触碰它们。
- cwd 内嵌套 git 子仓库自动排除；符号链接只存链接本身，不跟踪 cwd 外目标内容。
- exclude / 体积保护跳过项回滚时不恢复、不清理。

**使用约定**：希望有记录 / 可回滚的产物一律放在会话 cwd 内；确需项目内临时目录（如 `tmp/`、`/tmp`、`/temp`）请加入 `.gitignore`，pi-rewind 在真实 git 仓库内尊重 `.gitignore`，忽略项不进 untracked 快照。

## 开发

- 分层：`engine/`（纯 git 库，零 Pi 依赖，可单测）→ `commands/` + `auto-checkpoint.ts` + `index-helpers.ts`（编排与决策纯函数）→ `index.ts`（Pi 生命周期接线）。
- 测试：`test/vitest/extensions/pi-rewind*.test.ts`（纯函数 + 真实 git 集成 + TUI headless）；e2e 见 `test/e2e/extensions/pi-rewind/smoke.test.sh`。

## 可观测性

| 想确认什么 | 看哪里                                |
| ---------- | ------------------------------------- |
| 关键动作   | `~/.pi/logs/pi-rewind_<YYYYMMDD>.log` |

## 已知边界

- 回滚基于 checkpoint 快照，冲突时以快照为准（会覆盖当前改动）。
- 排除规则由 `.gitignore` 与配置共同决定。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
