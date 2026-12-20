# Changelog

## 0.2.0 (2026-12-20)

- 新增标签状态行（状态栏 key `pi-session-tree-label`）：显示当前分支最近 2 个带标签节点，会话标签与规则标签同列显示（不再按 `#` 过滤），更远的折叠成 `+N`，整行每前缀上限 36 列（ADR-0178 D2/D3）；标签里的双宽 emoji 一律剥除。
- 并入快速打标：`/label` 命令、leader 快捷键（默认 `alt+.`，子键 `l`）与配置 `{ leaderKey, labels, timeout }`（与 `rules` 并列，标签条数不设限）；旧 `extensions-data/session-tree-label/config.json` 首启兜底读一次并提示迁移（ADR-0178 D5）。
- 删除瞬时状态栏提醒 `pi-session-tree-tag`，规则命中的可见反馈改由常驻标签状态行承担（ADR-0178 D6）。
- 日志新增 `pi-session-tree:label-refresh`（字段 `trigger` / `nodes` / `items` / `shown`，只在五个事件触发）与 `Label applied`。

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
