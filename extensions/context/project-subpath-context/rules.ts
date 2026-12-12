/**
 * 规则内核（ADR-0152 D2/D3）：有序规则列表、只支持 `*` 与 `**`、拒绝 `!`。
 *
 * 两条硬口径：
 * ① `!` 排除语法一律拒绝——它会让「先命中者胜」的语义崩掉（ADR-0152 D2）；
 * ② 规则只能是「目录内相对路径」：绝对路径与含 `..` 的规则直接拒，否则一条规则就能把
 *    cwd 之外的文件拉进上下文（与 ADR-0115 D1 的边界同源）。
 */

/** 默认的后代段规则：不配置时行为与 ADR-0115 完全一致。 */
export const DEFAULT_DESCENDANT_RULES: readonly string[] = ['AGENTS.md'];

export type RejectReason =
	'not-an-array' | 'not-a-string' | 'empty' | 'absolute' | 'escapes-directory' | 'negation';

export type RejectReporter = (reason: RejectReason, value: unknown) => void;

const noop: RejectReporter = () => {};

/**
 * 逐条净化规则列表：非法项丢弃并报告原因，合法项保持原有顺序。
 *
 * 返回 `string[]`（可能是空数组）而不是 `null`——一条坏规则不该让整层配置失效，
 * 但也绝不允许坏值穿过（fail-closed 到「这条不生效」）。
 */
export function normalizeRules(raw: unknown, report: RejectReporter = noop): string[] {
	if (!Array.isArray(raw)) {
		report('not-an-array', raw);
		return [];
	}
	const rules: string[] = [];
	for (const value of raw) {
		if (typeof value !== 'string') {
			report('not-a-string', value);
			continue;
		}
		const rule = value.trim();
		if (!rule) {
			report('empty', value);
			continue;
		}
		if (rule.startsWith('!')) {
			report('negation', value);
			continue;
		}
		if (rule.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rule)) {
			report('absolute', value);
			continue;
		}
		if (rule.split(/[\\/]/).includes('..')) {
			report('escapes-directory', value);
			continue;
		}
		const normalized = rule.split('\\').join('/').replace(/^\.\//, '');
		if (!rules.includes(normalized)) rules.push(normalized);
	}
	return rules;
}

export function hasWildcard(pattern: string): boolean {
	return pattern.includes('*');
}

/**
 * 目录内相对路径匹配。只实现 `*`（不跨 `/`）与 `**`（跨 `/`，可匹配零层）。
 *
 * 之所以不引第三方 glob：本仓没有把 `picomatch` 声明为依赖（它只是 vite/vitest 的传递依赖），
 * 而这个插件要装到每台机器的 `~/.pi/agent` 与离线包，靠传递依赖必在干净安装下炸。
 */
export function matches(pattern: string, relativePath: string): boolean {
	const source = globToRegExpSource(pattern);
	return new RegExp(`^${source}$`).test(relativePath);
}

function globToRegExpSource(pattern: string): string {
	let source = '';
	for (let index = 0; index < pattern.length; index += 1) {
		const character = pattern.charAt(index);
		if (character === '*') {
			if (pattern[index + 1] === '*') {
				if (pattern[index + 2] === '/') {
					source += '(?:.*/)?';
					index += 2;
				} else {
					source += '.*';
					index += 1;
				}
				continue;
			}
			source += '[^/]*';
			continue;
		}
		source += character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
	}
	return source;
}

/** 一条「配了但从未命中」的规则（ADR-0152 D4）。 */
export interface MissedRule {
	pattern: string;
	ruleIndex: number;
	/** 本次为这条规则扫过的目录数 */
	scanned: number;
}

export interface Candidate {
	/** 相对目录的路径，统一 `/` 分隔 */
	relPath: string;
	/** 命中的规则序号（决定同目录内的拼接顺序） */
	ruleIndex: number;
}

/**
 * 在一个目录内按规则顺序产出候选文件。
 *
 * 字面量规则**不触发目录遍历**（常见路径只有一次 stat 的代价）；只有含通配符的规则才
 * 调用 `walk` 列出该目录下的全部相对路径，再逐个匹配。
 */
export async function resolveCandidates(
	directory: string,
	patterns: readonly string[],
	walk: (directory: string) => Promise<string[]>,
): Promise<Candidate[]> {
	const candidates: Candidate[] = [];
	const seen = new Set<string>();
	let walked: string[] | undefined;

	for (const [ruleIndex, pattern] of patterns.entries()) {
		const matchesOfRule = hasWildcard(pattern)
			? (walked ??= await walk(directory))
					.filter((relativePath) => matches(pattern, relativePath))
					.sort((left, right) => left.localeCompare(right))
			: [pattern];
		for (const relPath of matchesOfRule) {
			if (seen.has(relPath)) continue;
			seen.add(relPath);
			candidates.push({ relPath, ruleIndex });
		}
	}
	return candidates;
}
