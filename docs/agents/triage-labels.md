# Triage 标签

技能内部按五个规范角色（canonical triage role）说话。本文件把这些角色映射到本仓 issue tracker 里实际使用的标签字符串。

用本地 markdown tracker 时，"标签"就是写进 issue 文件 `Triage:` 行的那个值（wayfinder 工单里的 `Status:` 是另一回事：认领态 `claimed`/`resolved`）。

| mattpocock/skills 里的标签 | 本仓 tracker 里的标签 | 含义                     |
| -------------------------- | --------------------- | ------------------------ |
| `needs-triage`             | `needs-triage`        | 待维护者评估             |
| `needs-info`               | `needs-info`          | 等报告者补充信息         |
| `ready-for-agent`          | `ready-for-agent`     | 已完全说明，可交给 agent |
| `ready-for-human`          | `ready-for-human`     | 需要人来实现             |
| `wontfix`                  | `wontfix`             | 不会处理                 |

当技能提到某个角色（例如"打上 AFK-ready 的 triage 标签"）时，用右列对应的标签字符串。

右列请按你实际使用的词表修改。
