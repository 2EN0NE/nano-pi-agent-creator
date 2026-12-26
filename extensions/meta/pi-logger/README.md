# pi-logger: Unified Logging System for pi Extensions

**一句话**：扩展的统一日志：按插件分文件、按配置控级别、自动捕获第三方扩展生命周期。
**解决什么**：每个插件 `console.log` 到 stdout，既污染 TUI，又没法事后查。
**别用它**：不是审计：要审计危险操作/事实流水用 `permission-gate`、`pi-journal`；也不负责脱敏（那是 `secret-firewall`）。

A centralized logging system for pi extensions, inspired by Java's SLF4J/Logback architecture.

## Architecture Overview

```
pi-logger/
├── package.json                 # npm metadata
├── index.ts                     # Extension factory (init + EventBus listener)
├── api.ts                       # Logger API: createLogger() for extensions
├── config.ts                    # Config loader + hierarchical level resolution
├── types.ts                     # Public types (LogLevel, LogEvent, Logger, etc.)
├── appenders/
│   ├── file-appender.ts         # Daily-rotated file output
│   └── console-appender.ts      # Colored console output (stderr)
└── lifecycle-capture.ts         # Auto-capture 15+ lifecycle events
```

Three subsystems work together:

| Subsystem             | File                   | Purpose                                                                    |
| --------------------- | ---------------------- | -------------------------------------------------------------------------- |
| **Logger API**        | `api.ts`               | Extensions import `createLogger()` and call `.info()`, `.debug()`, etc.    |
| **Config Engine**     | `config.ts`            | Hierarchical per-logger level control via JSON config file                 |
| **Lifecycle Capture** | `lifecycle-capture.ts` | Auto-log tool/turn/message/agent events for ALL extensions (even npm ones) |

---

## For Extension Developers: Using the Logger API

### 1. Import and create a logger

```typescript
import { createLogger } from '../pi-logger/api.js';

const log = createLogger('my-extension');
```

### 2. Log at your level

```typescript
log.trace('Entering function with args: %s', args); // verbose debug
log.debug('Processing item #%d', item.id); // debug info
log.info('Review complete for %s', filePath); // normal info
log.warn('File %s has %d issues', path, count); // warnings
log.error('Failed to process: %s', err.message, { err }); // errors
```

### 3. Structured data support

Pass an object as the last argument — it becomes the `details` field:

```typescript
log.info('Processing complete', {
	filePath: 'src/main.ts',
	issues: 3,
	duration: 1500,
});
```

### 4. printf-style formatting

| Specifier   | Description         |
| ----------- | ------------------- |
| `%s`        | String              |
| `%d`        | Number              |
| `%j` / `%o` | JSON pretty-printed |
| `%%`        | Literal `%`         |

### 5. Child loggers (hierarchical naming)

```typescript
const log = createLogger('review');
const scannerLog = childLogger(log, 'file-scanner');
scannerLog.info('Scanning...'); // source = "review.file-scanner"
```

---

## For Extension Developers: Configuring Log Levels

### Config file locations (merged, later takes precedence)

| Priority    | Location                   | Description             |
| ----------- | -------------------------- | ----------------------- |
| 1 (lowest)  | `~/.pi/logger.json`        | Global user defaults    |
| 2           | `<cwd>/.pi/logger.json`    | Project-level overrides |
| 3 (highest) | CLI flag + `/log` commands | Runtime overrides       |

### Config file example

```jsonc
{
	"defaultLevel": "info",
	"loggers": {
		"review": "debug",
		"review.file-scanner": "error",
		"sandbox": "warn",
		"__lifecycle__": "info",
	},
	"lifecycle": {
		// 工具端到端 wall − 纯执行 durationMs 超过该值时打 warn（默认 300；0 = 关闭）
		"hookOverheadWarnMs": 300,
	},
	"appenders": {
		"file": {
			"enabled": true,
			"path": "~/.pi/logs",
			"level": "trace",
		},
		"console": {
			"enabled": false,
			"level": "info",
			"color": true,
		},
	},
}
```

### Level hierarchy rules

```
Given logger "review.file-scanner":
  1. Exact match "review.file-scanner" → error
  2. No match → walk up to "review" → debug
  3. No match → use "defaultLevel" → info
  4. No default → built-in default "info"
```

---

## Using the `/log` Command

