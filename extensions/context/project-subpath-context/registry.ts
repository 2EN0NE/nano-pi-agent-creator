import type { MissedRule } from './rules.js';

/**
 * 一条已加载的后代上下文文件。
 *
 * `mtimeMs + size` 构成“版本”，既是重发判据（`已发集合` 的键）也是重读判据。
 */

export interface Instruction {
	/** 归一后的绝对路径 */
	path: string;
	/** 该文件作用的目录（绝对路径） */
	directory: string;
	/** 归一后的正文（BOM 去掉、CRLF → LF） */
	content: string;
	mtimeMs: number;
	size: number;
	/** 命中的规则序号（决定同目录内的拼接顺序；缺省视作 0） */
	ruleIndex?: number;
	/** 读不出但保留了旧正文（ADR-0152 D5）；正常态不带此字段 */
	stale?: StaleReason;
}

/** 读不出的固定原因码（ADR-0152 D5）：只落码，不落路径与正文。 */
export type StaleReason = 'too-large' | 'invalid-utf8' | 'unreadable';

/**
 * 后代技能的最小投影。
 *
 * 只保留注入所需的项，避免把 pi 的 `Skill` 全量结构拖进 registry（其中含诊断信息）。
 */
export interface LazySkill {
	name: string;
	description: string;
	/** 绝对路径的 SKILL.md（`sent` 的键要与指令同构，故存绝对路径） */
	filePath: string;
	/** 技能版本：SKILL.md 的 mtime + size，与指令同一判据（改过就重发） */
	mtimeMs: number;
	size: number;
}

export interface Discovery {
	root: string;
	file: string;
	directories: string[];
	instructions: Instruction[];
	skills: Map<string, LazySkill[]>;
	/** 本次读不出的文件（绝对路径 → 原因码）；缺省 = 没有读不出项 */
	stale?: Map<string, StaleReason>;
	/** 本次一条都没命中的规则；缺省 = 没有落空 */
	misses?: MissedRule[];
}

/**
 * 按访问累积的注册表（仅内存态，ADR-0115 D1/D2）。
 *
 * `apply()` 的语义是“用本次发现覆盖这些目录”：某目录这次没发现到文件时，
 * 它之前记录的指令会被移除——文件被删掉后不该继续留在上下文里。
 */
export class Registry {
	instructions = new Map<string, Instruction>();
	skills = new Map<string, LazySkill[]>();
	visitedFiles = new Set<string>();
	root = '';

	apply(discovery: Discovery): void {
		this.root = discovery.root;
		const directories = new Set(discovery.directories);
		// 先把这些目录的旧条目摘出来：读不出的条目要用旧正文回填（ADR-0152 D5）。
		const previous = new Map<string, Instruction>();
		for (const [path, instruction] of this.instructions) {
			if (!directories.has(instruction.directory)) continue;
			previous.set(path, instruction);
			this.instructions.delete(path);
		}
		for (const directory of directories) this.skills.delete(directory);
		for (const [directory, skills] of discovery.skills) this.skills.set(directory, skills);
		for (const instruction of discovery.instructions) {
			this.instructions.set(instruction.path, instruction);
		}
		// 只有在“曾经读到过”时保留：首次就失败不该产生幽灵条目。
		for (const [path, reason] of discovery.stale ?? []) {
			const kept = previous.get(path);
			if (kept) this.instructions.set(path, { ...kept, stale: reason });
		}
		this.visitedFiles.add(discovery.file);
	}

	/** 状态栏与 `/subpath` 用的规模指标。 */
	counts(): { instructions: number; skills: number; files: number } {
		let skills = 0;
		for (const list of this.skills.values()) skills += list.length;
		return {
			instructions: this.instructions.size,
			skills,
			files: this.visitedFiles.size,
		};
	}
}
