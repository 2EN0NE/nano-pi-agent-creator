/**
 * doc-review / report — 报告作为 custom entry 渲染进会话（ADR-0082）
 *
 * 为什么不是模型最后一条回复：分块模式下发现散在 N 轮里，数字（审了几块、几项 P0）
 * 由模型转述必然漂移。`pi.appendEntry` + `registerEntryRenderer` 的 custom entry
 * **不参与 LLM 上下文**，所以报告再长也不烧 token、不污染后续对话。
 */

import type { EntryRenderer, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { bottomBorder, topBorder } from '@zenone/pi-tui-helpers';
import type { DimensionRating, Finding, PlusPoint, Priority, Chunk } from './types.js';

export const REPORT_ENTRY_TYPE = 'doc-review-report';

/** 报告卡片最多渲染多少行（超出折叠，避免长报告淹没会话） */
export const MAX_REPORT_LINES = 60;

export interface ReportCoverage {
	done: number;
	total: number;
	chunks: Chunk[];
}

export interface ReportData {
	typeLabel: string;
	path: string;
	sourcePath?: string;
	/** 是否真的做了忠实度抽查（无参照源时为 false） */
	sourceChecked: boolean;
	/** 代码统计的原文位置引用数（不采信模型自述） */
	sampled: number;
	mode: 'review-only' | 'loop';
	passes: number;
	coverage: ReportCoverage;
	verdict: 'blocking' | 'clean';
	counts: Record<Priority, number>;
	blocking: Finding[];
	nonBlocking: Finding[];
	unlocated: Finding[];
	plus: PlusPoint[];
	ratings: DimensionRating[];
	/** 跨块备注 + 降级说明 */
	notes: string[];
	/** 每轮改动清单（循环模式） */
	changes: string[];
}

export interface ReportTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

function formatFinding(finding: Finding): string {
	const where = finding.line === undefined ? 'L?' : `L${finding.line}`;
	const anchor = finding.anchor ? ` ${finding.anchor}` : '';
	const suggestion = finding.suggestion ? ` · ${finding.suggestion}` : '';
	return `[${finding.priority}] ${where}${anchor} · ${finding.problem}${suggestion}`;
}

/** 报告行（纯文本，未着色；测试与渲染共用） */
export function reportLines(data: ReportData): string[] {
	const lines: string[] = [];
	const verdict =
		data.verdict === 'clean'
			? `无阻塞（P0 ×0，P1 ×0）`
			: `阻塞（P0 ×${data.counts.P0}，P1 ×${data.counts.P1}）`;

	lines.push(`类型：${data.typeLabel} · 模式：${data.mode === 'loop' ? '循环修复' : '只审不改'}`);
	lines.push(`文稿：${data.path}`);
	if (data.sourcePath) lines.push(`参照源：${data.sourcePath}（抽查 ${data.sampled} 处）`);
	else lines.push('参照源：无（未校验忠实度）');
	lines.push(`覆盖：${data.coverage.done}/${data.coverage.total} 块 · 轮次 ${data.passes}`);
	lines.push(`结论：${verdict}`);

	if (data.blocking.length > 0) {
		lines.push('');
		lines.push('阻塞发现：');
		for (const finding of data.blocking) lines.push(`- ${formatFinding(finding)}`);
	}

	if (data.nonBlocking.length > 0) {
		lines.push('');
		lines.push('非阻塞发现：');
		for (const finding of data.nonBlocking) lines.push(`- ${formatFinding(finding)}`);
	}

	if (data.plus.length > 0) {
		lines.push('');
		lines.push('加分项：');
		for (const point of data.plus) {
			const where = point.line === undefined ? '' : `L${point.line} · `;
			lines.push(`- [+] ${where}${point.text}`);
		}
	}

	if (data.ratings.length > 0) {
		lines.push('');
		lines.push('维度评级：');
		for (const rating of data.ratings) {
			lines.push(
				`- ${rating.dimension}：${rating.level}${rating.note ? ` · ${rating.note}` : ''}`,
			);
		}
	}

	if (data.unlocated.length > 0) {
		lines.push('');
		lines.push(`未定位发现（不计入阻塞，共 ${data.unlocated.length} 条）：`);
		for (const finding of data.unlocated.slice(0, 5)) lines.push(`- ${formatFinding(finding)}`);
		if (data.unlocated.length > 5) lines.push(`- …另有 ${data.unlocated.length - 5} 条`);
	}

	if (data.changes.length > 0) {
		lines.push('');
		lines.push('改动轨迹：');
		for (const change of data.changes.slice(0, 12)) lines.push(`- ${change}`);
		if (data.changes.length > 12) lines.push(`- …另有 ${data.changes.length - 12} 条`);
	}

	if (data.notes.length > 0) {
		lines.push('');
		lines.push('备注：');
		for (const note of data.notes.slice(0, 6)) lines.push(`- ${note}`);
	}

	return lines;
}

/** 报告卡片组件（纯横线边框 + 每行 truncateToWidth 兜底，ADR-0084） */
export class ReportCard implements Component {
	constructor(
		private readonly theme: ReportTheme,
		private readonly data: ReportData,
	) {}

	render(width: number): string[] {
		const t = this.theme;
		const title = `── doc-review 报告：${this.data.typeLabel} `;
		const body = reportLines(this.data);
		const out: string[] = [truncateToWidth(topBorder(title, width), width)];

		const budget = Math.max(4, MAX_REPORT_LINES - 2);
		const shown = body.slice(0, budget);
		for (const line of shown) {
			const indent = line.startsWith('- ') ? '  ' : '  ';
			out.push(truncateToWidth(indent + t.fg('text', line), width));
		}
		if (body.length > shown.length) {
			out.push(
				truncateToWidth(
					t.fg('dim', `  …另有 ${body.length - shown.length} 行已省略`),
					width,
				),
			);
		}
		out.push(truncateToWidth(bottomBorder(width), width));
		return out.map((line) =>
			visibleWidth(line) > width ? truncateToWidth(line, width) : line,
		);
	}

	invalidate(): void {}
}

/** 注册 entry renderer（在扩展工厂里调用一次） */
export function registerReportRenderer(pi: ExtensionAPI): void {
	const renderer: EntryRenderer<ReportData> = (entry, _options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		return new ReportCard(theme, data);
	};
	pi.registerEntryRenderer(REPORT_ENTRY_TYPE, renderer);
}

/** 追加报告（custom entry，不进 LLM 上下文） */
export function appendReport(pi: ExtensionAPI, data: ReportData): void {
	pi.appendEntry(REPORT_ENTRY_TYPE, data);
}

/** 代码统计：条目里出现的原文位置引用数（用于「已抽查 N 处」，不采信模型自述） */
export function countSourceRefs(findings: Finding[], plus: PlusPoint[]): number {
	const refs = new Set<string>();
	const scan = (text: string): void => {
		for (const match of text.matchAll(/\[src\]\s*([^\s·,，)]+)/g)) refs.add(match[1]);
		for (const match of text.matchAll(/核对\s*([^\s·,，)]+)/g)) refs.add(match[1]);
	};
	for (const finding of findings) {
		scan(finding.raw);
		if (finding.suggestion) scan(finding.suggestion);
	}
	for (const point of plus) scan(point.raw);
	return refs.size;
}
