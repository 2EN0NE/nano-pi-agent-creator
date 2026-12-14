/**
 * 路径工具：展开 `~`、相对路径锚到 cwd、真路径解析、包含判定。
 *
 * 为什么不用字符串前缀判断：`/tmp/a` 是 `/tmp/ab` 的前缀但不是它的祖先，直接
 * `startsWith` 会把越界写判成合法。ADR-0163 D3 要求 canonicalize「真路径解析 + 拒绝穿越」。
 */

import { existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/** 展开 `~` 与 `~/x`。其余原样返回。 */
export function expandHome(input: string, home: string): string {
	if (input === '~') return home;
	if (input.startsWith('~/')) return join(home, input.slice(2));
	return input;
}

/** 相对路径锚到 cwd，绝对路径原样，随后展开 `~`。 */
export function toAbsolute(input: string, cwd: string, home: string): string {
	const expanded = expandHome(input, home);
	return resolve(cwd, expanded);
}

/**
 * 真路径解析：对已存在的路径用 `realpathSync`，对不存在的路径逐级向上找到最近
 * 存在的祖先再拼回剩余段。这样「将要创建的文件」也能得到稳定的规范路径。
 */
export function canonicalize(input: string): string {
	const absolute = resolve(input);
	if (existsSync(absolute)) {
		try {
			return realpathSync(absolute);
		} catch {
			return absolute;
		}
	}
	const parent = resolve(absolute, '..');
	if (parent === absolute) return absolute;
	return join(canonicalize(parent), absolute.slice(parent.length));
}

/** `child` 是否等于 `parent` 或落在其子树内（按路径段判定，不做字符串前缀）。 */
export function isWithin(child: string, parent: string): boolean {
	if (child === parent) return true;
	const normalizedParent = parent.endsWith(sep) ? parent : `${parent}${sep}`;
	return child.startsWith(normalizedParent);
}
