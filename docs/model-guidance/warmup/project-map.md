# 会话预热：项目速览

- 扩展在 `extensions/`，按 8 个分类分目录；改扩展前先读同类扩展的既有实现。
- 决策记录在 `docs/adr/`，一次 `grep` 就能找到相关决定；不可删，只能新开 ADR 取代。
- 测试分两层：`test/vitest/`（headless）与 `test/e2e/`（真实 pi，只 mock LLM）。
