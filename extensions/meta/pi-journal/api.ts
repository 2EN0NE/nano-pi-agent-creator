/**
 * pi-journal — 写入与读取 API。
 *
 * 设计要点（ADR-0107）：
 *   1. **无全局桥**：非触发型事实由持有 `pi` 的插件直接 `appendEntry`，纯函数只提供
 *      schema 常量与读取/派生。比 pi-logger 的 globalThis 总线简单——因为写事实不需要
 *      任何运行期服务，只有「中央过滤」和「harness 翻译」需要扩展本体在场。
 *   2. **触发型事实零额外节点**：它作为 `details.eventlog` 挂在插件自己那条
 *      custom_message 上（ADR-0107 载体规则）。
 *   3. **单一真相**：能从 journal 既有痕迹读出的（压缩触发者、重试的 context_edit 链）
 *      不重记。harness 翻译只把「需要汇总计算」的东西固化成一条事实。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
	FACT_DETAILS_KEY,
	FACT_ENTRY_TYPE,
	type CollectedFact,
	type JournalFact,
	type Executor,
	type FactMode,
	type Initiator,
	type InterventionClass,
} from './types.js';

// ============================================================================
// 开关：只允许测试 harness 设置 off（照抄 PI_PRESET_CHAIN 的纪律）
// ============================================================================

/** 关闭事实写入的值。生产环境设置它 = 分析数据出现洞。 */
const OFF_VALUES = new Set(['off', '0', 'false', 'no']);

/**
 * 事实写入是否启用。
 *
 * 注意：**只影响事实写入，不影响隐形 marker 过滤**——过滤是正确性问题
 * （marker 不过滤会变成空 user 消息进上下文），不是可观测性问题。
 */
export function isFactRecordingEnabled(): boolean {
	const raw = process.env.PI_JOURNAL?.trim().toLowerCase();
	if (!raw) return true;
	return !OFF_VALUES.has(raw);
}

// ============================================================================
// 运行模式（进程级，跨 jiti 模块实例共享）
// ============================================================================

const MODE_KEY = '__pi_journal_mode__';

/**
 * 绑定当前进程的运行模式。
 *
 * jiti 为每个扩展加载独立的模块实例，模块级变量不共享——所以放 globalThis
 * （与 pi-logger 的 EventBus 桥同样的理由）。任何插件都可以绑定，最后绑定的胜出；
 * 因为 pi 的 mode 是进程级 CLI 模式，不存在真实冲突。
 */
export function bindMode(ctx: { mode: FactMode }): void {
	(globalThis as Record<string, unknown>)[MODE_KEY] = ctx.mode;
}

/** 读取已绑定的 mode；未绑定 → 'unknown'（宁可不可判定，也不猜 tui）。 */
export function currentMode(): FactMode {
	const value = (globalThis as Record<string, unknown>)[MODE_KEY];
	return value === 'tui' || value === 'rpc' || value === 'json' || value === 'print'
		? value
		: 'unknown';
}

// ============================================================================
// 写入
// ============================================================================

/** 组装一条事实；缺省字段由调用方上下文补齐。 */
export function makeFact(input: {
	kind: JournalFact['kind'];
	writer: string;
	channel: JournalFact['channel'];
	/** 省略 → 取进程级已绑定的 mode（见 bindMode）。 */
	mode?: JournalFact['mode'];
	detail?: Record<string, unknown>;
}): JournalFact {
	const fact: JournalFact = {
		v: 1,
		kind: input.kind,
		writer: input.writer,
		channel: input.channel,
		mode: input.mode ?? currentMode(),
	};
	if (input.detail) fact.detail = input.detail;
	return fact;
}

/**
 * 非触发型事实：落一条隐形 `custom` 条目（不进模型上下文，无 renderer 即不渲染）。
 *
 * 触发型事实**不要**用这个——把它放进你自己那条 custom_message 的
 * `details[FACT_DETAILS_KEY]`（见 `factDetails()`）。
 */
