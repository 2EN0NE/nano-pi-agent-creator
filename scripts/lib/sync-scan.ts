/**
 * sync 的「源清单 + 有效集合」纯逻辑（无副作用、可测）。
 *
 * 抽出理由：`sync-to-local-pi.ts` 底部直接 `main()`，不可被测试 import；
 * 而「某个 profile 实际拿到哪些扩展」这条语义一旦在门禁里被复制一份，
 * 就会与工具本体漂移（漂移方向永远是「门禁看不见」）。故此处为唯一实现。
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Dirent } from 'node:fs';
import { isNpmPackageDir } from './utils.js';

/**
 * 递归扫描扩展源目录（`extensions/`），返回扩展名清单。
 *
 * 规则（与 pi 的自动发现对齐）：
 *   - `.ts` 文件 → 名字去掉 `.ts`
 *   - 含 `index.ts` 的目录，或 npm 包目录（`package.json` 带非空 `pi.extensions`）→ 目录名
 *   - 含 `package.json` 但两者都不是（纯库/资源包）→ 跳过且**不递归**（内部模块不是扩展）
 *   - 其余目录（分类目录 tui/ auto/ …）→ 递归
 */
export function scanExtensionsRecursively(dir: string, depth = 0): string[] {
	if (depth > 6) return [];
	const results: string[] = [];
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	for (const entry of entries) {
		if (entry.name.startsWith('.')) continue;
		if (entry.name === 'node_modules') continue;

		const fullPath = join(dir, entry.name);

		if (entry.isFile() && entry.name.endsWith('.ts')) {
			results.push(entry.name.slice(0, -3));
		} else if (entry.isDirectory()) {
			if (existsSync(join(fullPath, 'index.ts')) || isNpmPackageDir(fullPath)) {
				results.push(entry.name);
			} else if (existsSync(join(fullPath, 'package.json'))) {
				// 纯库/资源包：内部模块不是独立扩展，跳过不递归
			} else {
				results.push(...scanExtensionsRecursively(fullPath, depth + 1));
			}
		}
	}
	return results;
}

/**
 * 从源清单里选出该 profile 的有效集合：include（`'*'` 或名单）→ 减 exclude。
 *
 * 这是「有效集合」的唯一定义；profile 互斥门禁与同步工具都必须走这里。
 */
export function selectFromInventory(
	available: readonly string[],
	include: readonly string[] | '*',
	exclude: readonly string[] | undefined,
): string[] {
	let selected: string[];
	if (include === '*' || (include.length === 1 && include[0] === '*')) {
		selected = [...available];
	} else {
		selected = include.filter((n) => available.includes(n));
	}
	if (exclude && exclude.length > 0) {
		selected = selected.filter((n) => !exclude.includes(n));
	}
	return selected.sort((a, b) => a.localeCompare(b));
}

/** 两两相交的扩展名（任意一对 profile 重叠即计入，不是「全部 profile 的交集」）。 */
export function findPairwiseOverlaps<T extends { name: string; extensionNames: readonly string[] }>(
	summaries: readonly T[],
): Array<{ name: string; profiles: string[] }> {
	const byName = new Map<string, string[]>();
	for (const summary of summaries) {
		for (const ext of summary.extensionNames) {
			const owners = byName.get(ext) ?? [];
			owners.push(summary.name);
			byName.set(ext, owners);
		}
	}
	return [...byName.entries()]
		.filter(([, owners]) => owners.length > 1)
		.map(([name, profiles]) => ({ name, profiles }))
		.sort((a, b) => a.name.localeCompare(b.name));
}
