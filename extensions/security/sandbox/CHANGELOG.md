# Changelog

## 0.1.3 (2026-12-26)

- 读守卫对齐 pi 1.11 `readCandidates` 的路径拼写变体：对 `read`/`edit`/`grep`/`find`/`ls` 等读类工具的 `tool_call` 拦截逐个判定 Unicode 空格（U+00A0/U+3000 等）与 macOS 变体（AM/PM 窄空格、NFD、弯撇号）拼写，并对 `file://` URL 先 `fileURLToPath` 解码再取变体（与 pi 的 `spellings` 两支同口径），任一拼写命中 `denyRead` 即拒绝，堵住「变体拼写或 `file://` URL 绕过守卫后被 pi 规范化打开真实文件」的缺口；解不出路径的 `file://` URL（畸形编码、非本地主机）按 fail-closed 拒绝并留 `warn`，不再当「未命中 denyRead」放行。

## 0.1.2 (2026-12-26)

- 修复主进程 `PATH` 未包含 pi 内置 `~/.pi/agent/bin` 时沙箱初始化误报缺少 `rg` 进入 fail-closed 的问题：解析 `rg` 改为直接遍历 `PATH` 常规可执行文件并兜底 `<PI_CODING_AGENT_DIR|~/.pi/agent>/bin/rg` 传给后端；修复 `probeBackend()` 跨平台调用不张冠李戴本机依赖检查。
- 补齐初始化失败与关键状态日志落盘：`session_start` 与 `/sandbox on` 失败走统一收口并把异常文案与依赖快照拼进 error 日志消息；`启用判定`、`后端已初始化`、`信任状态`、`拦截计数`、`手动启用` 均在日志消息体输出关键字段。
- 优化 `/sandbox` 失败态可读性与状态栏语义：状态栏 `failed` 态改用 `拒:N` 区分策略拦截 `拦:N`；状态页直接展示失败原因、新增「依赖探测」行、补充重试提示与「配置启用」消歧；拦截记录新增显式 `failClosed` 标记并在面板与纯文本回退同源显示本地时间 `HH:MM` 与「连带拒绝」标注；长文本截断统一交由渲染层按 `visibleWidth` 动态处理。

## 0.1.1 (2026-12-19)

- 收紧随项目、放宽随用户：项目/祖先层只接受收紧字段（deny*、网络收紧），放宽字段（`enabled`、`network.mode` 放宽、`allowedDomains`、`allowRead`、跨锚点写）只在用户级配置与用户授权表生效，出现在项目层即忽略并告警；`trust.json` 不再作为放宽授权。
- 新增用户级 `cwdOverrides`（按 canonical cwd 精确匹配的开关覆盖），命中时在 `/sandbox` 状态来源与日志点名。
- 新增用户授权表 `grants.json`（`write` / `domain` / `read`，绑定 cwd）：`/sandbox allow` 改为会话 / 用户授权 / 拒绝三选一，面板 `a` 的放宽键写入授权表、`d` 可按原文删除。
- 私有/回环网段 IP 条目保留但告警「通常不会生效」（NO_PROXY 硬编码）；README 补充 `sysctl`/`ps` CLI 在 macOS profile 下不可用的边界说明。
- 修正 evaluateWrite 越界原因文案与面板/帮助文案。

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