export function appendFact(pi: ExtensionAPI, fact: JournalFact): void {
	if (!isFactRecordingEnabled()) return;
	pi.appendEntry(FACT_ENTRY_TYPE, fact);
}

/**
 * 把触发型事实包成 `details` 载荷。
 *
 * 受 `PI_JOURNAL` 开关约束（与 `appendFact` 同口径）：关掉时返回空对象，
 * 否则「只关写入」名不副实——事实会随插件消息的 `details` 一起进 journal。
 */
export function factDetails(fact: JournalFact): Record<string, unknown> {
	if (!isFactRecordingEnabled()) return {};
	return { [FACT_DETAILS_KEY]: fact };
}

// ============================================================================
// 隐形 marker（中央过滤规则）
// ============================================================================

/** 结构判据：空 content + display:false 的 custom 消息 = 隐形 marker。 */
interface InvisibleCandidate {
	role?: unknown;
	content?: unknown;
	display?: unknown;
}

function isEmptyContent(content: unknown): boolean {
	if (content === undefined || content === null) return true;
	if (typeof content === 'string') return content.length === 0;
	if (Array.isArray(content)) return content.length === 0;
	return false;
}

/**
 * 是否隐形 marker。
 *
 * 判据刻意是**结构**而非 customType 白名单：白名单要求各插件跨模块登记，
 * 而「空 content + display:false 的 custom 消息」在模型侧本来就等价于一条空 user
 * 消息，过滤它不可能丢掉任何有意义的载荷。副作用是历史会话里的旧 marker
 * （pi-invisible-continue 的 `pi-invisible-continue:resume`、custom-compaction 的 marker）
 * 也一并被覆盖，无需 legacy 映射表。
 *
 * 反例（**不得**误伤）：`goal-continuation` 是 `display:false` 但 content 非空，
 * 它有意让模型看到延续提示 → 不满足判据，不会被过滤。
 */
export function isInvisibleMarkerMessage(message: unknown): boolean {
	if (!message || typeof message !== 'object') return false;
	const m = message as InvisibleCandidate;
	return m.role === 'custom' && m.display === false && isEmptyContent(m.content);
}

/** context 事件处理器：只在真的删掉东西时返回新数组，否则 undefined（保持默认行为）。 */
export function filterInvisibleMarkers<T>(messages: readonly T[]): { messages: T[] } | undefined {
	const kept = messages.filter((m) => !isInvisibleMarkerMessage(m));
	return kept.length === messages.length ? undefined : { messages: kept };
}

// ============================================================================
// 读取：把 journal 条目还原成事实流水
// ============================================================================

/** 结构性条目形状（只声明读取用到的字段，避免依赖 pi 的内部类型）。 */
export interface ReadableEntry {
	type: string;
	id: string;
	customType?: string;
	data?: unknown;
	details?: unknown;
	fromHook?: boolean;
	reason?: string;
	/** `context_edit`：被编辑的源条目 id。 */
	targetId?: string;
	/** `context_edit`：替换内容；`null` = 从模型投影里摘掉（恢复尝试的指纹）。 */
	replacement?: unknown;
	/** `message` 条目的消息体（只读取 role）。 */
	message?: { role?: string };
}

/** 从任意 `details` 载荷里取触发型事实。 */
export function readFactFromDetails(details: unknown): JournalFact | undefined {
	if (!details || typeof details !== 'object') return undefined;
	const payload = (details as Record<string, unknown>)[FACT_DETAILS_KEY];
	return isJournalFact(payload) ? payload : undefined;
}

/** 事实校验（写入端与读取端共用的唯一判据）。 */
export function isJournalFact(value: unknown): value is JournalFact {
	if (!value || typeof value !== 'object') return false;
	const f = value as Record<string, unknown>;
	return (
		f.v === 1 &&
		typeof f.kind === 'string' &&
		typeof f.writer === 'string' &&
		typeof f.channel === 'string' &&
		typeof f.mode === 'string'
	);
}

