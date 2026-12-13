/**
 * pi-journal — 事件条目的 schema 与派生类型。
 *
 * 分层（ADR-0107）：
 *   事实层 = JournalFact（机械记录，不可辩驳、不可重算）
 *   判断层 = InterventionClass（消费端从事实派生，永不写回会话）
 *
 * 事实层**不含发起方/执行方身份**——「谁按下的」在 journal 里不是一等事实
 * （插件 sendUserMessage 与人手打字完全同形），写进历史就等于把推断固化。
 */

/**
 * 非触发型事实的 custom entry 类型（appendEntry）。
 *
 * ⚠ 值 `'eventlog:fact'` 是**历史遗留契约**（改名前的插件名）：它已随历史会话 JSONL
 * 落盘，改值会让旧会话里的事实读不出来。改名只动符号，不动值。
 */
export const FACT_ENTRY_TYPE = 'eventlog:fact';

/**
 * 触发型事实挂在 custom_message 的 details 下的键（不额外加节点）。
 *
 * ⚠ 值 `'eventlog'` 同样是历史遗留契约，消费端（`details.eventlog.writer`）依赖它。
 */
export const FACT_DETAILS_KEY = 'eventlog';

/** 发生了什么动作。闭合枚举：语义要稳定，扩展须改本包。 */
export type FactKind =
	| 'resume' // 无人内容、只推进 agent 循环
	| 'inject' // 往上下文注入内容
	| 'recover' // 从错误/限流中恢复
	| 'compact' // 压缩
	| 'abort' // 中止当前 run
	| 'hold' // 判定后明确不推进（守卫/拦截；目前无生产者，预留给安全类插件）
	| 'notify' // 只向人推状态，不改变会话走向
	| 'rebuild'; // 重建了承载上下文的运行对象，其未落盘的内部状态随之丢弃（ADR-0159 D3）

/** 动作经由哪个入口进入 pi。机械值，不解释动机。 */
export type FactChannel =
	| 'command'
	| 'shortcut'
	| 'tool' // 模型调用工具（入口是 tool call，不是某个 pi 事件）；当前无生产者，见 ADR-0107 D5
	| 'startup'
	| 'timer'
	| 'injected'
	| `event:${string}`;

/**
 * 触发当时的运行模式（ctx.mode）。
 *
 * `unknown` 是合法值：pi 的 mode 是进程级 CLI 模式，但部分写入点（辅助函数）拿不到 ctx。
 * 此时宁可记 unknown，也不猜 'tui'——猜错会让 `command` 通道被误判成人类发起。
 */
export type FactMode = 'tui' | 'rpc' | 'json' | 'print' | 'unknown';

/** 一条事件条目（事实层）。 */
export interface JournalFact {
	v: 1;
	kind: FactKind;
	/** 插件 id；harness 侧写 'harness'。 */
	writer: string;
	channel: FactChannel;
	mode: FactMode;
	/** kind 专属的自由字段（只放锚点与结构化值，不复制正文）。 */
	detail?: Record<string, unknown>;
}

/** 发起方（判断层）：谁决定要做。 */
export type Initiator = 'human' | 'model' | 'plugin' | 'harness' | 'policy' | 'unknown';

/** 执行方（判断层）：谁真的动手。 */
export type Executor = 'human' | 'plugin' | 'harness' | 'unknown';

/** 介入归类（判断层）：两轴，不可合并（CONTEXT「两维不可合并」）。 */
export interface InterventionClass {
	initiator: Initiator;
	executor: Executor;
}

/** 事实 + 它在 journal 里的位置（消费端展示用）。 */
export interface CollectedFact extends JournalFact {
	/** 承载它的条目标识；触发型事实的 id 属于那条 custom_message。 */
	entryId: string;
	/** 事实来源：会话条目自带的，还是从既有痕迹翻译出来的（不写回）。 */
	source: 'entry' | 'derived';
}
