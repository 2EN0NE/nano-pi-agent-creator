# review profile 驱动的代码审查与测试覆盖分析

**一句话**：profile 驱动的代码审查与测试覆盖分析。
**解决什么**：每次提交都靠人肉 review，标准还不一致。
**别用它**：它不是自动化测试：发现问题不等于验证行为；也不替代 e2e。

## 安装

- 依赖（运行时）：`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- 软桥接：`@zenone/pi-rewind`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/review`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称          | 说明                                                                             |
| ---- | ------------- | -------------------------------------------------------------------------------- |
| 命令 | `/review`     | 审查变更 / 覆盖分析 / 评审 ADR                                                   |
| 命令 | `/end-review` | 结束审查并回到原位置                                                             |
| 帮助 | `?` / `F1`    | 选择器内列出 `/review`、`/end-review`；搜索框常驻时用 `F1`，`Enter` 只回填不执行 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                             |
| ---------- | ---------------------------------- |
| 关键动作   | `~/.pi/logs/review_<YYYYMMDD>.log` |

## 已知边界

- profile 决定审查维度（标准/规格/覆盖）；profile 配错会静默少查。
- 需要模型可用；不可用时退化为规则检查。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
