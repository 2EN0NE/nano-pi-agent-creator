/**
 * 渲染用的视图模型（ADR-0152 D3/D5）。
 *
 * 文本报告（`/subpath` 无 TUI 时的回退）与面板共用这一份聚合结果：两处各自读 `Registry`
 * 就会长出两套「已发/未发」「跳过/落空」的判定，最终必然不一致。
 */

import { sentKey } from './injection.js';
import { projectPath } from './path.js';
import type { Instruction, Registry, StaleReason } from './registry.js';
import type { MissedRule } from './rules.js';

export interface FileRow {
	/** cwd 相对路径 */
	displayPath: string;
	mtimeMs: number;
	size: number;
	/** 是否已随某条工具结果发出（祖先段恒为 false，它不走工具结果） */
	sent: boolean;
	/** 读不出但保留旧正文的原因码（ADR-0152 D5） */
	stale?: StaleReason;
}

export interface SkillRow {
	name: string;
	displayPath: string;
	sent: boolean;
}

/** 两段的落空规则（ADR-0152 D4）：配了但从未命中，必须可见。 */
export interface MissedRules {
	ancestor: MissedRule[];
	descendant: MissedRule[];
}

export interface ViewModel {
	enabled: boolean;
	counts: { instructions: number; skills: number; files: number };
	instructions: FileRow[];
	skills: SkillRow[];
	/** 已登记但尚未发出的上下文文件数 */
	pending: number;
	misses: MissedRules;
}

export interface ViewModelInput {
	registry: Registry;
	sent: ReadonlySet<string>;
	enabled: boolean;
	misses?: MissedRules;
}

const instructionSorted = (registry: Registry): Instruction[] =>
	[...registry.instructions.values()].sort((a, b) =>
		projectPath(registry.root, a.path).localeCompare(projectPath(registry.root, b.path)),
	);

export function buildViewModel(input: ViewModelInput): ViewModel {
	const { registry, sent, enabled } = input;
	const instructions: FileRow[] = instructionSorted(registry).map((instruction) => ({
		displayPath: projectPath(registry.root, instruction.path),
		mtimeMs: instruction.mtimeMs,
		size: instruction.size,
		sent: sent.has(sentKey(instruction.path, instruction.mtimeMs, instruction.size)),
		...(instruction.stale ? { stale: instruction.stale } : {}),
	}));

	const skills: SkillRow[] = [...registry.skills.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.flatMap(([, list]) =>
			list.map((skill) => ({
				name: skill.name,
				displayPath: projectPath(registry.root, skill.filePath),
				sent: sent.has(sentKey(skill.filePath, skill.mtimeMs, skill.size)),
			})),
		);

	const { files } = registry.counts();
	return {
		enabled,
		counts: { instructions: instructions.length, skills: skills.length, files },
		instructions,
		skills,
		pending: instructions.filter((row) => !row.sent).length,
		misses: input.misses ?? { ancestor: [], descendant: [] },
	};
}
