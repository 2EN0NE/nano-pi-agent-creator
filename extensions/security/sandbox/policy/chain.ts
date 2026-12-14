/**
 * 祖先策略链发现（ADR-0163 D9）。
 *
 * 「与 preset 同构」**只指发现形态**：从 `/` 向 cwd 逐层收集策略文件；合并语义与信任门控
 * 刻意不同（见 config.ts 的并集 + 单调与 index.ts 的 trust 门控）。
 */

import { existsSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';

import { canonicalize } from './paths.js';

/** 策略文件在每层目录内的相对位置（与 `@zenone/pi-config` 的项目级路径一致）。 */
export const CHAIN_RELATIVE_PATH = join('.pi', 'extensions-data', 'sandbox', 'config.json');

export type ChainLevel = 'user' | `ancestor:${string}` | 'cwd';

export interface ChainEntry {
	level: ChainLevel;
	file: string;
}

/**
 * 测试隔离开关。语义对齐 `PI_PRESET_CHAIN`：等于「该 cwd 没有链文件」。
 * 只允许测试 harness 设置；生产环境设它等于让已声明的项目策略静默失效。
 */
export function chainDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = (env.PI_SANDBOX_CHAIN ?? '').trim().toLowerCase();
	return value === 'off' || value === '0' || value === 'false' || value === 'no';
}

/** 由根到 cwd 的目录序列（含 cwd，不含 `/` 自身除非 cwd 就是 `/`）。 */
function ancestorDirs(cwd: string): string[] {
	const root = parse(cwd).root;
	const dirs: string[] = [];
	let current = cwd;
	for (;;) {
		dirs.push(current);
		if (current === root) break;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return dirs.reverse();
}

/**
 * 收集链上**实际存在**的策略文件，顺序为「远 → 近」（祖先在前，cwd 最后）。
 *
 * 只在目录已经是 cwd 的祖先时收集：canonicalize 之后仍然要求 `cwd` 以该目录为前缀，
 * 否则符号链接可能把策略文件带出作用域。
 */
export function discoverChain(cwd: string): ChainEntry[] {
	const anchor = canonicalize(cwd);
	const entries: ChainEntry[] = [];
	const dirs = ancestorDirs(anchor);
	for (const dir of dirs) {
		if (dir === parse(dir).root && dir !== anchor) continue;
		const file = join(dir, CHAIN_RELATIVE_PATH);
		if (!existsSync(file)) continue;
		const isCwd = dir === anchor;
		const relative = dir === anchor ? 'cwd' : dir;
		entries.push({
			level: isCwd ? 'cwd' : (`ancestor:${relative}` as ChainLevel),
			file,
		});
	}
	return entries;
}
