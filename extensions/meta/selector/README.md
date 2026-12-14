# pi-selector 共享选择器

**一句话**：共享选择 / 确认对话框：统一交互、Tab 补全、免确认降级。
**解决什么**：每个插件自己写一遍选择器，键位、宽度、Esc 行为各不相同。
**别用它**：不是表单框架（多字段录入请用各插件自己的面板）；也不做业务校验。

为 pi 扩展提供统一的选择 / 确认对话框（`showSelect` / `showConfirm` / `showConfirmDestructive`），
支持键盘导航、`Tab` 补充信息、外部取消信号，并向 `pi-tmux-status` 通告对话框开关状态。

本包同时是 **Agent 免确认模式**（ADR-0161）的承载方：`--no-agent-confirm` flag、三态状态机、
**UI 收口**（就地改写共享 `ctx.ui`）、`globalThis.__noAgentConfirmApi`、状态栏徽标与跳过计数都落在这里。

## 基本用法

```typescript
import { showSelect, showConfirm } from '@zenone/pi-selector';

const r = await showSelect(ctx, '选择颜色', [
	{ value: 'r', label: '红色' },
	{ value: 'g', label: '绿色' },
]);
// r = { value:'r', label:'红色' } 或 null（Esc / 取消）

const ok = await showConfirm(ctx, '确认删除?', '此操作不可撤销');
```

`showSelect` 返回 `null` 表示**取消**（用户按 Esc、外部 `signal` abort、或无 UI）。

## 免确认模式下的行为

模式生效时**任何扩展的询问类对话框都不弹**——不只是本库的两个函数，`ctx.ui.select` / `confirm` /
`input` / `editor` / `custom` 也一起被收口（ADR-0161 D3）。返回值由两层决定：

| 层                     | 行为                                                                                  | 日志                                                            |
| ---------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 调用方声明了默认值     | 立即返回由该值组装的结果（等同用户选它）                                              | `skip-with-default kind=<类型> title=<标题> default=<值>`       |
| 未声明（含直调五方法） | 等同**取消**（`showSelect` → `null`，`showConfirm`/`confirm` → `false`）。fail-closed | `skip-no-default kind=<类型> title=<标题>`（treated as cancel） |

一次跳过**只留一条**日志：收口拦下的走 `skip kind=…`（无默认值语义），走闸门的走上面两条之一。

```typescript
// 示例：无人应答时视为「继续」
await showSelect(ctx, '仓库有未提交文件，仍要继续吗？', options, {
	noAgentDefault: 'proceed',
});

// 示例：无人应答时视为「确认」
await showConfirm(ctx, 'Clear session?', message, 'danger', {
	noAgentDefault: true,
});
```

### 调用方检查清单

1. 这个确认**允不允许**在无人应答时自动放行？允许 → 声明 `noAgentDefault`；不允许 → 不要声明。
2. 默认值必须是**该对话框里真实存在的选项值**（`showSelect`）或布尔（`showConfirm`）。
3. `allowOther` 的补充输入在生效期不会被触发（没有弹框就没有补充文本）。
4. **新增一处声明等于扩大免确认范围**：必须同时写理由注释并过 `lint:dialog`。

## 模式的三态与接口

| 状态        | 含义                                                                  |
| ----------- | --------------------------------------------------------------------- |
| `off`       | 启动未带 `--no-agent-confirm`，与普通 pi 完全一致                     |
| `on`        | 带 flag 且未 suspended → 收口与跳过规则生效；状态栏 `\| no-agent`     |
| `suspended` | `/no-agent off` 人工临时关闭 → 恢复人工确认；状态栏 `\| no-agent:off` |

**单段生效**：没有任何插件能开启或关闭它（`arm()` 与占用计数已退役，ADR-0161 D2）。人工介入只有
`/no-agent off|on`，且 `suspended` 跨 `/reload`、`/new`、分支恢复都不会自行复活。

`globalThis.__noAgentConfirmApi`（弱桥接，**只读**，供其它仓库的通道插件调用）：

```typescript
interface NoAgentConfirmApi {
	/** 本机是否处于免确认生效期（通道据此给出「会被挂住」的正确回执） */
	isEnabled(): boolean;
}
```

通道侧用法（如微信桥）：**执行 `/new` 这类动作前先查 `isEnabled()`**，未生效就回执说明，
不要让用户等挂起。通道不再 `arm()`——它开不了也关不掉这个模式。

> 桥接在**扩展工厂期**就安装（不依赖 `session_start` 的 handler 顺序）：通道插件的 `session_start` 可能
> 早于 selector 的（handler 按加载顺序执行、pi 不排序），若等 `session_start` 才装，通道会读到 `undefined`。

## UI 收口与救援入口（`/no-agent`）

`/no-agent` 无参 → 上述文本状态 **+ 一行子命令提示**；`/no-agent status` → 只有状态文本
（脚本取用时用这个，无参是给人看的）。两者同形于 TUI 与非 TUI，没有专用面板：

```text
Agent 免确认模式：on（flag=true，suspended=false）
本会话已跳过 3 次 / 收口失效 0 次
生效期任何扩展的询问类对话框都不弹：按声明默认值处置，未声明的按取消。
硬拦截（protected-paths / secret-firewall / sandbox）不受影响，直接拒绝。
日志见 .pi/logs/no-agent_*.log
```

- `/no-agent off` → 立即恢复人工确认（跨会话不自行恢复）；`/no-agent on` → 重新生效。
- 旧命令 `/unattended` 与 `arm()` 已移除（ADR-0161 D2/D7）：前者语义只剩「关闭」，直接用 `/no-agent off`。
- **收口是就地改写共享 `ctx.ui`**（所有扩展拿到同一对象）：因此它只能「取消」，不能「放行」——
  放行只由调用点声明的 `noAgentDefault` 表达。
