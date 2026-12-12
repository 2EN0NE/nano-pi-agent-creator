/**
 * 目录内文件的相对路径列举（两段共用的通配符展开基础）。
 *
 * 三条约束都为了「一条 `**` 规则不能把会话拖死」：
 * 跳过 `.git` / `node_modules`、只认普通文件（符号链接一律跳过，避免跟随出界）、
 * 命中上限 `MAX_WALK_ENTRIES` 后停止。
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('project-subpath-context');

/** 通配符展开的上限：超过即停并告警。 */
export const MAX_WALK_ENTRIES = 2000;

/** 通配符展开时跳过的目录：它们不可能承载项目规范，只会把预算吃光。 */
const SKIP_DIRECTORIES = new Set(['.git', 'node_modules']);

export async function listRelativeFiles(directory: string): Promise<string[]> {
	const found: string[] = [];
	const walk = async (current: string, prefix: string): Promise<void> => {
		let entries;
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			log.warn('跳过目录（unreadable）');
			return;
		}
		for (const entry of entries) {
			if (found.length >= MAX_WALK_ENTRIES) {
				log.warn('通配符展开达到上限，已截断（walk-truncated）');
				return;
			}
			if (entry.isDirectory()) {
				if (SKIP_DIRECTORIES.has(entry.name)) continue;
				await walk(join(current, entry.name), `${prefix}${entry.name}/`);
			} else if (entry.isFile()) {
				found.push(`${prefix}${entry.name}`);
			}
		}
	};
	await walk(directory, '');
	return found;
}

/**
 * 带 mtime 缓存的列举：目录自身的 mtime 未变就复用上次结果。
 *
 * 祖先段每轮重扫（ADR-0152 D7）时，字面量规则只需 stat，通配符规则才用到这里——
 * 没有缓存的话每次请求都要把仓库根往下走一遍。
 */
export async function listRelativeFilesCached(
	directory: string,
	cache: Map<string, { mtimeMs: number; files: string[] }>,
): Promise<string[]> {
	let mtimeMs: number;
	try {
		mtimeMs = (await stat(directory)).mtimeMs;
	} catch {
		cache.delete(directory);
		return [];
	}
	const cached = cache.get(directory);
	if (cached && cached.mtimeMs === mtimeMs) return cached.files;
	const files = await listRelativeFiles(directory);
	cache.set(directory, { mtimeMs, files });
	return files;
}
