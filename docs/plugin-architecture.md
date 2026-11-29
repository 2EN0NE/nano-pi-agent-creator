# 插件体系架构

> 这是 `AGENTS.md` 目录地图指向的架构正文。`AGENTS.md` 有常驻行数预算（ADR-0119 D1），
> 依赖结构这种「知道一次就够、但每次会话都会付费」的内容写在这里。
> 人类入口的图在 [`README.md`](../README.md)「插件体系架构」。

## 三条硬约定

### 1. 只向下依赖，永不横向 import

```text
功能插件（8 个分类）  →  共享库（extensions/meta/）  →  Pi 内核 API
```

- `extensions/meta/` **不得**反向依赖任何功能分类。
- 功能插件之间**不得**用相对路径互相 import。

可机检（无输出 = 合规；正则同时覆盖 `../` 与 `../../` 两种深度）：

```bash
grep -rnE "from '(\.\./){1,2}(tui|context|security|auto|accuracy|verification|observability)/" \
  extensions/ --include=*.ts
```

（该命令对整棵 `extensions/` 生效，因此同时覆盖「meta 反向依赖功能分类」与「功能分类之间横向依赖」两种违规。）

### 2. 跨插件交接走运行期桥，不走 import

弱依赖一律 `globalThis.__xxxApi`：对端在场就交接，不在场就**降级**（不能因为没装对端而让本插件报错）。

理由：扩展加载顺序由内核 `readdirSync` 决定、pi 不排序（项目 `.pi/extensions/` → 全局 → 显式路径，各自按字母序）。
import 会把它变成硬依赖 + 加载顺序耦合；而「先写好等对方来读」的写法在反序时**静默丢失**。
正确姿势是**拉取式交接**——载体方 `await api.getX(...)`，被拉取方在首次被拉取时就地算完（见 `AGENTS.md` 条目 18、
[ADR-0129](adr/0129-model-guidance-pack-declaration-and-carrier.md) D4）。

### 3. 两个 profile 互斥

| Profile        | 目标           | 放什么                               |
| -------------- | -------------- | ------------------------------------ |
| `user-install` | `~/.pi/agent/` | 高成熟度、所有项目共用的插件         |
| `project`      | `<repo>/.pi/`  | 项目特定 / 低成熟度 / 实验阶段的插件 |

同一个插件**只能出现在一侧**，否则 flag / tool 重复注册会让 pi 启动报错。
权威清单是 [`scripts/sync-profiles.yaml`](../scripts/sync-profiles.yaml)，不是某份文档。

## 分层

```
┌──────────────────────────────────────────────────────────────┐
│ Pi runtime（@earendil-works/pi-coding-agent）                 │
│   事件总线 · ExtensionAPI · 会话树 · 工具执行 · provider       │
└───────────────────────────▲──────────────────────────────────┘
                            │ 只用内核 API（不碰别的插件）
┌───────────────────────────┴──────────────────────────────────┐
│ 共享库层  extensions/meta/                                     │
│   pi-config(配置)  pi-logger(日志)  pi-journal(事实流水)       │
│   pi-selector(无人值守判定)  pi-state(状态)                    │
│   pi-session-tree(树原语)  pi-tui-helpers(TUI 基元)            │
│   pi-analytics-export(导出四件套)  pi-lab(实验)                │
└───────────────────────────▲──────────────────────────────────┘
                            │ import @zenone/*
┌───────────────────────────┴──────────────────────────────────┐
│ 功能插件层（按核心功能分类，一个插件只在一个分类）              │
│   tui/ 交互界面      context/ 上下文组装                       │
│   security/ 审计     auto/ 自动化                              │
│   accuracy/ 更精准的工具                                      │
│   verification/ 验证评估                                       │
│   observability/ 观察分析（必须导出四件套）                    │
└───────────┬───────────────────────────────┬──────────────────┘
            │ globalThis.__xxxApi（弱依赖）  │ 注册事件/命令/工具/TUI
            └──────────► 同类或跨类插件 ◄────┘
```

