---
name: plugin-readme
description: >
    为 extensions/ 下的插件生成或收敛统一模板的 README（8 节：定位/安装/接口/配置/可观测性/
    已知边界/依赖与版本/相关 ADR）。适用于新增插件后补文档、把既有 README 收敛到模板、
    或在导出白名单前核对文档完备性。
version: 0.1.0
---

# Plugin README — 用模板写，用门禁验

## 何时执行

- 新增插件（与补 `package.json` 同一轮做）
- 既有 README 风格发散、需要收敛到模板
- 准备把某个插件纳入导出白名单（ADR-0137 D10：无合规 README 不得导出）

## 步骤

1. **刷新接口事实**：`npm run docs:extensions`（生成 `docs/extensions-reference.md`）。
2. **只从这 5 个来源取事实，禁止脑补**：
    - `registerTool` / `registerCommand` / `registerShortcut` / `registerFlag` → 接口表
    - `createConfigStore(` 与其默认值对象 → 配置键表
    - `createLogger('...')` → 可观测性里的日志文件名
    - `package.json` → `version` / `pi.requires` / `peerDependencies`
    - 代码里对 `~/.pi/agent/extensions-data/<name>/` 的引用 → 配置与数据落盘位置
3. **按模板写**：读 [`references/README-TEMPLATE.md`](references/README-TEMPLATE.md) 逐节填。正文 ≤120 行。
4. **自检（缺一即返工）**：
    - 接口表里每个工具/命令名都能在源码 grep 到注册代码，且**源码注册的工具/命令都已进表**（门禁双向校验）
    - 每个配置键都能 grep 到默认值，并写成键表（没有配置就写「本插件不读配置」）；示例里的值要与键表默认值一致，别照抄旧默认
    - 「别用它」非空，且写的是真实限制而不是客套话
    - 无 `TODO` / `待补` / `<插件名>` 占位符
    - 正文超 120 行（门禁只 WARN）先**删正文**再考虑保留：别把 8 节追加到既有长文的尾部凑数
5. **跑门禁**：`npm run lint:readme`。通过后，从基线里移除该单元（`--update-baseline` 重算）。**基线只许缩小**：`--update-baseline` 拒绝把新单元写进基线，确属例外要显式加 `--allow-baseline-growth`。

## 反幻觉规则（违反即返工）

- 不发明 CLI 参数、配置键、快捷键、flag——写不出处就不写
- 不写「高性能 / 强大 / 无缝 / 灵活」这类无信息形容词
- 没验证过的行为写进「已知边界」，不写成「支持」
- 模型/算法设计不写（链接 ADR）、界面细节不写（链接 `docs/ui/`）

## 批量模式

按导出白名单顺序逐个处理，**一个插件一次改动**，输出「新增/改写了哪几节」的摘要。不要一次提交几十份 README：
评审无法逐份对照源码，等于没评审。

## 常见走偏

| 症状                      | 正确做法                                             |
| ------------------------- | ---------------------------------------------------- |
| 把设计文档搬进 README     | README 只答「装之前/用之前必须知道什么」，其余给链接 |
| 接口表手抄源码            | 从 `docs/extensions-reference.md` 复制，再跑门禁核对 |
| 「别用它」写「无」        | 写清代价：拖慢什么、与谁互斥、什么场景会误判         |
| 内嵌技能也想要独立 README | 不需要：内嵌技能随宿主扩展走，宿主 README 覆盖即可   |
