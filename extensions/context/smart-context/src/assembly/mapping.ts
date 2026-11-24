/**
 * `mapping.json` 的解析与校验（ADR-0129 D1 / D3）。
 *
 * 单一真相：绑定、label、预算、default 都在 mapping 里；正文是纯 markdown，
 * 不带头部元数据。三条可机检约束在这里实现，供运行期与表驱动测试共用：
 *   ① 引用的文件必须存在（`dangling-ref`）
 *   ② 目录里的 `.md` 不得是孤儿（未被任何映射引用）
 *   ③ 同一文件不得同时被模型层与任务层引用（重复装载）
 * 另加预算检查（`over-budget`，ADR-0129 D2）。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { BUDGET, type FailureClass } from './types.js';
import { guidanceRoot } from './paths.js';

export interface Mapping {
	/** 兜底包（必需，ADR-0129 D1） */
	default: string;
	models: Record<string, string>;
	tasks: Record<string, string>;
	warmup: Record<string, string>;
}

export interface MappingFinding {
	kind: FailureClass | 'orphan';
	detail: string;
}

export interface LoadMappingResult {
	mapping: Mapping | null;
	/** 阻塞性发现（存在任一即不可用于装配） */
	findings: MappingFinding[];
}

const EMPTY: Mapping = { default: '', models: {}, tasks: {}, warmup: {} };

function asStringRecord(v: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!v || typeof v !== 'object') return out;
	for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
		if (typeof val === 'string' && val.trim()) out[k] = val.trim();
	}
	return out;
}

/** 解析原始 JSON（形状错误不抛：转成 findings，装配侧按内容坏了处理） */
export function parseMapping(raw: unknown): LoadMappingResult {
	const findings: MappingFinding[] = [];
	if (!raw || typeof raw !== 'object') {
		return {
			mapping: EMPTY,
			findings: [...findings, { kind: 'no-mapping', detail: 'mapping 不是对象' }],
		};
	}
	const obj = raw as Record<string, unknown>;
	const mapping: Mapping = {
		default: typeof obj.default === 'string' ? obj.default.trim() : '',
		models: asStringRecord(obj.models),
		tasks: asStringRecord(obj.tasks),
		warmup: asStringRecord(obj.warmup),
	};
	if (!mapping.default) {
		findings.push({ kind: 'no-mapping', detail: 'mapping 缺 default' });
	}
	return { mapping, findings };
}

export interface MappingIO {
	readFile(absPath: string): string | null;
	listMarkdown(dirAbsPath: string): string[];
}

export const nodeMappingIO: MappingIO = {
	readFile(absPath) {
		try {
			return readFileSync(absPath, 'utf8');
		} catch {
			return null;
		}
	},
	listMarkdown(dirAbsPath) {
		try {
			const out: string[] = [];
			const walk = (dir: string): void => {
				for (const ent of readdirSync(dir, { withFileTypes: true })) {
					const full = join(dir, ent.name);
					if (ent.isDirectory()) walk(full);
					else if (ent.name.endsWith('.md')) out.push(full);
				}
			};
			if (statSync(dirAbsPath).isDirectory()) walk(dirAbsPath);
			return out;
		} catch {
			return [];
		}
	},
};

/**
 * 校验一份 mapping：存在性 / 孤儿 / 重复装载 / 预算。
 *
 * 预算超限属「内容坏了」——装了半个包比不装更危险（ADR-0128 D4）。
 */
export function validateMapping(
	mapping: Mapping,
	repoRoot: string,
	io: MappingIO = nodeMappingIO,
): MappingFinding[] {
	const findings: MappingFinding[] = [];
	const root = guidanceRoot(repoRoot);
	const referenced = new Map<string, string[]>();

	const buckets: Array<[string, Record<string, string>, number]> = [
		['models', mapping.models, BUDGET.modelLayer],
		['tasks', mapping.tasks, BUDGET.taskLayer],
		['warmup', mapping.warmup, BUDGET.warmup],
	];

	for (const [bucket, refs, budget] of buckets) {
		for (const [key, rel] of Object.entries(refs)) {
			referenced.set(rel, [...(referenced.get(rel) ?? []), bucket]);
			const text = io.readFile(join(root, rel));
			if (text === null) {
				findings.push({ kind: 'dangling-ref', detail: `${bucket}.${key} → ${rel} 不存在` });
				continue;
			}
			if (Buffer.byteLength(text, 'utf8') > budget) {
				findings.push({
					kind: 'over-budget',
					detail: `${bucket}.${key} → ${rel} 超过 ${budget} 字节`,
				});
			}
		}
	}

	if (mapping.default) {
		// default 也是被引用的文件：登记进 referenced，否则它会把自己的文件误判成孤儿
		referenced.set(mapping.default, [...(referenced.get(mapping.default) ?? []), 'default']);
		const text = io.readFile(join(root, mapping.default));
		if (text === null) {
			findings.push({ kind: 'dangling-ref', detail: `default → ${mapping.default} 不存在` });
		} else if (Buffer.byteLength(text, 'utf8') > BUDGET.modelLayer) {
			findings.push({
				kind: 'over-budget',
				detail: `default → ${mapping.default} 超过 ${BUDGET.modelLayer} 字节`,
			});
		}
	}

	for (const [rel, bucketsOf] of referenced) {
		if (new Set(bucketsOf).size > 1) {
			findings.push({
				kind: 'dangling-ref',
				detail: `${rel} 被重复装载：${bucketsOf.join(' + ')}`,
			});
		}
	}

	const known = new Set(referenced.keys());
	for (const abs of io.listMarkdown(root)) {
		const rel = relative(root, abs).split('\\').join('/');
		if (!known.has(rel)) {
			findings.push({ kind: 'orphan', detail: `${rel} 未被任何映射引用` });
		}
	}

	return findings;
}

export function loadMapping(repoRoot: string, io: MappingIO = nodeMappingIO): LoadMappingResult {
	const raw = io.readFile(join(guidanceRoot(repoRoot), 'mapping.json'));
	if (raw === null) {
		return {
			mapping: null,
			findings: [{ kind: 'no-mapping', detail: 'docs/model-guidance/mapping.json 不存在' }],
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		return {
			mapping: null,
			findings: [{ kind: 'no-mapping', detail: `mapping.json 解析失败：${String(err)}` }],
		};
	}
	const { mapping, findings } = parseMapping(parsed);
	// 有 findings 也照原样交回：哪类 finding 才算阻塞（`dangling-ref` vs `orphan`）
	// 由 `runtime.resolve` 决定，这里不替它下结论。
	const all = [...findings, ...(mapping ? validateMapping(mapping, repoRoot, io) : [])];
	return { mapping, findings: all };
}
