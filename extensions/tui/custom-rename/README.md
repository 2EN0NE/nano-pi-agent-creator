# custom-rename 用模型给会话自动起一个可读名字

**一句话**：用模型给会话自动起一个可读名字。
**解决什么**：会话列表里全是首条消息截断，几百个会话根本认不出来。
**别用它**：它不保证稳定：同一会话再跑一次可能得到不同名字；也不写回会话正文。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/custom-rename`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称           | 说明                                              |
| ---- | -------------- | ------------------------------------------------- |
| 命令 | `/auto-rename` | 自动重命名设置面板                                |
| 帮助 | `?`            | 面板内列出 `/auto-rename`；`Enter` 只回填，不执行 |

## 面板

顶框 `── auto-rename 设置 `，四行设置（开关 / 重命名模型 / 标题长度 / Thinking 级别），底框纯横线。
footer 只列**当前真能按的键**（紧贴底框上一行，`?` 帮助提示按该位置注入）：
列表态 `回车/空格 修改 · Esc 退出`；选模型 / 选 Thinking 子菜单态 `↑↓ 选择 · Enter 选中 · Esc 返回`
（此时 Esc 是返回，不是退出）；标题长度输入态 `Enter 确认 · Esc 取消`。重命名模型行会提示「已配置」；
显式模型不在可用列表时写 `模型不可用：<spec>`（未接入 `ui-decision` 能力位，不做彩色接管）。

## 配置

- 文件：`~/.pi/agent/extensions-data/custom-rename/config.json`（用户级）/ `<cwd>/.pi/extensions-data/custom-rename/config.json`（项目级）

| 键               | 类型                                  | 默认                       | 作用                              |
| ---------------- | ------------------------------------- | -------------------------- | --------------------------------- |
| `enabled`        | boolean                               | `false`                    | 是否自动重命名会话                |
| `model`          | `{ type: 'ref', ref: string }`        | `{ type: 'ref', ref: '' }` | 标题模型；空 `ref` = 跟随当前模型 |
| `maxTitleLength` | number                                | `50`                       | 标题最大长度（Unicode 码点数）    |
| `thinkingLevel`  | `off`/`minimal`/`low`/`medium`/`high` | `'off'`                    | 标题生成用的 thinking 级别        |

## 可观测性

| 想确认什么 | 看哪里                                    |
| ---------- | ----------------------------------------- |
| 关键动作   | `~/.pi/logs/custom-rename_<YYYYMMDD>.log` |

## 已知边界

- 需要可用模型；模型不可用时退化为不改名。
- 名字只是显示层，不参与检索。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
