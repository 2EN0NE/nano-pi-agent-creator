# plannotator-tui 在 TUI 里打开 plannotator 评审面板

**一句话**：在 TUI 里打开 plannotator 评审面板。
**解决什么**：想把计划/文档交给人在浏览器里批注，又不想离开终端手敲命令。
**别用它**：它不是编辑器：批注结果要人主动提交才会回到会话；也不替代 `/review`（后者把变更交给模型）。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/plannotator-tui`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称               | 说明                                                            |
| ---- | ------------------ | --------------------------------------------------------------- |
| 命令 | `/plannotator-tui` | 在 Herdr 面板里评审文档/变更/回复                               |
| 帮助 | `F1`               | 选择器里搜索常驻，用 `F1`（`?` 是过滤文字）；`Enter` 只回填命令 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                      |
| ---------- | ------------------------------------------- |
| 关键动作   | `~/.pi/logs/plannotator-tui_<YYYYMMDD>.log` |

## 已知边界

- 需要本机有 plannotator 可用；没有时降级为打印路径。
- 评审开着时不要并发改同一份文件，否则批注锚点会漂。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
