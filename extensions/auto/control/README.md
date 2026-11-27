# control 对等会话通信：给本进程建一个控制 socket，可与其它 pi 会话收发消息

**一句话**：对等会话通信：给本进程建一个控制 socket，可与其它 pi 会话收发消息。
**解决什么**：两个 pi 会话之间要传一句话，只能靠人复制粘贴。
**别用它**：它不做路由与编排：只知道“谁能连上”；任务派发与组织关系是 `org` 的事。

## 安装

- 依赖（运行时）：`@zenone/pi-journal`、`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/control`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称                                 | 说明                                                 |
| ---- | ------------------------------------ | ---------------------------------------------------- |
| 工具 | `send_to_session`                    | 向另一会话发消息/取消息（需对方建了 socket）         |
| 工具 | `list_sessions`                      | 列出暴露控制 socket 的活跃会话                       |
| 命令 | `/control`                           | 热切换本进程是否建控制 socket                        |
| 命令 | `/control-sessions`                  | 列出可控会话                                         |
| flag | `--session-control`                  | 启用当前会话的控制 socket                            |
| flag | `--control-session`                  | 启动发送的目标会话名或 ID                            |
| flag | `--send-session-message`             | 启动时发送的消息                                     |
| flag | `--send-session-mode`                | `steer`（默认）或 `follow_up`                        |
| flag | `--send-session-wait`                | `turn_end` 等待回复，或 `message_processed` 确认送达 |
| flag | `--send-session-include-sender-info` | 在启动消息中附带发送方信息，默认关闭                 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                              |
| ---------- | ----------------------------------- |
| 关键动作   | `~/.pi/logs/control_<YYYYMMDD>.log` |

## 已知边界

- 启动时只有带 `--session-control` 才自动建 socket；运行中可用 `/control on` 启用、`/control off` 停用。
- 同目录多个进程时以 runtime 记录为准，不按 argv 推断。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
