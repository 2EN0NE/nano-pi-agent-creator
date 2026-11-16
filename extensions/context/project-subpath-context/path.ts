/**
 * 路径解析：边界判定、目标归一到真实路径、目录链枚举。
 *
 * 本文件是安全边界的唯一实现处（ADR-0115 D1）：所有下游模块只接受这里返回的
 * `{ root, file }`，其中两者都经 `realpath` 归一且都严格在 root 之下。
 */

import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export interface ResolvedTarget {
	root: string;
	file: string;
}

/** target 是否在 root 之内（含相等）。两者必须同源（都归一或都不归一）。 */
export function isWithin(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * 把工具输入解析成“真实路径下、严格在 cwd 之内”的目标。
 *
 * - 命中 cwd 自身或祖先 → undefined（那部分归 pi 原生加载，不重复处理）
 * - `realpath` 后逃出 cwd（符号链接）→ undefined
 * - `allowMissing`（`edit`/`write` 新建文件）时，经最近的已存在祖先解析目录链；
 *   悬空符号链接一律拒绝——`lstat` 成功而 `realpath` 失败就是悬空链接，不能当作“目录还不存在”
 */
export async function resolveTarget(
	cwd: string,
	input: string,
	allowMissing: boolean,
): Promise<ResolvedTarget | undefined> {
	const lexicalRoot = resolve(cwd);
	const expanded = input.startsWith('~/') ? resolve(homedir(), input.slice(2)) : input;
	const lexicalTarget = resolve(lexicalRoot, expanded);
	const root = await realpath(lexicalRoot);
	if (!isWithin(lexicalRoot, lexicalTarget) && !isWithin(root, lexicalTarget)) return;

	let current = lexicalTarget;
	for (;;) {
		try {
			const existing = await realpath(current);
			const file = resolve(existing, relative(current, lexicalTarget));
			if (!isWithin(root, existing) || !isWithin(root, file) || file === root) return;
			return { root, file };
		} catch (error) {
			if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			try {
				// lstat 成功 ⇒ 这是已存在的悬空符号链接，不是“还没创建的目录”。
				await lstat(current);
				return;
			} catch (statError) {
				if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
			}
			const parent = dirname(current);
			if (parent === current) return;
			current = parent;
		}
	}
}

/** 从 root 到 file 所在目录的目录链（不含 root 自身，父 → 子）。 */
export function ancestorDirectories(root: string, file: string): string[] {
	const directories: string[] = [];
	for (let directory = dirname(file); directory !== root; directory = dirname(directory)) {
		if (!isWithin(root, directory)) return [];
		directories.push(directory);
	}
	return directories.reverse();
}

/** cwd 相对路径，统一用 `/` 分隔（Windows 下也一致）。 */
export function projectPath(root: string, file: string): string {
	return relative(root, file).split(sep).join('/');
}
