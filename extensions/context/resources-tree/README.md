# resources-tree 资源树面板：把技能、工具、命令、插件等上下文资源按树状展开查看

**一句话**：资源树面板：把技能、工具、命令、插件等上下文资源按树状展开查看。
**解决什么**：想知道“这个会话到底能看见哪些技能/工具”时，只能翻系统提示或挨个 grep。
**别用它**：它不是配置面板（改配置用 `/config` 或 `/preset`）；只读不写。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- 软桥接：`@zenone/pi-shortcuts`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/resources-tree`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 接口表由源码扫描得出（`registerTool` / `registerCommand` / `registerShortcut` / `registerFlag`），勿手写。

| 类型   | 名称             | 说明                                     |
| ------ | ---------------- | ---------------------------------------- |
| 命令   | `/resource-tree` | 打开资源树设置面板                       |
| 快捷键 | leader `r`       | leader 下展开/收起资源树（回退见下一行） |
| 快捷键 | `ctrl+shift+z`   | 无 `pi-shortcuts` 时的资源树回退键       |

面板内的 `?` 打开插件帮助（列出 `/resource-tree`，`Enter` 只把命令回填到主输入、不执行）；
面板键位（`↑↓` 选择 / `Space` 切换 / `Esc` 关闭）列在帮助的键位行里，不伪装成命令。

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                     |
| ---------- | ------------------------------------------ |
| 关键动作   | `~/.pi/logs/resources-tree_<YYYYMMDD>.log` |

## 已知边界

- 展示的是**可见集**：被 preset 裁剪掉的资源不会出现在树里，因此不能拿它当“全量清单”。
- 需要 `@zenone/pi-shortcuts` 才有 leader-key 入口（软依赖）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