/** B/C 型 hold 停止自动续跑；只查本次 agent_start 之后写入的事实。 */
export function hasSpinGuardStop(
	session: ExtensionContext['sessionManager'],
	startLeaf: string | null,
): boolean {
	for (let id = session.getLeafId(); id !== null && id !== startLeaf;) {
		const entry = session.getEntry(id);
		if (!entry) return false;
		if (entry.type === 'custom' && entry.customType === FACT_ENTRY_TYPE) {
			const fact: unknown = entry.data;
			if (
				isJournalFact(fact) &&
				fact.writer === 'spin-guard' &&
				fact.kind === 'hold' &&
				(fact.detail?.shape === 'B' || fact.detail?.shape === 'C')
			)
				return true;
		}
		id = entry.parentId;
	}
	return false;
}

/**
 * 把条目序列还原成事实流水。
 *
 * `source: 'entry'` = 会话里真有这条事实；`source: 'derived'` = 从既有痕迹翻译出来
 * （压缩条目的触发者），**不写回**。
 */
export function collectFacts(entries: readonly ReadableEntry[]): CollectedFact[] {
	const facts: CollectedFact[] = [];
	for (const entry of entries) {
		if (entry.type === 'custom' && entry.customType === FACT_ENTRY_TYPE) {
			if (isJournalFact(entry.data))
				facts.push({ ...entry.data, entryId: entry.id, source: 'entry' });
			continue;
		}
		if (entry.type === 'custom_message') {
			const fact = readFactFromDetails(entry.details);
			if (fact) facts.push({ ...fact, entryId: entry.id, source: 'entry' });
			continue;
		}
		if (entry.type === 'compaction') {
			// 单一真相：压缩的触发者已在条目里（fromHook / reason），不另写事实。
			facts.push({
				v: 1,
				kind: 'compact',
				writer: entry.fromHook ? 'plugin' : 'harness',
				channel: 'event:session_compact',
				mode: 'tui',
				detail: { reason: entry.reason, fromHook: entry.fromHook === true },
				entryId: entry.id,
				source: 'derived',
			});
		}
	}
	return facts;
}

// ============================================================================
// 派生：事实 → 介入归类（两轴，永不写回）
// ============================================================================

/**
 * 归类规则表（全部是推断，且允许 unknown）。
 *
 * | 条件                                        | initiator | executor |
 * | ------------------------------------------- | --------- | -------- |
 * | writer='harness' 且 kind='abort'             | unknown   | harness  |
 * | writer='harness'                             | harness   | harness  |
 * | channel='shortcut'                           | human     | plugin   |
 * | channel='command' 且 mode='tui'              | human     | plugin   |
 * | channel='command' 且 mode≠'tui'（rpc/json/print） | unknown   | plugin   |
 * | channel='tool'                               | model     | plugin   |
 * | channel='timer'                              | plugin    | plugin   |
 * | channel='event:*'                            | plugin    | plugin   |
 * | channel='startup' / 'injected'               | unknown   | plugin   |
 *
 * `abort` 单独判 unknown：人类按 ESC 与插件 `ctx.abort()` 在事件层**无法区分**，
 * 猜成 human 会把插件主动中止算成人类介入。
 */
export function deriveClass(fact: JournalFact): InterventionClass {
	const executor: Executor = fact.writer === 'harness' ? 'harness' : 'plugin';
	if (fact.writer === 'harness') {
		const initiator: Initiator = fact.kind === 'abort' ? 'unknown' : 'harness';
		return { initiator, executor };
	}
	return { initiator: deriveInitiator(fact), executor };
}

function deriveInitiator(fact: JournalFact): Initiator {
	if (fact.channel === 'shortcut') return 'human';
	if (fact.channel === 'command') return fact.mode === 'tui' ? 'human' : 'unknown';
	if (fact.channel === 'tool') return 'model';
	if (fact.channel === 'timer') return 'plugin';
	if (fact.channel.startsWith('event:')) return 'plugin';
	// startup（启动期装配）/ injected（外部注入，来源不明）→ 不猜
	return 'unknown';
}

/** 归类 → 稳定的展示键（计数聚合用）。 */
export function classKey(cls: InterventionClass): string {
	return `${cls.initiator}/${cls.executor}`;
}
