/**
 * 评估快照（ADR-0110 D4）：**一次**分支遍历产出所有维度，供门/条件表/状态栏共用。
 *
 * 为什么必须共用：事件族（`collectFacts`）与复杂度统计都是 O(全分支/全树)。
 * 各维度各扫一遍会让一次评估变成多次全扫，维度和频率一涨就不可用。
 */

import { collectFacts, isFactRecordingEnabled, type ReadableEntry } from '@zenone/pi-journal';
import type { FactKind } from '@zenone/pi-journal/types';
import type { ComplexityLevel } from './types.js';

/** 结构形条目：直接复用 pi-journal 的读取形状（只声明读到的字段，不依赖 pi 内部类型） */
export type SnapshotEntry = ReadableEntry;

export interface ContextSnapshot {
	usage: { tokens: number; percent: number | null; window?: number };
	/** 分支条目总数 */
	entryCount: number;
	/** 距最近一次压缩的消息数（无压缩 = 全部分支消息数） */
	messagesSinceCompact: number;
	compactionCount: number;
	lastCompactionId?: string;
	/** 事件族计数（按 FactKind 聚合） */
	eventCounts: Partial<Record<FactKind, number>>;
	/** 事件日志是否在记录（关闭时必须 fail-loud） */
	eventRecording: boolean;
}

const MINIMAL: ContextSnapshot = {
	usage: { tokens: 0, percent: null },
	entryCount: 0,
	messagesSinceCompact: 0,
	compactionCount: 0,
	eventCounts: {},
	eventRecording: false,
};

function isMessageEntry(entry: SnapshotEntry): boolean {
	return entry.type === 'message' || entry.type === 'custom_message';
}

/**
 * 构造快照。
 *
 * 单次 `getBranch()`：用量来自 pi 的实时计算；计数与事件族来自同一批条目。
 */
export function buildSnapshot(input: {
	branch: readonly SnapshotEntry[];
	usage: { tokens: number | null; percent: number | null } | null | undefined;
	window?: number;
	includeEvents?: boolean;
}): ContextSnapshot {
	const branch = input.branch ?? [];
	const usageTokens = input.usage?.tokens;
	if (usageTokens === null || usageTokens === undefined)
		return { ...MINIMAL, entryCount: branch.length };

	let lastCompactionIndex = -1;
	let compactionCount = 0;
	for (let i = 0; i < branch.length; i++) {
		if (branch[i].type === 'compaction') {
			lastCompactionIndex = i;
			compactionCount++;
		}
	}

	const afterCompaction =
		lastCompactionIndex >= 0 ? branch.slice(lastCompactionIndex + 1) : branch;
	const messagesSinceCompact = afterCompaction.filter(isMessageEntry).length;

	const eventCounts: Partial<Record<FactKind, number>> = {};
	let recording = input.includeEvents !== false && isFactRecordingEnabled();
	if (recording) {
		try {
			// 与 `messagesSinceCompact` 用同一切片：事件族阈值是"**自最近一次压缩以来**"的累计，
			// 扫整条分支会让计数只增不减（压缩后不复位 → eventAccelerated 永久 true，
			// `{eventAccelerated:true}` 行永久命中、false 行永不命中，ADR-0109 D9 语义失效）。
			const facts = collectFacts(afterCompaction);
			for (const fact of facts) {
				eventCounts[fact.kind] = (eventCounts[fact.kind] ?? 0) + 1;
			}
		} catch {
			recording = false;
		}
	}

	return {
		usage: {
			tokens: usageTokens,
			percent: input.usage?.percent ?? null,
			window: input.window,
		},
		entryCount: branch.length,
		messagesSinceCompact,
		compactionCount,
		lastCompactionId: lastCompactionIndex >= 0 ? branch[lastCompactionIndex]?.id : undefined,
		eventCounts,
		eventRecording: recording,
	};
}

/**
 * 事件族加速判定（ADR-0109 D9）：只允许"加速"，不单独触发。
 *
 * 判据刻意保守：**自最近一次压缩以来**，会话被反复推动（resume）/恢复（recover）/注入（inject）。
 * 达到任一阈值即视为"在打转"。
 */
export const EVENT_ACCELERATION = { resume: 3, recover: 2, inject: 5 } as const;

export function isEventAccelerated(snapshot: ContextSnapshot): boolean {
	return (
		(snapshot.eventCounts.resume ?? 0) >= EVENT_ACCELERATION.resume ||
		(snapshot.eventCounts.recover ?? 0) >= EVENT_ACCELERATION.recover ||
		(snapshot.eventCounts.inject ?? 0) >= EVENT_ACCELERATION.inject
	);
}

/**
 * 复杂度等级（读快照需要的结构指标；不引入 LLM 调用）。
 *
 * 用**自最近压缩以来的条目数**（`messagesSinceCompact`）而不是 `entryCount`（整条分支长度）：
 * 后者压缩后不回落，长会话的复杂度档位单调递增到 high 再也不下来。
 */
export function complexityOf(snapshot: ContextSnapshot): ComplexityLevel | undefined {
	if (snapshot.compactionCount >= 2 || snapshot.messagesSinceCompact >= 60) return 'high';
	if (snapshot.messagesSinceCompact >= 20) return 'medium';
	if (snapshot.messagesSinceCompact >= 5) return 'low';
	return 'low';
}
