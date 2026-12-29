// [pi-model-router patch-11] 本仓 TUI 范式（ADR-0084 / docs/ui/template-ui）：
//   · 纯横线边框，无 │ 与方/圆角；内容行无左右竖线
//   · 每行 `truncateToWidth` 兜底；对齐只用 visibleWidth
//   · 行数恒定（切换视图不抖动），由 PANEL_ROWS 锁定
// 五个视图：状态 / 池健康 / 决策记录 / 成本 / 配置。
// [pi-model-router patch-24] 实现拆到 upstream/modules/pi/panel-{model,render,input}.ts，
// 本文件保留原路径与公开导出作为稳定门面。
export * from "./modules/pi/panel-model.ts";
export * from "./modules/pi/panel-render.ts";
export * from "./modules/pi/panel-input.ts";