```
/log level                      交互式改级别（可保存到项目/全局/仅本次）
/log config                     查看当前配置
/log config reload              重新加载配置
/log config level pi-logger     查看某日志器级别
/log config level pi-logger <lvl>  设置某日志器级别
/log tail [n]                   最近 n 条日志（默认 20）
/log path                       当前日志文件路径
/log set-output file|console|both  切换输出目标
```

三个向导步骤（选日志器 / 选级别 / 选保存位置）共用同一外壳：纯横线顶框 `── pi-logger `，
`↑↓` 选择、`Enter` 选定、`Esc` 取消（选保存位置时 `Esc` 等同「仅本次会话」）。
面板内 `?` 打开帮助（与 `/log help` 文本同源）：`Enter` 只把命令回填到主输入，不执行。

### CLI flags

| Flag                  | Description                           |
| --------------------- | ------------------------------------- |
| `--log-level <level>` | Override default log level at startup |

---

## For Users: What You Get for Free (npm extensions included)

Even without modifying existing extensions, pi-logger automatically captures:

| Event                | Log Level      | Example Output                               |
| -------------------- | -------------- | -------------------------------------------- |
| Tool execution start | `trace`        | `[tool] → bash  args={"command":"npm test"}` |
| Tool execution end   | `info`/`warn`  | `[tool] ← bash  3450ms  ✓`                   |
| Turn start/end       | `trace`/`info` | `[turn] ← #3  4789ms`                        |
| Messages             | `trace`/`info` | `[msg] ← assistant`                          |
| Agent start/end      | `info`         | `[agent] →`                                  |
| Model select         | `info`         | `[model] anthropic/claude-sonnet-4`          |
| Bash commands        | `info`         | `[bash] ! npm test`                          |
| Session events       | `info`         | `[session] → a1b2c3  reason=startup`         |

All lifecycle logs use source `__lifecycle__`, configurable independently:

```json
{ "loggers": { "__lifecycle__": "trace" } }
```

---

## Quick Start

### Load the extension

```bash
pi -e ./pi-logger --log-level debug
```

Or add to `package.json` for zero-config loading:

```json
{
	"pi": {
		"extensions": ["./pi-logger"]
	}
}
```

### Install globally (for use across projects)

```bash
cp -r pi-logger ~/.pi/agent/extensions/pi-logger
```

Then load with:

```bash
pi -e pi-logger
```

### Log file output

Default location: `~/.pi/logs/<source>_<YYYYMMDD>.log`（每个 logger 一个文件，冒号转下划线，如 `permission-gate_model_20260115.log`）

```
[2026-01-15T10:30:00.123] [INFO ] [__lifecycle__] [session] → a1b2c3  reason=startup
[2026-01-15T10:30:01.456] [DEBUG] [review] Starting review for src/main.ts
[2026-01-15T10:30:01.789] [TRACE] [__lifecycle__] [tool] → bash  args={"command":"npm test"}
[2026-01-15T10:30:05.234] [TRACE] [__lifecycle__] [tool] ← bash  3450ms  ✓  result=All tests passed
[2026-01-15T10:30:05.567] [INFO ] [__lifecycle__] [turn] ← #3  calls=2  4789ms
```

### 写入可靠性（不丢日志的三条路径）

`log.*()` 到磁盘的路径上有三个曾会**静默丢日志**的点，现已修复并有回归测试
（`test/vitest/extensions/pi-logger-logging-durability.test.ts`）：

| 场景                                                         | 曾丢失原因                                                                  | 现行为                                                                                                                                   |
| ------------------------------------------------------------ | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **没有 EventBus**（vitest 单测、pi-logger 未加载、启动早期） | 事件只进内存缓冲，等一个可能永不到来的总线                                  | 直接按配置写文件 appender（兜底 sink）。**在项目根跑 vitest 时日志落在 `<cwd>/.pi/logs/`**，与真实会话日志同目录（`.pi` 已被 gitignore） |
| 总线就绪时的**启动期缓冲**                                   | `initEventBus()` 同步 flush，早于调用方的 `.on()` 订阅 → 投进无人监听的总线 | flush 延后一个微任务，订阅先就位                                                                                                         |
| **进程退出**（print 模式收尾 / 被清理 / 异常退出）           | handler 是火忘式异步写，`process.exit()` 丢掉在途 `appendFile`              | `writeFileLog` **同步落盘**（`appendFileSync`）：调用返回时该行已在盘上                                                                  |