- 生效期 `ctx.hasUI` 仍为 `true`，只是方法返回 `undefined` / `false`：**拿返回值必须判空**。

### 观测「收口有没有漏」

| 信号                  | 含义                                               |
| --------------------- | -------------------------------------------------- |
| 状态栏 `\| no-agent`  | 生效中                                             |
| 状态栏 `\| no-agent!` | **生效期仍有对话框真的弹出**（收口失效或漏挂）     |
| `本会话已跳过 N 次`   | 收口实际挡下的对话框数                             |
| `本会话收口失效 M 次` | `ui_prompt_start` 在生效期触发次数（M > 0 要排查） |

计数按会话口径：`/new`、`/reload` 都从零起。

## 编写期门禁 `npm run lint:dialog`（ADR-0161 D5）

阻塞门禁，扫 `extensions/**` 的询问 UI 调用点（`ctx.ui.*` 五方法 + `showSelect` / `showConfirm` /
`showConfirmDestructive`）。每条命中必须在**所在函数体**（含向外 3 层花括号）里出现
`isAttended(` / `isEnabled(` / `noAgentDefault`，或带理由注解 `// dialog-source: human|agent <理由>`
（裸标记不算声明）。实现见 `scripts/check-dialog-coverage.ts`，行为契约见
`test/vitest/scripts/dialog-coverage.test.ts`。

**已知边界（不得当成完备保证）**：

- 只判「有没有声明」，不判「声明写得对不对」：把 `isAttended` 写在无关分支里也能通过。
- 看不到跨文件的间接调用：helper 只在其**定义处**被检查。但「定义处有闸门」才等价安全；
  **定义处写的是 `dialog-source: human` 注解时不传播安全性**——注解只是对「当前全部调用方都是
  人类入口」的声明，门禁无法校验它。因此给共享 helper（如 `pi-tui-helpers/select-panel.ts`、
  `path-input.ts`）新增调用方时**必须自己确认它是人类入口**；若纳入 agent 可达链路，就要在 helper
  里换成真闸门（`isAttended(`），否则门禁不会报、而生效期会挂住。
- 覆盖不到本仓库之外的扩展（npm 安装的第三方）。
- 词法器是启发式的：注释、字符串、模板串与正则字面量都按「跳过」处理，但正则起始判定依赖
  「前一个非空白字符/关键字」；极端写法（如 JSX、装饰器语法）仍可能让某个调用点落在扫描盲区。
  门禁漏判时**不会**报错——只会在下一次会话里以 `本会话收口失效 M 次` 或 `| no-agent!` 的形式出现。

## 对话框状态通告（既有接口）

- `globalThis.__piOnDialogChange(isOpen: boolean)`——对话框开 / 关时回调，供 `pi-tmux-status` 变红。
  注意：收口跳过时**不会**触发（没有对话框）。
- `isSelecting()`——当前是否有选择框在显示（只读）。
- `globalThis.__piTmuxDialogState`——与上者同步的状态对象。

## 相关文档

- [ADR-0161 Agent 免确认模式](../../../docs/adr/0161-no-agent-confirm-single-stage.md)
- [ADR-0068 远端模式的确认豁免（历史：双段模型）](../../../docs/adr/0068-remote-mode-confirm-exemption-cwd-scoped.md)
- [`permission-gate/README.md`](../../security/permission-gate/README.md)「免确认模式」节

## 命令与面板类入口（B 类）

收口覆盖的是 `ctx.ui` 五方法，所以命令 / 面板里的对话框在生效期会被**取消**（不是挂起）：

- 没有声明默认值的命令流程 → 表现为「命令执行到一半停下」，日志有 `skip-no-default`。
- 不要在远端白名单里放交互型命令：它不会挂住进程，但也不会完成你想要的动作。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`

## 接口

| 类型 | 名称                             | 说明                               |
| ---- | -------------------------------- | ---------------------------------- |
| 命令 | `/no-agent`                      | 状态 / `off`（临时恢复确认）/ `on` |
| flag | `--no-agent-confirm`             | 启动即生效；不注册别名             |
| 全局 | `globalThis.__noAgentConfirmApi` | 只读 `isEnabled()`                 |

## 配置

不读 `extensions-data` 配置；放行默认值由调用方传入。

## 可观测性

| 想确认什么   | 看哪里                                                          |
| ------------ | --------------------------------------------------------------- |
| 降级是否发生 | `~/.pi/logs/selector_<YYYYMMDD>.log`、`no-agent_<YYYYMMDD>.log` |
| 收口是否漏   | 状态栏 `\| no-agent!`、`/no-agent status` 的「收口失效」计数    |

## 已知边界

- 收口只取消不放行；未被声明默认值的流程会表现为「跳过了但什么也没做」。
- 收口是隐式的：读某个插件源码看不出它的对话框在生效期被跳过——靠 `lint:dialog` 与状态栏对价。
- 生效期 `ctx.hasUI` 仍为真，插件若解引用返回值得自行负责。
- 渲染依赖 `@zenone/pi-tui-helpers` 的纯横线范式。

## 依赖与版本

- 运行时依赖：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0161 Agent 免确认模式：单段生效 + 询问收口](../../../docs/adr/0161-no-agent-confirm-single-stage.md)
- [ADR-0068 弹框分类与远端豁免（被 ADR-0161 部分修订）](../../../docs/adr/0068-remote-mode-confirm-exemption-cwd-scoped.md)
