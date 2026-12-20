# Changelog

## 0.1.1 (2026-12-19)

- 收紧随项目、放宽随用户：项目/祖先层只接受收紧字段（deny*、网络收紧），放宽字段（`enabled`、`network.mode` 放宽、`allowedDomains`、`allowRead`、跨锚点写）只在用户级配置与用户授权表生效，出现在项目层即忽略并告警；`trust.json` 不再作为放宽授权。
- 新增用户级 `cwdOverrides`（按 canonical cwd 精确匹配的开关覆盖），命中时在 `/sandbox` 状态来源与日志点名。
- 新增用户授权表 `grants.json`（`write` / `domain` / `read`，绑定 cwd）：`/sandbox allow` 改为会话 / 用户授权 / 拒绝三选一，面板 `a` 的放宽键写入授权表、`d` 可按原文删除。
- 私有/回环网段 IP 条目保留但告警「通常不会生效」（NO_PROXY 硬编码）；README 补充 `sysctl`/`ps` CLI 在 macOS profile 下不可用的边界说明。
- 修正 evaluateWrite 越界原因文案与面板/帮助文案。

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