## `extensions/meta/` 的两种形态

判据是**是否有 `export default`**（pi 只把有 default export 的文件当扩展激活）：

| 形态             | 判据              | 含义                                                      | 现有模块                                                                                                                                  |
| ---------------- | ----------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **纯库**         | 无 default export | 只 export 函数/类型，不被激活，不会注册任何事件           | `pi-state`、`pi-tui-helpers`、`pi-analytics-export`                                                                                       |
| **基础服务扩展** | 有 default export | 既注册事件/命令/钩子，也可被其他插件 import 它的 `api.ts` | `pi-config`、`pi-logger`、`pi-journal`、`pi-lab`、`pi-session-tree`、`pi-shortcuts`、`selector`、`preset`、`worktree`、`_widget-wrangler` |

这条区分决定了一件事：**需要在请求期动手的模块必须是「扩展」而不是「纯库」**。例如
「隐形 marker 的中央过滤」必须挂在 `context` 钩子上，所以 `pi-journal` 不能退化成纯库。

## 运行期桥清单

| 桥                    | 提供方                     | 消费方（示例）                                                                    | 缺失时行为                      |
| --------------------- | -------------------------- | --------------------------------------------------------------------------------- | ------------------------------- |
| `__labApi`            | `meta/pi-lab`              | `accuracy/edit`、`context/custom-compaction`、`context/smart-context`             | 不注册实验，走默认策略          |
| `__shortcutsApi`      | `meta/pi-shortcuts`        | `auto/continue`、`context/resources-tree`、`meta/preset`、`meta/_widget-wrangler` | 各插件回退到 `registerShortcut` |
| `__skillsApi`         | `meta/preset`              | `context/project-subpath-context`、preset 子模块                                  | 技能不裁剪（不施加限制）        |
| `__toolsApi`          | `meta/preset`              | preset 子模块                                                                     | 工具集不裁剪                    |
| `__presetApi`         | `meta/preset`              | `meta/preset/prompt-editor`                                                       | 无预设策略                      |
| `__modelApi`          | `meta/preset`              | `meta/preset/model`                                                               | 无模型锁定                      |
| `__promptEditorApi`   | `meta/preset`              | `context/smart-context`                                                           | 不注入 guidance                 |
| `__confirmGateApi`    | `meta/selector/unattended` | 外部仓库（如 wechatbot）等弱桥接消费方                                            | 消费方按「有人在」处理          |
| `__permissionGateApi` | `security/permission-gate` | 程序化调用确认的外部消费方（`confirm-api.ts` 安装，`delete` 卸载）                | 无程序化确认入口，只能走 TUI    |

## 新代码放哪（速查）

1. 会注册事件 / 命令 / 工具 / TUI 组件 → 从 8 个功能分类里选一个（按**核心功能**，多维度时按主要目的）。
2. 只被其他插件 import、自己不注册任何东西 → 共享库；已是 `@zenone/*` 的按其包名引用，不要用相对路径。
3. 管理其他插件、或提供最基础的服务 → `extensions/meta/`（且 meta 不得依赖功能分类）。
4. 产出分析结果 → `extensions/observability/`，且必须能导出四件套（[ADR-0104](adr/0104-analytics-export-artifacts.md)）。

## 已知例外与债务

- **分类重叠**：`context/goal` 会在轮末自动延续（自动化行为），`auto/loop` 也是持续跟进循环。
  分类按「主要目的」判：goal 的目的是目标状态管理，所以留在 `context/`；这不表示两类边界清晰。
- **`meta/_widget-wrangler`** 放在 meta 是因为它服务所有 widget 的显示隐藏，但职责更接近 TUI 中间人。
- **`extensions/observability/AGENTS.md`** 是子目录 context file：在仓库根开会话不加载，在该子树下工作时全额计费
  （ADR-0119 D1「不得借子目录逃出预算」）。
- **`AGENTS.md` 当前 411 行，已超 ADR-0119 D1 的 400 行预算**——本文件正是为了让架构正文不挤进常驻预算而存在。
