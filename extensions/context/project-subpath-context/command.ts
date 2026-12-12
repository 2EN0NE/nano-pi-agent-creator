/**
 * `/subpath` 命令：ADR-0115 D5 的可观测面。
 *
 * 这是「不埋点」的补偿——回答两件人真正关心的事：**从哪些子目录取了上下文**、
 * **哪些还没进模型**（未发 = 已登记但尚未随任何工具结果发出，通常是刚发现）。
 *
 * 文本渲染走 `view.ts` 的共享视图模型：面板（ADR-0152 D6）必须与这里显示同一份数据，
 * 否则「面板说已发、命令说未发」这类不一致无法自证。
 */

import { buildViewModel } from './view.js';
import type { MissedRules } from './view.js';
import type { Registry } from './registry.js';

export interface RegistryReportInput {
	registry: Registry;
	sent: ReadonlySet<string>;
	enabled: boolean;
	misses?: MissedRules;
}

const ISO = (mtimeMs: number) => new Date(mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** 纯函数，便于单测；调用方负责把结果交给 UI。 */
export function formatRegistryReport(input: RegistryReportInput): string {
	const view = buildViewModel(input);
	const header = `project-subpath-context: ${view.enabled ? '已启用' : '已关闭'}`;

	const missed = [...view.misses.ancestor, ...view.misses.descendant];
	if (view.counts.instructions === 0 && view.counts.skills === 0 && missed.length === 0) {
		return `${header}\n当前无子路径上下文`;
	}

	const lines: string[] = [header];
	if (view.instructions.length > 0) {
		lines.push(
			`上下文文件（${view.instructions.length}）：`,
			...view.instructions.map(
				(row) =>
					`  ${row.displayPath}  ${ISO(row.mtimeMs)}  ${row.size}B  ${row.sent ? '已发' : '未发'}${row.stale ? `  stale [${row.stale}]` : ''}`,
			),
		);
	}
	if (view.skills.length > 0) {
		lines.push(
			`后代技能（${view.skills.length}）：`,
			...view.skills.map(
				(row) => `  ${row.name}  ${row.displayPath}  ${row.sent ? '已发' : '未发'}`,
			),
		);
	}

	if (view.misses.descendant.length > 0) {
		lines.push(
			'落空规则（后代段，配了但从未命中）：',
			...view.misses.descendant.map(
				(miss) => `  ${miss.pattern}  扫描 ${miss.scanned} 个目录`,
			),
		);
	}
	if (view.misses.ancestor.length > 0) {
		lines.push(
			'落空规则（祖先段，配了但从未命中）：',
			...view.misses.ancestor.map((miss) => `  ${miss.pattern}  扫描 ${miss.scanned} 个目录`),
		);
	}

	lines.push('', `已访问文件数：${view.counts.files}`, `未发出的上下文文件：${view.pending}`);
	return lines.join('\n');
}

/** `on` / `off` / `reload` / 其它（查询）。 */
export type SubpathAction = 'on' | 'off' | 'reload' | 'status';

export function parseAction(args: string): SubpathAction {
	const word = args.trim().toLowerCase();
	if (word === 'on' || word === 'enable') return 'on';
	if (word === 'off' || word === 'disable') return 'off';
	if (word === 'reload' || word === 'rescan') return 'reload';
	return 'status';
}
