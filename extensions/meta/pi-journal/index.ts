/**
 * pi-journal — 会话事实流水（扩展入口）。
 *
 * 三件职责（ADR-0108）：
 *   1. **中央隐形 marker 过滤**：全仓唯一的 `context` 过滤实现。判据是结构
 *      （空 content + display:false），不依赖任何跨模块登记表。
 *   2. **harness 痕迹翻译**：把 journal 里「看得见但要算才看得懂」的东西固化成一条事实
 *      （本轮自动重试的 attempts、run 被中止）。压缩**不写**事实——条目自带触发者。
 *   3. `/journal` 只读面：本会话事实流水 + 两轴归类计数。
 *
 * 不负责：插件自己的动作（各自 `appendFact`）、跨会话分析器（后续独立插件）。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import {
	appendFact,
	bindMode,
	classKey,
	collectFacts,
	deriveClass,
	filterInvisibleMarkers,
	isFactRecordingEnabled,
	makeFact,
	type ReadableEntry,
} from './api.js';
import type { CollectedFact, FactKind } from './types.js';

const log = createLogger('journal');

// 计数表的顺序 = 插入顺序；`satisfies Record<FactKind, true>` 让「闭集漏一个 kind」
// 变成编译错误（此前靠人工同步，`rebuild` 就是这样从计数里静默消失的：ADR-0159 D3）。
const KINDS: readonly FactKind[] = Object.keys({
	resume: true,
	inject: true,
	recover: true,
	compact: true,
	abort: true,
	hold: true,
	notify: true,
	rebuild: true,
} satisfies Record<FactKind, true>) as FactKind[];

export default function (pi: ExtensionAPI) {
	log.info('Extension loaded — 会话事实流水就位');

	/** 已被计入事实的 context_edit 条目 id（避免同一轮结算两次）。 */
	let countedEdits = new Set<string>();

	// ── 1. 中央隐形 marker 过滤 ──────────────────────────────────────────
	// 始终生效（正确性问题）：marker 漏过滤会变成空 user 消息进上下文。
	pi.on('context', (event) => filterInvisibleMarkers(event.messages));

	// ── 2. harness 痕迹翻译 ─────────────────────────────────────────────
	pi.on('session_start', (_event, ctx) => {
		// 续会话 / `/reload` 时 journal 里带着上一次运行的 omit 编辑：它们**不是**本轮的重试。
		// 不建基线就会在第一次结算时把历史编辑算成一次假 `recover`，违反
		// 「无异常的一轮不产生任何事件条目」（ticket 02）。
		countedEdits = existingOmitEditIds(ctx);
		// 进程级 mode 绑定：拿不到 ctx 的写入点靠它，避免猜 'tui'（见 api.ts currentMode）
		bindMode(ctx);
	});

	pi.on('agent_settled', (event, ctx) => {
		// 中止在事件层只能看到「发生过 abort」，分不出是人按 ESC 还是插件主动 abort
		// （ADR-0107 D5）→ 发起方留给派生层判为 unknown，不猜。
		if (event.aborted) {
			appendFact(
				pi,
				makeFact({
					kind: 'abort',
					writer: 'harness',
					channel: 'event:agent_settled',
					mode: ctx.mode,
				}),
			);
		}
		translateHarnessTraces(pi, ctx, countedEdits);
	});

	// ── 3. 只读面 ────────────────────────────────────────────────────────
	pi.registerCommand('journal', {
		description: '显示本会话的事件流水与介入归类',
		handler: async (_args, ctx) => {
			// SAFETY: 会话条目的 union 覆盖 custom_message / custom / compaction / context_edit /
			// message，ReadableEntry 只声明 setField 读取用到的字段；未列出的条目类型会被
			// collectFacts 的 type 分支自然跳过，不会误读字段。
			const entries = ctx.sessionManager.getEntries() as unknown as ReadableEntry[];
			const facts = collectFacts(entries);
			ctx.ui.notify(renderReport(facts), 'info');
		},
	});
}

/**
 * 本会话启动时 journal 里**已经存在**的 omit 编辑 id。
 *
 * 用作 `countedEdits` 的基线：续会话（`-c`）与 `/reload` 都不该把历史重试重算一次。
 * 读不到会话条目时返回空集——宁可退化（可能多记一次）也不阻断扩展。
 */
