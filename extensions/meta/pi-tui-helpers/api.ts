/**
 * @zenone/pi-tui-helpers — 扩展共享的 TUI 辅助（本地包，纯库）
 *
 * 为什么是包而不是 `src/tui/` 裸目录：见 ADR-0074「跨扩展共享一律走本地包」。
 * 扩展**不得**引用自身目录之外的仓库路径（`../../src/tui/helpers.js` 这类引用只在
 * 「源树与安装树深度恰好相等」时成立，离线包/项目级安装下会静默断裂），
 * 共享单元必须是有 `package.json` + `name` + `exports` 的本地包。
 *
 * 两条解析通道（与 pi-state / pi-config 相同）：
 *   - 开发机：`~/.pi/agent/package.json` 的 `file:` 依赖 + `npm install`
 *   - 离线包：`collect.mjs` 的 `@zenone/*` import 闭包 + `install.sh` 链接重建
 *
 * 本包刻意不声明 `pi` 字段（无 `pi.extensions`）：它不是扩展，不被 pi 加载，
 * 也不被 sync 工具当作扩展同步。
 */
export * from './helpers.js';
export * from './select-panel.js';
export * from './path-input.js';
export * from './plugin-help.js';
export * from './model-takeover.js';
