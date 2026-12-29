/**
 * review / report — 循环审查的痕迹作为会话内 custom entry（ADR-0146 D1/D2/D6）
 *
 * 为什么不是主线上的一段 LLM 总结：那段总结是单次调用、输出上限即模型 maxTokens，
 * 且思考 token 与答案共享同一份预算——分支越长越容易截断，截断后的表现是「修复已完成但
 * 返回失败」（ADR-0135 的挂账）。而「跑了几轮、还剩什么」这些数字本来就在循环体内算好了。
 *
 * 所以报告由**代码**生成：`pi.appendEntry` 的 custom entry **不参与 LLM 上下文**，
 * 再配一个 `registerEntryRenderer` 把它渲染进会话（与 doc-review 同一范式，ADR-0082）。
 */

import type { EntryRenderer, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { bottomBorder, topBorder } from '@zenone/pi-tui-helpers';
import type { BlockingBasis, PriorityCounts } from './blocking.js';
import type { LoopFixingMode } from './state.js';
import { DEFAULT_BLOCKING_LEVELS, tallyBlocking } from './config.js';

export const LOOP_REPORT_ENTRY_TYPE = 'review-loop-report';

/** 循环的五种结局（ADR-0146 D7；`output-truncated` 为模型输出超限的独立失败类） */
export type LoopOutcome =
	'converged' | 'not-converged' | 'infra-error' | 'output-truncated' | 'aborted';

export const OUTCOME_LABELS: Record<LoopOutcome, string> = {
	converged: '收敛',
	'not-converged': '未收敛',
	'infra-error': '失败',
	'output-truncated': '输出截断',
	aborted: '已中止',
};

export interface LoopPassRecord {
	pass: number;
	blocking: boolean;
	counts: PriorityCounts;
	basis: BlockingBasis;
	/** 该轮判为阻塞的条目行原文 */
	blockingLines: string[];
}

export interface LoopReportData {
	profileId: string;
	mode: LoopFixingMode;
	outcome: LoopOutcome;
	passesUsed: number;
	maxPasses: number;
	passes: LoopPassRecord[];
	/** 最后一次审查读到的未修复阻塞条目（原文） */
	remaining: string[];
	/** 目标降级的记录，形如 `pass 2: staged → uncommitted`（ADR-0106） */
	targetDegrades: string[];
	/** 各轮审查旁支的 label，供 `/tree` 定位 */
	branchLabels: string[];
	/**
	 * 本次循环采用的阻塞等级（默认 P0/P1，可经策略层调整）。
	 *
	 * **必须可选**：报告是已落盘的会话 entry，`/resume` 旧会话里的同类型条目没有这个字段。
	 * 声明成必填会让 `levelsOf()` 的兜底在类型上成为「不可达分支」，日后容易被当成冗余删掉。
	 */
	blockingLevels?: string[];
	failureDetail?: string;
	/** 同一次循环（含恢复）的标识；旧报告缺省 */
	runId?: string;
	/** 成功恢复进入循环的次数；旧报告缺省视为 0 */
	resumedCount?: number;
	/** 该次收尾时是否留下了有效恢复点（旧报告缺省视为否） */
	resumable?: boolean;
}

/** 展开态最多渲染多少行（超出折叠，避免长报告淹没会话） */
export const MAX_DETAIL_LINES = 40;

function lastPass(data: LoopReportData): LoopPassRecord | undefined {
	return data.passes[data.passes.length - 1];
}

/**
 * 报告里记录的阻塞等级。
 *
 * 读侧带默认值：`blockingLevels` 是后加的字段，而报告是**已落盘的会话 entry**——
 * 旧会话（`/resume`、`/reload`）里的同类型条目没有这个字段，直接取值会让 renderer 抛错
 *（摘要行在收起态也渲染，所以这一处不能靠“只有展开才用到”）。
 */
function levelsOf(data: LoopReportData): readonly string[] {
	return data.blockingLevels ?? DEFAULT_BLOCKING_LEVELS;
}

/**
 * 摘要里的计数段：按报告记录的 `blockingLevels` 求和（不是写死的 P0/P1）——等级可配后，
 * 只报 P0/P1 会让「只剩 P2 在拦」的那一轮读成「阻塞 0」。
 *
 * 靠 verdict 词阻塞的那一轮没有生效等级的 `[Pn]` 行，计数恒为 0：此时写「阻塞 0」与
 * outcome=未收敛自相矛盾。这里也走 `tallyBlocking()`——与 `loopStatusText`、pass 通知**同一个判据**，
 * 只换措辞（报告是给人事后回看的，故写成「阻塞：verdict 判定」）。
 */
function summaryCounts(data: LoopReportData): string {
	const last = lastPass(data);
	const counts = last?.counts;
	if (!counts) return '';
	const tally = tallyBlocking(counts, levelsOf(data), last?.basis);
	if (tally.verdictOnly && last?.blocking) return ' · 阻塞：verdict 判定';
	return ` · 阻塞 ${tally.blocked}（${tally.breakdown}）`;
}

/**
 * 摘要里的「剩余」段。
 *
 * 未收敛却写「剩余 0」同样自相矛盾（verdict 判定没有可引用的 `[Pn]` 行）：那一档不写这一段，
 * 由明细行的「剩余条目：无逐字条目（最后一轮依据 verdict 判定为阻塞）」解释发生了什么。
 */
function summaryRemaining(data: LoopReportData): string {
	if (data.outcome === 'not-converged' && data.remaining.length === 0) return '';
	return ` · 剩余 ${data.remaining.length}`;
}

/**
 * 摘要的三个宽度档（从宽到窄）。结论词（收敛/未收敛/失败/已中止）固定在**行首第二位**：
 * 窄屏下丢的是计数与轮次，不是结论——这是本报告唯一不能丢的信息。
 */
export function summaryVariants(data: LoopReportData): string[] {
	const rounds = `${data.passesUsed}/${data.maxPasses} 轮`;
	const outcome = OUTCOME_LABELS[data.outcome];
	const counts = summaryCounts(data);
	return [
		`review · ${rounds} · ${outcome}${counts}${summaryRemaining(data)}`,
		`review · ${rounds} · ${outcome}`,
		`review · ${outcome}`,
	];
}

/** 取第一个放得下的摘要档；都放不下时返回最窄档（交给 renderer 的 truncateToWidth 兜底） */
export function summaryForWidth(data: LoopReportData, width: number): string {
	const variants = summaryVariants(data);
	for (const variant of variants) {
		if (visibleWidth(variant) <= width) return variant;
	}
	return variants[variants.length - 1];
}

/** 展开态的明细行（纯文本，未着色；测试与渲染共用） */
export function reportDetailLines(data: LoopReportData): string[] {
	const lines: string[] = [];

	for (const record of data.passes) {
		const head = record.blocking ? '阻塞' : '无阻塞';
		// 四个等级全列：明细是事后唯一能看到「哪一级在拦」的地方，不能只显示默认的 P0/P1
		lines.push(
			`pass ${record.pass} · ${head} · P0×${record.counts.P0} P1×${record.counts.P1} P2×${record.counts.P2} P3×${record.counts.P3} · 依据 ${record.basis}`,
		);
		for (const line of record.blockingLines.slice(0, 3)) lines.push(`  ${line}`);
		if (record.blockingLines.length > 3) {
			lines.push(`  …另有 ${record.blockingLines.length - 3} 条`);
		}
	}

	if (data.remaining.length > 0) {
		lines.push('剩余条目：');
		for (const line of data.remaining.slice(0, 5)) lines.push(`  ${line}`);
		if (data.remaining.length > 5) lines.push(`  …另有 ${data.remaining.length - 5} 条`);
	} else if (data.outcome === 'not-converged' && lastPass(data)?.blocking) {
		// 靠 verdict 词阻塞的那一轮没有标签行可引用：宁可说「无逐字条目」并给依据，
		// 也不能让读者从「剩余 0」推出「没问题」。
		lines.push(`剩余条目：无逐字条目（最后一轮依据 ${lastPass(data)?.basis} 判定为阻塞）`);
	}

	if (data.branchLabels.length > 0) {
		lines.push(`审查旁支：${data.branchLabels.join('、')}（/tree 定位）`);
	}

	lines.push(`收敛判定等级：${levelsOf(data).join('/')}`);

	if (data.targetDegrades.length > 0) {
		lines.push(`目标降级：${data.targetDegrades.join('；')}`);
	}

	if (data.failureDetail) lines.push(`原因：${data.failureDetail}`);

	if (data.resumedCount && data.resumedCount > 0) {
		lines.push(`已恢复：${data.resumedCount} 次`);
	}

	if (data.resumable) {
		lines.push('可恢复：输入 /review resume 继续');
	}

	if (lines.length > MAX_DETAIL_LINES) {
		const kept = lines.slice(0, MAX_DETAIL_LINES - 1);
		return [...kept, `…另有 ${lines.length - kept.length} 行（完整内容见 /tree 的审查报告）`];
	}
	return lines;
}

function outcomeColor(outcome: LoopOutcome): string {
	if (outcome === 'converged') return 'success';
	if (outcome === 'infra-error') return 'error';
	return 'warning';
}

export interface ReportTheme {
	fg(color: string, text: string): string;
}

/** 报告卡片（纯横线边框 + 每行 truncateToWidth 兜底，ADR-0084） */
export class LoopReportCard implements Component {
	constructor(
		private readonly theme: ReportTheme,
		private readonly data: LoopReportData,
		private readonly expanded: boolean,
	) {}

	render(width: number): string[] {
		const t = this.theme;
		const indent = '  ';
		const out: string[] = [truncateToWidth(topBorder('── review ', width), width)];

		const summary = summaryForWidth(this.data, Math.max(4, width - indent.length * 2));
		out.push(truncateToWidth(indent + t.fg(outcomeColor(this.data.outcome), summary), width));

		if (this.expanded) {
			for (const line of reportDetailLines(this.data)) {
				out.push(truncateToWidth(indent + t.fg('dim', line), width));
			}
		}

		out.push(truncateToWidth(bottomBorder(width), width));
		return out;
	}

	invalidate(): void {}
}

/** 注册 entry renderer（扩展工厂里调用一次） */
export function registerLoopReportRenderer(pi: ExtensionAPI): void {
	const renderer: EntryRenderer<LoopReportData> = (entry, options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		return new LoopReportCard(theme, data, options.expanded);
	};
	pi.registerEntryRenderer(LOOP_REPORT_ENTRY_TYPE, renderer);
}

/** 追加报告（custom entry，不参与 LLM 上下文） */
export function appendLoopReport(pi: ExtensionAPI, data: LoopReportData): void {
	pi.appendEntry(LOOP_REPORT_ENTRY_TYPE, data);
}
