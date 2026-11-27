# file-trigger 按文件变化触发 agent 动作

**一句话**：按文件变化触发 agent 动作。
**解决什么**：想“文件一改就跑一轮”，又不想一直盯着终端。
**别用它**：它不做 watchman 级别的精细事件：高频写入会合并触发；误触发可能烧 token。

## 安装

- 依赖（运行时）：`@zenone/pi-journal`、`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/file-trigger`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称 | 说明                              |
| ---- | ---- | --------------------------------- |
| —    | —    | 本插件不注册工具/命令/快捷键/flag |

## 配置

本插件不读 `extensions-data` 配置，也**没有**任何配置项：触发文件硬编码为 `/tmp/agent-trigger.txt`。用法就是往这个文件里写一行：

```bash
echo "Run the tests" > /tmp/agent-trigger.txt   # 内容注入会话并触发一轮
```

读完后插件会把文件清空，避免同一条内容重复触发。

## 可观测性

| 想确认什么 | 看哪里                                   |
| ---------- | ---------------------------------------- |
| 关键动作   | `~/.pi/logs/file-trigger_<YYYYMMDD>.log` |

## 已知边界

- 触发路径固定为 `/tmp/agent-trigger.txt`（源码常量，无配置入口）；文件不存在时 `fs.watch` 会抛错，需先创建文件。
- 没有频率闸门：谁往文件里写、写多快都由外部决定，容易自激（agent 改文件 → 再触发）。
- 会写入会话事实流水。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
