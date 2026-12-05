# files 统一文件浏览器：git 状态、会话引用、reveal/open/edit/diff 一体

**一句话**：统一文件浏览器：git 状态、会话引用、reveal/open/edit/diff 一体。
**解决什么**：找文件要在 shell 里翻，找“本次改了哪些”又要另一套命令，候选集换一次就得换工具。
**别用它**：它不是文件管理器：不做批量重命名/删除；也不替代 `rg` 检索。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- 软桥接：`@zenone/pi-shortcuts`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/files`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型   | 名称                           | 说明                                                          |
| ------ | ------------------------------ | ------------------------------------------------------------- |
| 命令   | `/files`                       | 浏览文件（reveal/open/edit/diff/quicklook）                   |
| 命令   | `/diff`                        | 选 tracked 文件直接看 diff                                    |
| 命令   | `/changes`                     | 列出本会话记录的文件变更（`cls` 清空）                        |
| 帮助   | `F1` / `?`                     | 选择器里搜索常驻，用 `F1`；动作菜单用 `?`。只回填命令，不执行 |
| 快捷键 | leader `f` `o`、`ctrl+shift+o` | 打开文件浏览器（`pi-shortcuts` 缺失时回退 `ctrl+shift+o`）    |
| 快捷键 | leader `f` `r`、`ctrl+shift+f` | 在 Finder 中显示最近引用的文件（回退 `ctrl+shift+f`）         |
| 快捷键 | leader `f` `q`、`ctrl+shift+r` | 快速预览最近引用的文件（回退 `ctrl+shift+r`）                 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                    |
| ---------- | ----------------------------------------- |
| 关键动作   | `~/.pi/logs/files_actions_<YYYYMMDD>.log` |

## 已知边界

- 四种候选集（全量/目录/未提交变更/某次提交的文件）共用一台选择器，只有数据来源不同。
- “某次提交的文件”打开的是源文件，不合成差异快照。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
