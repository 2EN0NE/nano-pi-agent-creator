/**
 * 发现：把一次工具访问解析成“该路径目录链上有哪些上下文文件与后代技能”。
 *
 * 所有跳过都不抛异常——工具操作不能因为上下文发现失败而失败。跳过的原因
 * 只落固定码（`too-large` / `invalid-utf8` / `not-a-file` / `unreadable`），
 * 绝不含路径、正文或原始异常（上游安全口径，ADR-0115 D5）。
 */

import { constants, realpathSync, statSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent';
import { ancestorDirectories, isWithin, resolveTarget } from './path.js';
import type { Discovery, Instruction, LazySkill } from './registry.js';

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
}

export async function discover(options: DiscoverOptions): Promise<Discovery | undefined> {
	const { cwd, input, allowMissing, cached, trusted, maxFileSizeBytes } = options;
	const target = await resolveTarget(cwd, input, allowMissing);
	if (!target) return;
	const directories = ancestorDirectories(target.root, target.file);
	const instructions: Instruction[] = [];
	const skills = new Map<string, LazySkill[]>();

	for (const directory of directories) {
		// 与 pi 一致：项目技能只在受信任时加载。
		const found = trusted ? discoverSkills(target.root, directory) : [];
		if (found.length > 0) skills.set(directory, found);
		const instruction = await readInstruction(target.root, directory, cached, maxFileSizeBytes);
		if (instruction) instructions.push(instruction);
	}

	return { ...target, directories, instructions, skills };
}

/**
 * 读单个目录的 `AGENTS.md`。
 *
 * cwd 自身（`dirname(path) === root`）跳过——那归 pi 原生加载。
 */
async function readInstruction(
	root: string,
	directory: string,
	cached: ReadonlyMap<string, Instruction>,
	maxFileSizeBytes: number,
): Promise<Instruction | undefined> {
	let path: string;
	try {
		path = await realpath(join(directory, 'AGENTS.md'));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT' && code !== 'ENOTDIR') log.warn('跳过上下文文件（unreadable）');
		return;
	}
	if (!isWithin(root, path) || dirname(path) === root) return;

	let handle;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const metadata = await handle.stat();
		if (!metadata.isFile()) {
			log.warn('跳过上下文文件（not-a-file）');
			return;
		}
		if (metadata.size > maxFileSizeBytes) {
			log.warn('跳过上下文文件（too-large）');
			return;
		}
		const previous = cached.get(path);
		if (previous && previous.mtimeMs === metadata.mtimeMs && previous.size === metadata.size) {
			return { ...previous, directory };
		}
		// 即使 stat 之后文件又长大，读取量也被上限卡住——绝不注入半个文件。
		const buffer = Buffer.alloc(maxFileSizeBytes + 1);
		let size = 0;
		while (size < buffer.length) {
			const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
			if (bytesRead === 0) break;
			size += bytesRead;
		}
		if (size > maxFileSizeBytes) {
			log.warn('跳过上下文文件（too-large）');
			return;
		}
		let content: string;
		try {
			content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
		} catch {
			log.warn('跳过上下文文件（invalid-utf8）');
			return;
		}
		return {
			path,
			directory,
			content: content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'),
			mtimeMs: metadata.mtimeMs,
			size,
		};
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT' && code !== 'ENOTDIR') log.warn('跳过上下文文件（unreadable）');
		return;
	} finally {
		await handle?.close();
	}
}
