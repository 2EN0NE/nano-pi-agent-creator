# doc-review 文档评审：按 profile 检查文档的一致性、链接与结构

**一句话**：文档评审：按 profile 检查文档的一致性、链接与结构。
**解决什么**：文档越写越多之后，失效链接与过期小节没人盯。
**别用它**：它不评价写得好不好：只查可机检项（链接可达、结构合规）；文风与准确性仍需人判。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/doc-review`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称              | 说明                                                                |
| ---- | ----------------- | ------------------------------------------------------------------- |
| 命令 | `/doc-review`     | 评审文稿：大文档分块 + 可选循环修复                                 |
| 命令 | `/end-doc-review` | 结束文稿评审并回到原位置                                            |
| 帮助 | `?`               | 选择器内列出 `/doc-review`、`/end-doc-review`；`Enter` 只回填不执行 |

## 配置

- 文件：`~/.pi/agent/extensions-data/doc-review/config.json`（用户级）/ `<cwd>/.pi/extensions-data/doc-review/config.json`（项目级可覆盖；TUI 只写用户层）
- 键：`splitThresholdChars`（默认 8000，区间 500–200000）、`defaultStrategy`（默认 `headings`）、`maxChunks`（默认 30，区间 1–100）
- 非法值一律 clamp 回默认并 `log.warn`，不会让 `/doc-review` 不可用；判据（硬上限、验算规则、阻塞级别）不进配置

## 可观测性

| 想确认什么 | 看哪里                                 |
| ---------- | -------------------------------------- |
| 关键动作   | `~/.pi/logs/doc-review_<YYYYMMDD>.log` |

## 已知边界

- profile 决定检查项；不要与 review profile 混淆（三者是不同域的同名概念）。
- 检查结果依赖输入范围，范围给窄了会“全绿但漏查”。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
