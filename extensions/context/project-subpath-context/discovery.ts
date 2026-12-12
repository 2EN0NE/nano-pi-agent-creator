/**
 * 发现：把一次工具访问解析成“该路径目录链上有哪些上下文文件与后代技能”。
 *
 * 所有跳过都不抛异常——工具操作不能因为上下文发现失败而失败。跳过的原因
 * 只落固定码（`too-large` / `invalid-utf8` / `not-a-file` / `unreadable`），
 * 绝不含路径、正文或原始异常（上游安全口径，ADR-0115 D5）。
 */

import { realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent';
import { ancestorDirectories, isWithin, resolveTarget } from './path.js';
import { readTextFile } from './reader.js';
import { DEFAULT_DESCENDANT_RULES, resolveCandidates } from './rules.js';
import type { MissedRule } from './rules.js';
import { listRelativeFiles } from './walk.js';
import type { Candidate } from './rules.js';
import type { Discovery, Instruction, LazySkill, StaleReason } from './registry.js';

const log = createLogger('project-subpath-context');

/** 后代技能目录的定位与过滤。 */
export function discoverSkills(root: string, directory: string): LazySkill[] {
	let dir: string;
	try {
		dir = realpathSync(join(directory, '.agents', 'skills'));
	} catch {
		return [];
	}
	// pi 自己加载 <cwd>/.agents/skills；不通过别名重复加载它。
	if (!isWithin(root, dir) || dir === join(root, '.agents', 'skills')) return [];
	return loadSkillsForProject(root, dir);
}

function loadSkillsForProject(root: string, dir: string): LazySkill[] {
	// pi 的目录 walk 与 .agents 语义不完全一致（根级 .md 需过滤、嵌套 .md 不加载），
	// 这里保留上游行为的过滤；诊断含绝对路径与原始错误，一律不外传。
	// `disableModelInvocation` 的技能不上清单——与 pi 的 formatSkillsForPrompt 同口径。
	return loadSkillsFromDir({ dir, source: 'project' })
		.skills.filter(
			(skill) =>
				!skill.disableModelInvocation &&
				(dirname(skill.filePath) !== dir || basename(skill.filePath) === 'SKILL.md') &&
				withinRoot(root, skill.filePath),
		)
		.map(lazySkill)
		.filter((skill): skill is LazySkill => skill !== undefined);
}

/**
 * 技能 → 最小投影，并带上 `SKILL.md` 的版本（mtime + size）。
 *
 * 版本与指令同一判据：`SKILL.md` 改过就是新键，描述会重新进入上下文。stat 失败
 * （文件刚被删）的技能不上清单——宁可少一条，也不发一条无法再验证的。
 */
function lazySkill(skill: { name: string; description?: string; filePath: string }) {
	try {
		const metadata = statSync(skill.filePath);
		if (!metadata.isFile()) return;
		return {
			name: skill.name,
			description: skill.description ?? '',
			filePath: skill.filePath,
			mtimeMs: metadata.mtimeMs,
			size: metadata.size,
		};
	} catch {
		log.warn('跳过后代技能（unreadable）');
		return;
	}
}

function withinRoot(root: string, path: string): boolean {
	try {
		return isWithin(root, realpathSync(path));
	} catch {
		return false;
	}
}

export interface DiscoverOptions {
	cwd: string;
	/** 工具输入里的原始路径 */
	input: string;
	/** `edit`/`write` 可能指向还不存在的文件 */
	allowMissing: boolean;
	/** 已缓存的指令（命中 mtime+size 时复用正文，避免重读） */
	cached: ReadonlyMap<string, Instruction>;
	/** 项目是否受信任——只影响后代技能，不影响上下文文件（ADR-0115 后果） */
	trusted: boolean;
	maxFileSizeBytes: number;
	/** 后代段的有序文件名/路径规则（ADR-0152 D2），缺省只认 `AGENTS.md` */
	rules?: readonly string[];
}

export async function discover(options: DiscoverOptions): Promise<Discovery | undefined> {
	const { cwd, input, allowMissing, cached, trusted, maxFileSizeBytes } = options;
	const rules = options.rules ?? DEFAULT_DESCENDANT_RULES;
	const target = await resolveTarget(cwd, input, allowMissing);
	if (!target) return;
	const directories = ancestorDirectories(target.root, target.file);
	const instructions: Instruction[] = [];
	const skills = new Map<string, LazySkill[]>();
	const stale = new Map<string, StaleReason>();
	/** 每条规则本次的命中数：0 就是「落空规则」（ADR-0152 D4）。 */
	const hits = new Map<number, number>();

	for (const directory of directories) {
		// 与 pi 一致：项目技能只在受信任时加载。
		const found = trusted ? discoverSkills(target.root, directory) : [];
		if (found.length > 0) skills.set(directory, found);

		// 同一文件可能被多条规则命中（literal 与通配符重叠），按归一后的真实路径去重：
		// 先命中者胜（ADR-0152 D2）。
		const seen = new Set<string>();
		for (const candidate of await resolveCandidates(directory, rules, listRelativeFiles)) {
			const outcome = await readInstruction(
				target.root,
				directory,
				candidate,
				cached,
				maxFileSizeBytes,
			);
			if (outcome.kind === 'skipped') stale.set(outcome.path, outcome.reason);
			if (outcome.kind !== 'ok') continue;
			if (seen.has(outcome.instruction.path)) continue;
			seen.add(outcome.instruction.path);
			hits.set(candidate.ruleIndex, (hits.get(candidate.ruleIndex) ?? 0) + 1);
			instructions.push(outcome.instruction);
		}
	}

	const misses: MissedRule[] = rules
		.map((pattern, ruleIndex) => ({ pattern, ruleIndex, scanned: directories.length }))
		.filter((miss) => !hits.has(miss.ruleIndex));

	return { ...target, directories, instructions, skills, stale, misses };
}

type ReadOutcome =
	| { kind: 'ok'; instruction: Instruction }
	| { kind: 'missing' }
	| { kind: 'skipped'; path: string; reason: StaleReason };

/**
 * 读一个候选文件（目录 + 规则命中项）。
 *
 * 三种结果要分清楚（ADR-0152 D5）：
 * - `ok`：读到正文；
 * - `missing`：路径不存在 / 越界 / cwd 自身——这些归 pi 原生或本就不该处理，注册表要移除旧条目；
 * - `skipped`：文件在但读不出——注册表保留旧正文并标 `stale`，避免条目在多次发现之间抖动。
 */
async function readInstruction(
	root: string,
	directory: string,
	candidate: Candidate,
	cached: ReadonlyMap<string, Instruction>,
	maxFileSizeBytes: number,
): Promise<ReadOutcome> {
	let path: string;
	try {
		path = await realpath(join(directory, candidate.relPath));
	} catch {
		// 拿不到真实路径时无法判定「这是同一个文件」，按不存在处理（首次失败不产生幽灵条目）。
		return { kind: 'missing' };
	}
	if (!isWithin(root, path) || dirname(path) === root) return { kind: 'missing' };

	// 版本未变就复用旧正文，省掉一次完整读取（ADR-0115 D2）。
	const previous = cached.get(path);
	if (previous) {
		const metadata = await stat(path).catch(() => undefined);
		if (
			metadata?.isFile() &&
			metadata.mtimeMs === previous.mtimeMs &&
			metadata.size === previous.size
		) {
			// 显式重建：旧条目可能带着 `stale` 标记，而缓存命中的条目必须回到正常态。
			return {
				kind: 'ok',
				instruction: {
					path: previous.path,
					directory,
					content: previous.content,
					mtimeMs: previous.mtimeMs,
					size: previous.size,
					ruleIndex: candidate.ruleIndex,
				},
			};
		}
	}

	const outcome = await readTextFile(path, maxFileSizeBytes);
	if (outcome.kind === 'missing') return { kind: 'missing' };
	if (outcome.kind === 'skipped') {
		log.warn(`跳过上下文文件（${outcome.reason}）`);
		return { kind: 'skipped', path: outcome.path, reason: outcome.reason };
	}
	return {
		kind: 'ok',
		instruction: {
			path: outcome.path,
			directory,
			content: outcome.content,
			mtimeMs: outcome.mtimeMs,
			size: outcome.size,
			ruleIndex: candidate.ruleIndex,
		},
	};
}
