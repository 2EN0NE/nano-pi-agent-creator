---
name: compaction-adapter
description: 为 custom-compaction 引入外部压缩方法（写 adapter 适配器）。当用户说「接入某个外部压缩算法/扩展」「写一个压缩适配器」「让 custom-compaction 用 XXX 来压缩」时使用。
---

# 写一个 custom-compaction 适配器（外部压缩方法）

custom-compaction 负责**决策**（什么时候压、用哪个方法），具体"怎么压"可以由外部扩展执行。
桥接层就是 **adapter**。本技能给出契约、注册方式与验收要求。

## 1. 什么时候需要 adapter

| 你的需求                                    | 用什么                                                  |
| ------------------------------------------- | ------------------------------------------------------- |
| 换一个模型/提示词做摘要                     | **不用 adapter**：面板「方法库」→ `n` 新建 LLM 方法即可 |
| 压完不做事（只推进读取位置）                | **不用 adapter**：用内置 `passthrough`                  |
| 交给别的压缩扩展（如 pi-smart-compact）执行 | **要 adapter**（`kind: 'external'`）                    |
| 自己的算法（分层/结构化/检索式压缩）        | **要 adapter**                                          |

## 2. 契约

```ts
interface CompactionAdapter {
	id: string; // config 里 methods[].executor.adapterId 引用它
	name: string; // 面板显示
	description: string; // 一句话说明怎么压
	register?: (pi: ExtensionAPI) => void; // 注册事件/工具（可选）
	beforeCompact: (ctx: ExtensionContext, profile: CompactionProfile) => Promise<boolean>;
	handlesCompaction?: boolean; // 你**真的**自己压了才写 true
	profile?: {
		loss: 'structural' | 'summarize' | 'aggressive';
		cost: 'free' | 'cheap' | 'expensive';
		keeps?: string[];
		note?: string;
	};
}
```

`beforeCompact` 的返回值是唯一语义：

- `true` → 本 adapter 完成了压缩，pi 不再走默认摘要；
- `false` → 交回后续（pi 默认摘要或其它扩展接走）。

**`handlesCompaction` 不要乱写**：协作型 adapter（恒返回 `false`、把活交给第三方扩展）不能声明 `true`，
否则机制实验会把它误当成"真实机制差异"。

## 3. 注册与接线（4 步）

1. **写 adapter 文件**：面板「方法库」选中外部方法按 `t`（或 `Enter` → 看/写 adapter）会生成模板到
   `<extensions-data>/custom-compaction/adapters/<adapterId>.ts`；
2. **注册**：在你自己的扩展里 `registerAdapter({ ... })`（custom-compaction 的 `mechanisms` 模块导出）；
3. **登记方法**：配置里加方法并用 `executor.kind = 'external'` + `executor.adapterId` 指向它；
   `adapterConfig` 原样传给 adapter（自定义参数放这里，别污染公共字段）；
4. **加入候选**：面板「方法库」按 `Space` 把它标成 `[x]`——**不进候选集就不会被决策表选中**。

## 4. 画像（profile）怎么填

画像决定它在"默认顺序"里的位置，也决定用户在面板上看到的「损失/代价」：

- `loss`：`structural`（只丢结构，信息基本在）< `summarize`（压成摘要）< `aggressive`（大幅丢弃）；
- `cost`：`free`（不发模型请求）/ `cheap` / `expensive`；
- **不确定就省略**：省略 = `unknown`，它不会进默认顺序，只能被条件行显式指名——这是安全默认。

## 5. 验收（必须给证据，不能只说"没报错"）

- [ ] 面板「方法库」能看到该方法，`[x]` 后出现在决策表可选方法里；
- [ ] 触发一次压缩（临时把阈值调到 1%），`decisions/YYYY-MM-DD.jsonl` 出现一条
      `initiator` 正确、`finalPlan[0]` 是该方法的记录；
- [ ] 压缩条目的 `details.methodId` 等于你的方法 id（回检技能靠它归因）；
- [ ] 你的 adapter 有可查日志（走 `@zenone/pi-logger`，不要 `console.log`）；
- [ ] `beforeCompact` 返回 `true` 时，pi 没有再做一次默认摘要（不会双压）。

## 6. 常见坑

- **恒返回 `false` 却声明 `handlesCompaction: true`** → 面板显示"已接管"，实际没压；
- **只在 `register` 里干活、`beforeCompact` 返回 `false`** → 决策记录了但压缩没发生；
- **adapter 不存在但方法在候选集里** → 面板标「未检测到执行体」，`plan[0]` 取不到 adapter 会退给 pi 默认，
  计划里的下一个方法**不会**被尝试（ADR-0109 D1 的可用性过滤就是为这个）；
- **把参数写进方法 id**（`my-adapter-strong`）→ 用 `adapterConfig` 表达强度，id 保持稳定。
