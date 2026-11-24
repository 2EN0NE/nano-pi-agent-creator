/**
 * 包拼接（ADR-0129 D1 / D2）。
 *
 * 顺序固定：模型层 → 任务层（可选）→ default（仅当两者皆缺）。
 * 超预算**不截断**（截掉的可能是关键规则）——按「内容坏了」返回失败。
 */

import { join } from 'node:path';
import { guidanceRoot } from './paths.js';
import { nodeMappingIO, type Mapping, type MappingIO } from './mapping.js';
import {
	BUDGET,
	packMarker,
	type AssemblyDecision,
	type FailureClass,
	type ResolvedPack,
} from './types.js';

export type PackResult =
	| { ok: true; pack: ResolvedPack }
	| { ok: false; failure: { kind: FailureClass; detail: string } };

/** 决策里的 packId 约定：`model/<family>` | `default` | `task/<name>` */
export function modelPackId(family: string): string {
	return `model/${family}`;
}

export const DEFAULT_PACK_ID = 'default';

export function assemblePack(input: {
	repoRoot: string;
	mapping: Mapping;
	decision: AssemblyDecision;
	/** 任务层（仅实验臂会传） */
	task?: string | null;
	io?: MappingIO;
}): PackResult {
	const io = input.io ?? nodeMappingIO;
	const root = guidanceRoot(input.repoRoot);
	const files: string[] = [];
	const parts: string[] = [];

	const read = (rel: string): string | null => io.readFile(join(root, rel));

	// 1) 模型层（packId = model/<family> 时才有）
	const family = input.decision.packId.startsWith('model/')
		? input.decision.packId.slice('model/'.length)
		: null;
	let modelRel = family ? input.mapping.models[family] : undefined;
	if (family && !modelRel) {
		// 决策说 model/<family>，但映射里没有：退到 default（判不出来 → 回落，不是内容坏了）
		modelRel = undefined;
	}
	if (modelRel) {
		const text = read(modelRel);
		if (text === null) {
			return {
				ok: false,
				failure: { kind: 'dangling-ref', detail: `模型层文件缺失：${modelRel}` },
			};
		}
		if (Buffer.byteLength(text, 'utf8') > BUDGET.modelLayer) {
			return {
				ok: false,
				failure: {
					kind: 'over-budget',
					detail: `模型层超过 ${BUDGET.modelLayer} 字节：${modelRel}`,
				},
			};
		}
		files.push(modelRel);
		parts.push(text.trimEnd());
	}

	// 2) 任务层（实验臂）
	if (input.task && input.mapping.tasks[input.task]) {
		const rel = input.mapping.tasks[input.task];
		const text = read(rel);
		if (text === null) {
			return {
				ok: false,
				failure: { kind: 'dangling-ref', detail: `任务层文件缺失：${rel}` },
			};
		}
		if (Buffer.byteLength(text, 'utf8') > BUDGET.taskLayer) {
			return {
				ok: false,
				failure: {
					kind: 'over-budget',
					detail: `任务层超过 ${BUDGET.taskLayer} 字节：${rel}`,
				},
			};
		}
		files.push(rel);
		parts.push(text.trimEnd());
	}

	// 3) default（仅当上面都没装到东西）
	let packId = input.decision.packId;
	if (parts.length === 0) {
		if (!input.mapping.default) {
			return {
				ok: false,
				failure: { kind: 'no-mapping', detail: '既无模型层也无 default 包' },
			};
		}
		const text = read(input.mapping.default);
		if (text === null) {
			return {
				ok: false,
				failure: {
					kind: 'dangling-ref',
					detail: `default 文件缺失：${input.mapping.default}`,
				},
			};
		}
		if (Buffer.byteLength(text, 'utf8') > BUDGET.modelLayer) {
			return {
				ok: false,
				failure: { kind: 'over-budget', detail: `default 超过 ${BUDGET.modelLayer} 字节` },
			};
		}
		files.push(input.mapping.default);
		parts.push(text.trimEnd());
		packId = DEFAULT_PACK_ID;
	}

	const body = parts.join('\n\n');
	const content = `${packMarker(packId)}\n${body}`;
	const chars = Buffer.byteLength(content, 'utf8');
	if (chars > BUDGET.total) {
		return {
			ok: false,
			failure: { kind: 'over-budget', detail: `拼接后 ${chars} 字节超过 ${BUDGET.total}` },
		};
	}

	return {
		ok: true,
		pack: {
			packId,
			label: family ? `${family} 指导` : packId === DEFAULT_PACK_ID ? '默认指导' : packId,
			content,
			chars,
			files,
		},
	};
}
