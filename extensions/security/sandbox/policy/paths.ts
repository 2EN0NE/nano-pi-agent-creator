/**
 * 路径工具：展开 `~`、相对路径锚到 cwd、真路径解析、包含判定。
 *
 * 为什么不用字符串前缀判断：`/tmp/a` 是 `/tmp/ab` 的前缀但不是它的祖先，直接
 * `startsWith` 会把越界写判成合法。ADR-0163 D3 要求 canonicalize「真路径解析 + 拒绝穿越」。
 */

import { existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * 读类工具可能尝试的路径拼写（对齐 pi 1.11 `readCandidates` 的 `spellings`）：
 * 原样、macOS 变体（AM/PM 前的窄不间断空格、NFD、弯撇号），以及把 Unicode 空格
 * 还原成普通空格后的同样变体。pi 在 `ENOENT` 时会按序回退到这些拼写，读守卫必须
 * 同口径逐个判定，否则变体拼写能绕过 `denyRead`。
 *
 * 解不出路径的 `file://` URL 返回**空列表**：调用方必须按拒绝处理（fail-closed），
 * 不能当成「没有拼写要判」而放行。
 */
export function readPathSpellings(input: string): string[] {
	// pi 的 `spellings()` 分两支：`file://` 经 `normalizePath → fileURLToPath` 解码成路径，
	// 其余直接取变体。少了 URL 这一支，`read file:///…/.ssh/id_rsa` 会被 pi 打开真实路径，
	// 而守卫只看到字面串。
	let path = input;
	if (input.startsWith('file://')) {
		const decoded = urlToPath(input);
		if (decoded === undefined) return [];
		path = decoded;
	}
	return [...spellingsOf(path), ...spellingsOf(path.replace(UNICODE_SPACES, ' '))];
}

/** `file://` URL 解码失败（畸形 URL / 非本地主机）：交回调用方按 fail-closed 拒绝，不猜路径。 */
function urlToPath(input: string): string | undefined {
	try {
		return fileURLToPath(input);
	} catch {
		return undefined;
	}
}

function spellingsOf(input: string): string[] {
	const decomposed = input.normalize('NFD');
	return [
		input,
		input.replace(/ (AM|PM)\./gi, '\u202F$1.'),
		decomposed,
		input.replace(/'/g, '\u2019'),
		decomposed.replace(/'/g, '\u2019'),
	];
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
