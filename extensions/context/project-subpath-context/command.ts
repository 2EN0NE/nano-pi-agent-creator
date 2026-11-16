/**
 * `/subpath` 命令：ADR-0115 D5 的可观测面。
 *
 * 这是「不埋点」的补偿——回答两件人真正关心的事：**从哪些子目录取了上下文**、
 * **哪些还没进模型**（未发 = 已登记但尚未随任何工具结果发出，通常是刚发现）。
 */

import { sentKey } from './injection.js';
import { projectPath } from './path.js';
import type { Registry } from './registry.js';

export interface RegistryReportInput {
	registry: Registry;
	sent: ReadonlySet<string>;
	enabled: boolean;
}

const ISO = (mtimeMs: number) => new Date(mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** 纯函数，便于单测；调用方负责把结果交给 UI。 */
export function formatRegistryReport(input: RegistryReportInput): string {
	const { registry, sent, enabled } = input;
	const header = `project-subpath-context: ${enabled ? '已启用' : '已关闭'}`;
	const { instructions, skills } = registry.counts();

	if (instructions === 0 && skills === 0) {
		return `${header}\n当前无子路径上下文`;
	}

	const lines: string[] = [header];
	const files = [...registry.instructions.values()]
		.sort((a, b) =>
			projectPath(registry.root, a.path).localeCompare(projectPath(registry.root, b.path)),
		)
		.map((instruction) => {
			const isSent = sent.has(
				sentKey(instruction.path, instruction.mtimeMs, instruction.size),
			);
			return `  ${projectPath(registry.root, instruction.path)}  ${ISO(instruction.mtimeMs)}  ${instruction.size}B  ${isSent ? '已发' : '未发'}`;
		});
	if (files.length > 0) lines.push(`上下文文件（${files.length}）：`, ...files);

	const skillLines = [...registry.skills.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.flatMap(([, list]) =>
			list.map((skill) => {
				const isSent = sent.has(sentKey(skill.filePath, skill.mtimeMs, skill.size));
				return `  ${skill.name}  ${projectPath(registry.root, skill.filePath)}  ${isSent ? '已发' : '未发'}`;
			}),
		);
	if (skillLines.length > 0) lines.push(`后代技能（${skillLines.length}）：`, ...skillLines);

	const pending = files.filter((line) => line.endsWith('未发')).length;
	lines.push('', `已访问文件数：${registry.visitedFiles.size}`, `未发出的上下文文件：${pending}`);
	return lines.join('\n');
}

/** `on` / `off` / 其它（查询）。 */
export type SubpathAction = 'on' | 'off' | 'status';

export function parseAction(args: string): SubpathAction {
	const word = args.trim().toLowerCase();
	if (word === 'on' || word === 'enable') return 'on';
	if (word === 'off' || word === 'disable') return 'off';
	return 'status';
}
