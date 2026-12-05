# pi-rate-limiter

**一句话**：给模型调用加限流，避免瞬时打爆配额。
**解决什么**：并发跑几个 agent 时，容易一起撞上 provider 的频率限制。
**别用它**：它不排队重试：超限就是等/失败；也不能提升配额。

pi.dev 大模型调用频率限制器插件，解决本地大模型服务商输出流式结果时突然报错 **"432-输入Token数已达每分钟上限"** 导致工作中断的问题。

## 功能

- **主动限流**：在请求发送前检查当前分钟窗口的使用量（RPM / TPM），必要时自动延迟到下一分钟，避免触发服务商限流。
- **自适应限流算法**（可选）：四种模式选择，自动调整限流阈值，详见下方算法对比。
- **实时状态叠加**：在 pi 默认 footer 下方叠加显示当前分钟的请求数和 Token 使用率，颜色随使用率变化：
    - 🟢 **绿色** (< 60%)：正常
    - 🟡 **黄色** (60% - 80%)：接近阈值
    - 🔴 **红色** (≥ 80%)：高危，即将限流
- **432 自动继续**：检测到 432 限流错误时，自动等待窗口刷新后发送继续消息（可选，通过 `/rate-limit` 面板开启）。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/pi-rate-limiter`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称                | 说明                                                                    |
| ---- | ------------------- | ----------------------------------------------------------------------- |
| 命令 | `/rate-limit`       | 配置限流阈值与自适应模式                                                |
| 命令 | `/rate-limit-retry` | 连续 429 后建分支会话重试                                               |
| 帮助 | `?`                 | 面板内列出 `/rate-limit` 与 `/rate-limit-retry`；`Enter` 只回填，不执行 |

## 面板

顶框 `Rate Limiter`，行内数值有明确上下界（分母 1–64、阈值 1–100%），越界或非法值提示「未修改」；
其中估算分母接受小数（如 3.5），请求数 / Token 数 / 百分比要求整数。上界只约束**新输入**：
配置文件里已有的超限值（`loadConfig` 不钳制这些字段）仍可原样确认，否则用户会被卡在改不动的值上。
估算分母的 64 上限是安全阀——分母越大 token 估算越小，低估会放行超额请求。开关状态词统一为「已启用 / 已停用」，
自适应算法关闭态写「已停用」。footer 是 `Enter 编辑/切换 · ↑↓ 移动 · Esc 关闭`，`?` 打开帮助，底框纯横线。

## 配置

配置采用**两层覆盖**（`@zenone/pi-config` 标准路径，优先级从低到高）：

1. **代码硬编码默认值**（`utils.ts` 的 `DEFAULT_CONFIG`）
2. **用户级**：`~/.pi/agent/extensions-data/pi-rate-limiter/config.json`
3. **项目级**（最高优先级）：`<cwd>/.pi/extensions-data/pi-rate-limiter/config.json`

> 本目录下的 `pi-rate-limiter.yaml` 当前不参与读取（历史遗留文件），改它不会生效。

### 配置项

| 配置项                     | 类型    | 默认值  | 说明                                                                                                    |
| -------------------------- | ------- | ------- | ------------------------------------------------------------------------------------------------------- |
| `maxRequestsPerMinute`     | number  | 10      | 每分钟最大请求数（0 表示不限）                                                                          |
| `maxTokensPerMinute`       | number  | 8000    | 每分钟最大输入 Token 数（0 表示不限）                                                                   |
| `autoResumeOn432`          | boolean | false   | 遇到 432 是否自动继续                                                                                   |
| `tokenEstimateRatio`       | number  | 4       | Token 估算分母（字符数 ÷ 该值）                                                                         |
| `throttleThresholdPercent` | number  | 80      | 达到上限百分之多少时开始主动限流                                                                        |
| `globalRateLimit`          | boolean | true    | 是否跨进程共享用量（`~/.pi/agent/extensions-data/pi-rate-limiter/`）                                    |
| `heartbeatIntervalMs`      | number  | 500     | 全局用量文件的续约心跳间隔（跨进程共享时用）                                                            |
| `lockTimeoutMs`            | number  | 5000    | 争抢全局状态锁的超时                                                                                    |
| `staleProcessTimeoutMs`    | number  | 30000   | 判定其它进程心跳过期的阈值                                                                              |
| `modelProfiles`            | array   | `[]`    | 按模型覆盖阈值：`{ modelPattern, maxRequestsPerMinute, maxTokensPerMinute, throttleThresholdPercent? }` |
| `adaptiveRateLimit`        | string  | `'off'` | 自适应限流算法：`off` / `bayesian` / `ucb` / `both`                                                     |

### 自适应限流算法对比

`adaptiveRateLimit` 支持四种模式：

| 模式       | 说明                       | 方向                       | 上限                           | 成本                   |
| ---------- | -------------------------- | -------------------------- | ------------------------------ | ---------------------- |
| `off`      | 关闭自适应，仅使用固定阈值 | —                          | 用户配置值                     | 无                     |
| `bayesian` | Gamma-Poisson 贝叶斯模型   | **向下调整**——找到安全下限 | 硬封顶 2× 配置值               | 无额外成本（被动观察） |
| `ucb`      | UCB + AIMD 上限探索        | **向上探索**——发现真实上限 | **无封顶**，API 说多少就是多少 | 偶发 432（探索的代价） |
| `both`     | 两者同时启用（**推荐**）   | 贝叶斯保下限 + UCB 探上限  | 协同工作                       | 综合                   |

**贝叶斯（防御型）：** 当出现 432 时自动降低有效限流值，避免频繁踩线。适合配置值偏高、需要保守控制的场景。

**UCB（进取型）：** 系统性地向上试探 API 真实容量，成功则加速上升，失败则退后减速。适合希望充分利用 API 容量的场景。

**两者同时启用：** 贝叶斯保证安全下限不踩线，UCB 负责向上探索。当 UCB 探索到新高度后，贝叶斯也因更多成功样本而变得更自信——两者协同工作。

### 示例配置

在项目根目录创建 `.pi/extensions-data/pi-rate-limiter/config.json`：

```json
{
	"maxRequestsPerMinute": 10,
	"maxTokensPerMinute": 8000,
	"autoResumeOn432": false,
	"tokenEstimateRatio": 4,
	"throttleThresholdPercent": 80,
	"adaptiveRateLimit": "both"
}
```

## 使用

启动 pi 后，footer 最下方会自动显示限流状态：

```
Rate: 3/10 req/min · 1.2k/256k tok/min
```

### 设置面板

在 pi 交互模式中输入：

```
/rate-limit
```

打开可视化设置面板，支持实时修改：

- 每分钟最大请求数
- 每分钟最大输入 Token
- Token 估算分母
- 限流触发阈值
- 432 自动继续开关
- **自适应限流算法**：关闭 / 贝叶斯 / UCB / 两者（推荐）

修改后的数值会随 Session 自动持久化（支持 fork / tree 恢复）。

## 技术细节

- **纯扩展实现**：零修改 pi.dev 核心代码。
- **Session 级状态**：运行时配置通过 `pi.appendEntry()` 持久化，分支导航后状态正确恢复。
- **通用 Token 估算**：遍历 provider payload 中所有 `messages` 的文本内容，按 `字符数 / tokenEstimateRatio` 估算，支持 Anthropic / OpenAI 等主流格式。可选 `js-tiktoken` 提供模型感知的精确计数。
- **全局共享状态**：通过 JSON 状态文件 + 原子目录锁协调多进程限流计数。
- **CAS 乐观锁**：状态文件读写使用 Compare-And-Swap 机制协调多进程并发写入。

## License

MIT

## 可观测性

| 想确认什么 | 看哪里                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------- |
| 关键动作   | `~/.pi/agent/extensions-data/pi-rate-limiter/extension.log`（自带 logger，非 pi-logger 分域文件） |

## 已知边界

- 同机多进程默认共享同一份用量（`globalRateLimit: true`，JSON 状态文件 + 目录锁）；关掉它才各算各的。
- 只拦模型调用，不拦工具执行。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
