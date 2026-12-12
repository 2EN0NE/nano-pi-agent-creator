/**
 * 祖先段（ADR-0152 D1/D4/D7）：从 git 仓库根 → cwd（含 cwd 自身），另加 `~/.pi/agent` 一级。
 *
 * 三条边界不是口味：
 * - **不外扩到 `/`**：pi 的上下文文件敢走到 `/` 是因为候选名固定且罕见，而本段允许任意文件名；
 * - **与 pi 已加载的文件去重**：`AGENTS.md` 这类候选名归 pi 原生，重复注入只是白烧 token；
 * - **符号链接不跟随**：与 `reader.ts` 同一口径。
 */

import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readTextFile } from './reader.js';
import { hasWildcard, matches } from './rules.js';
import type { MissedRule } from './rules.js';
import type { StaleReason } from './registry.js';
import { listRelativeFilesCached } from './walk.js';

export interface AncestorFile {
	/** 归一后的绝对路径 */
	path: string;
	directory: string;
	content: string;
	mtimeMs: number;
	size: number;
	ruleIndex: number;
}

export interface ScanResult {
	files: AncestorFile[];
	/** 一条都没命中的规则（ADR-0152 D4：必须可见） */
	misses: MissedRule[];
	/** 读不出的文件（绝对路径 → 原因码）；祖先段不做 stale 回填，只用于日志与面板 */
	stale: Map<string, StaleReason>;
}

/** git 仓库根；worktree 的 `.git` 是文件也算。找不到返回 undefined（非 git 环境）。 */
export function gitRepoRoot(cwd: string): string | undefined {
	let current = resolve(cwd);
	for (;;) {
		if (existsSync(join(current, '.git'))) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** 用户级规则目录（`~/.pi/agent`），与项目层配置同源。 */
export function userRuleDir(): string {
	return join(homedir(), '.pi', 'agent');
}

/**
 * 祖先链（远 → 近）：`~/.pi/agent` 在前，随后 git 仓库根 → cwd。
 *
 * 含 cwd 本身是刻意的：`docs` 目录下的通配规则这类「项目级常驻」需求就落在这里（ADR-0152 D1）。
 */
export function ancestorDirectories(cwd: string, userDir = userRuleDir()): string[] {
	const root = gitRepoRoot(cwd) ?? resolve(cwd);
	const chain: string[] = [];
	let current = resolve(cwd);
	for (;;) {
		chain.push(current);
		if (current === root) break;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	chain.reverse();
	return [userDir, ...chain];
}

export interface ScanOptions {
	cwd: string;
	/** 祖先段的有序规则 */
	patterns: readonly string[];
	maxFileSizeBytes: number;
	/** 已被 pi 原生加载的上下文文件（resolve 后的路径），用于去重 */
	exclude?: ReadonlySet<string>;
	userDir?: string;
	/** 通配符列举的缓存（每会话一个） */
	listingCache?: Map<string, { mtimeMs: number; files: string[] }>;
}

export async function scanAncestors(options: ScanOptions): Promise<ScanResult> {
	const { cwd, patterns, maxFileSizeBytes, exclude, userDir } = options;
	const listingCache = options.listingCache ?? new Map();
	const files: AncestorFile[] = [];
	const misses: MissedRule[] = [];
	const stale = new Map<string, StaleReason>();
	const seen = new Set<string>();

	const directories = ancestorDirectories(cwd, userDir);
	for (const [ruleIndex, pattern] of patterns.entries()) {
		let hits = 0;
		for (const directory of directories) {
			const candidates = hasWildcard(pattern)
				? (await listRelativeFilesCached(directory, listingCache))
						.filter((relativePath) => matches(pattern, relativePath))
						.sort((left, right) => left.localeCompare(right))
				: [pattern];
			for (const relativePath of candidates) {
				const absolute = resolve(directory, relativePath);
				if (exclude?.has(absolute) || seen.has(absolute)) {
					hits += 1;
					continue;
				}
				const real = await realpath(absolute).catch(() => undefined);
				if (!real) continue;
				if (exclude?.has(real) || seen.has(real)) {
					hits += 1;
					continue;
				}
				const outcome = await readTextFile(real, maxFileSizeBytes);
				if (outcome.kind === 'missing') continue;
				hits += 1;
				if (outcome.kind === 'skipped') {
					stale.set(real, outcome.reason);
					continue;
				}
				seen.add(real);
				files.push({
					path: real,
					directory,
					content: outcome.content,
					mtimeMs: outcome.mtimeMs,
					size: outcome.size,
					ruleIndex,
				});
			}
		}
		if (hits === 0) misses.push({ pattern, ruleIndex, scanned: directories.length });
	}

	return { files, misses, stale };
}