export function existingOmitEditIds(ctx: ExtensionContext): Set<string> {
	try {
		// SAFETY: 同 /journal handler——只读 ReadableEntry 声明的字段。
		const entries = ctx.sessionManager.getEntries() as unknown as ReadableEntry[];
		return new Set(
			entries
				.filter((e) => e.type === 'context_edit' && e.replacement === null)
				.map((e) => e.id),
		);
	} catch (err) {
		log.warn(
			'读取会话条目失败，基线按空集处理：',
			err instanceof Error ? err.message : String(err),
		);
		return new Set<string>();
	}
}

/**
 * 把本轮 harness 行为翻译成事实。
 *
 * 自动重试：pi 每次失败尝试都会对「失败的 assistant 消息 + 其 toolResult」追加
 * `context_edit(replacement=null)`，把这次尝试从模型投影里摘掉。所以「本轮新出现的
 * omit 编辑」就是重试指纹——**按被摘掉的 assistant 消息去重**才是 attempts，
 * 一个 assistant 的 toolResult 不算一次尝试。
 */
function translateHarnessTraces(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	counted: Set<string>,
): void {
	if (!isFactRecordingEnabled()) return;
	let entries: ReadableEntry[];
	try {
		// SAFETY: 同 /journal handler——只读取 ReadableEntry 声明的字段，其余条目类型由 type 分支过滤。
		entries = ctx.sessionManager.getEntries() as unknown as ReadableEntry[];
	} catch (err) {
		log.warn(
			'读取会话条目失败，跳过 harness 翻译：',
			err instanceof Error ? err.message : String(err),
		);
		return;
	}

	const byId = new Map(entries.map((e) => [e.id, e]));
	const omitEdits = entries.filter(
		(e) => e.type === 'context_edit' && e.replacement === null && !counted.has(e.id),
	);
	for (const e of omitEdits) counted.add(e.id);

	const abandonedAssistants = new Set(
		omitEdits
			.map((e) => e.targetId)
			.filter((id): id is string => {
				if (!id) return false;
				const target = byId.get(id);
				return target?.type === 'message' && target.message?.role === 'assistant';
			}),
	);

	if (abandonedAssistants.size > 0) {
		appendFact(
			pi,
			makeFact({
				kind: 'recover',
				writer: 'harness',
				channel: 'event:agent_settled',
				mode: ctx.mode,
				// 只记「算出来的结论」：轮次内的多次编辑汇总成一次恢复。
				detail: { attempts: abandonedAssistants.size, strategy: 'auto-retry' },
			}),
		);
		log.info(`harness 自动恢复已记录：attempts=${abandonedAssistants.size}`);
	}
}

function renderReport(facts: readonly CollectedFact[]): string {
	if (facts.length === 0) {
		return '[journal] 本会话暂无事件条目（PI_JOURNAL=off 时不记录）';
	}

	const byKind = new Map<FactKind, number>();
	const byClass = new Map<string, number>();
	const unknownInitiators = { total: 0 };

	for (const fact of facts) {
		byKind.set(fact.kind, (byKind.get(fact.kind) ?? 0) + 1);
		const cls = deriveClass(fact);
		const key = classKey(cls);
		byClass.set(key, (byClass.get(key) ?? 0) + 1);
		if (cls.initiator === 'unknown') unknownInitiators.total++;
	}

	const lines: string[] = [];
	lines.push(`[journal] 本会话事件条目：${facts.length}`);
	lines.push('  动作：');
	for (const kind of KINDS) {
		const n = byKind.get(kind);
		if (n) lines.push(`    ${kind} ${n}`);
	}
	lines.push('  归类（发起方/执行方）：');
	for (const [key, n] of [...byClass].sort((a, b) => b[1] - a[1])) {
		lines.push(`    ${key} ${n}`);
	}
	lines.push(`  发起方不可判定：${unknownInitiators.total}/${facts.length}`);
	lines.push('  最近 5 条：');
	for (const fact of facts.slice(-5)) {
		const cls = deriveClass(fact);
		const src = fact.source === 'derived' ? '*' : '';
		lines.push(`    ${fact.kind}${src} ${fact.writer} ${fact.channel} ${classKey(cls)}`);
	}
	lines.push('  （* = 从既有痕迹翻译，不写回会话）');
	return lines.join('\n');
}