已知边界：

- **无 bus + 首条日志后同一 tick 退出**：兜底 sink 需要读配置，极端情况下那一行可能丢
  （要求「pi-logger 未加载」且「进程在同一 tick 退出」）。正常 pi 会话有总线，不受影响。
- **SIGKILL** 无法拦截；同步写已保证此前调用过的日志都在盘上。
- 走总线路径仍是异步投递（index.ts → appender），但 appender 内部同步写，
  所以「日志调用返回」即已持久化。
- 文件 appender 的行格式由 `pattern` 决定，**不包含 `details`（结构化对象）**；
  结构化数据目前只进 tail 缓冲与 console appender。

## 日志接入要求（禁止裸 console）

所有新建或修改的扩展**必须接入 pi-logger 统一日志体系**，禁止使用裸 `console.log/error`。

接入方式：

```typescript
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('your-extension-name');

// 使用：
log.info('信息');
log.debug('详情');
log.warn('警告');
log.error('错误');
```

> ⚠️ **本地依赖说明**：`@zenone/pi-logger` 是一个本地 npm 包，不会发布到 npm registry。
> 在新电脑上 clone 本工程后，需要先执行以下命令使其可用：
>
> ```bash
> # 在工程根目录执行（已在 package.json 中声明为 devDependency）
> npm install
> ```
>
> 这会从 `extensions/pi-logger/` 通过 `file:` 协议安装到 `node_modules/` 下，
> 使得 jiti（pi 的扩展加载器）可以解析 `import { createLogger } from "@zenone/pi-logger"`。

日志输出由 pi-logger 的配置文件统一管控（`pi-logger.json`），扩展本身无需关心输出目的地和级别过滤。详细说明见 [pi-logger 内嵌技能](skills/pi-logger/SKILL.md)

### 附加等待扣除（hook overhead）

`lifecycle-capture` 会在超阈值时打一条 `__lifecycle__` warn（`hookOverheadMs = wall - durationMs - attendedMs`）。
若扩展在 `tool_call` 钩子里等待外部（人工确认框、模型背书 LLM 等），可用下列 API 把这段等待从钩子开销里扣除，单列为 `attendedMs`：

```typescript
import { noteAttendedWait } from '@zenone/pi-logger';

// 在 tool_call 钩子内：入参为当前事件的 toolCallId 与等待毫秒数
noteAttendedWait(event.toolCallId, Date.now() - startedAt);
```

- `noteAttendedWait(toolCallId, ms)`：累加一次「非钩子自身开销」的等待（`ms <= 0` 或空 id 忽略），按 `toolCallId` 隔离。
- `takeAttendedWait(toolCallId)`：取走并清空该 `toolCallId` 的累计值（由 `lifecycle-capture` 在 `tool_execution_end` 消费，业务扩展一般不需要直接调用）。
- `clearAttendedWaits()`：清空全部累计（`session_shutdown` 时由 `lifecycle-capture` 自动调用）。
- 生命周期约束：等待应在 `tool_call` 阶段用同一次调用的 `toolCallId` 上报；未等到 `tool_execution_end` 的残留会随 `session_shutdown` 丢弃。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-tui-helpers`

## 接口

| 类型 | 名称          | 说明                                         |
| ---- | ------------- | -------------------------------------------- |
| 命令 | `/log`        | 查看/切换日志级别                            |
| 帮助 | `?`           | 向导面板内列出 `/log` 子命令；`Enter` 只回填 |
| flag | `--log-level` | 启动时指定级别                               |

## 配置

- 文件：`~/.pi/agent/extensions-data/pi-logger/config.json`
- 键：按 logger 名分别设定级别（内置默认见 `pi-logger.json`）；`lifecycle.hookOverheadWarnMs` 控制工具钩子链开销告警阈值（默认 300ms，`0` 关闭）

## 可观测性

| 想确认什么   | 看哪里                               |
| ------------ | ------------------------------------ |
| 任意插件日志 | `~/.pi/logs/<logger>_<YYYYMMDD>.log` |

## 已知边界

- 多副本（每插件自带一份）时事件总线靠 `globalThis` 共享，但各副本的文件句柄独立。
- 级别按 logger 名生效，不按进程。

## 依赖与版本

- 运行时依赖：`@zenone/pi-config`、`@zenone/pi-tui-helpers`
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
