/**
 * 项目归并（ADR-0113 D4）：一级 = git 仓库根，二级 = worktree/cwd。
 *
 * 三个桶全部可见：`named` / `__noise__`（命中噪声规则）/ `__ungrouped__`（非 git 且未登记）。
 * 归并发生在派生期——raw 只存 cwd，所以改规则或登记表就能重算历史，无需重采。
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { NOISE_BUCKET, UNGROUPED_BUCKET } from '../config/defaults.ts';
import type { NonGitEntry } from '../state/registry.ts';
import type { CwdMinutes } from './aggregate.ts';

export type ProjectKind = 'named' | 'noise' | 'ungrouped';

export interface ProjectGroup {
	/** 归并键：仓库根 / 登记路径 / `__noise__` / `__ungrouped__`。 */
	key: string;
	kind: ProjectKind;
	/** 展示标签（登记表 label；named 未登记时等于 key，`~` 化由 UI 层做）。 */
	label: string;
	activeMinutes: number;
	humanMinutes: number;
	agentMinutes: number;
	children: CwdMinutes[];
}

export interface GroupOptions {
	registry?: readonly NonGitEntry[];
	noisePatterns: readonly string[];
	/** 解析 cwd → 仓库根（注入以便测试）；默认走 git。 */
	repoRootOf?: (cwd: string) => string | null;
	env?: { TMPDIR?: string };
}

/** 默认解析器：`--git-common-dir` 的父目录才是仓库根（worktree 内 `--show-toplevel` 会返回 worktree 自身）。 */
export function gitRepoRoot(cwd: string): string | null {
	try {
		const out = execFileSync(
			'git',
			['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
			{ encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
		).trim();
		if (!out) return null;
		return path.basename(out) === '.git' ? path.dirname(out) : out;
	} catch {
		return null;
	}
}

/** 带缓存的解析器（面板每次打开会对同一批 cwd 反复问）。 */
export function createRepoRootResolver(
	resolve: (cwd: string) => string | null = gitRepoRoot,
): (cwd: string) => string | null {
	const cache = new Map<string, string | null>();
	return (cwd: string) => {
		if (cache.has(cwd)) return cache.get(cwd) ?? null;
		const root = resolve(cwd);
		cache.set(cwd, root);
		return root;
	};
}

/**
 * 把 glob 编译成正则。
 *
 * 输入只可能来自本地配置（`noisePatterns`），且构造出的正则里没有嵌套量词
 * （`*` → `[^/]*`、`**` → `.*`），不构成 ReDoS 面——`unsafe-regex` 警告属启发式误报。
 */
function globToRegExp(pattern: string): RegExp {
	let out = '^';
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === '*') {
			if (pattern[i + 1] === '*') {
				out += '.*';
				i++;
			} else {
				out += '[^/]*';
			}
			continue;
		}
		out += /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
	}
	return new RegExp(`${out}$`);
}

/** 展开 `$TMPDIR` 并匹配噪声规则（前缀或 glob）。 */
export function matchesNoise(
	cwd: string,
	patterns: readonly string[],
	env: { TMPDIR?: string } = process.env,
): boolean {
	const tmp = env.TMPDIR && env.TMPDIR.length > 1 ? env.TMPDIR.replace(/\/+$/, '') : '/tmp';
	for (const raw of patterns) {
		const p = raw === '$TMPDIR' ? tmp : raw;
		if (!p) continue;
		if (p.includes('*')) {
			if (globToRegExp(p).test(cwd)) return true;
			continue;
		}
		const prefix = p.endsWith('/') ? p : `${p}/`;
		if (cwd === p || cwd.startsWith(prefix)) return true;
	}
	return false;
}

function registryHit(cwd: string, registry: readonly NonGitEntry[]): NonGitEntry | null {
	let best: NonGitEntry | null = null;
	for (const entry of registry) {
		const p = entry.path.replace(/\/+$/, '');
		if (cwd === p || cwd.startsWith(`${p}/`)) {
			if (!best || p.length > best.path.length) best = entry;
		}
	}
	return best;
}

export function classifyCwd(
	cwd: string,
	opts: GroupOptions,
): { key: string; kind: ProjectKind; label: string } {
	const hit = registryHit(cwd, opts.registry ?? []);
	if (hit) return { key: hit.path, kind: 'named', label: hit.label };
	if (matchesNoise(cwd, opts.noisePatterns, opts.env)) {
		return { key: NOISE_BUCKET, kind: 'noise', label: NOISE_BUCKET };
	}
	const root = (opts.repoRootOf ?? gitRepoRoot)(cwd);
	if (root) return { key: root, kind: 'named', label: root };
	return { key: UNGROUPED_BUCKET, kind: 'ungrouped', label: UNGROUPED_BUCKET };
}

const KIND_ORDER: Record<ProjectKind, number> = { named: 0, noise: 1, ungrouped: 2 };

export function groupByProject(rows: readonly CwdMinutes[], opts: GroupOptions): ProjectGroup[] {
	const groups = new Map<string, ProjectGroup>();
	for (const row of rows) {
		const c = classifyCwd(row.cwd, opts);
		let g = groups.get(c.key);
		if (!g) {
			g = {
				key: c.key,
				kind: c.kind,
				label: c.label,
				activeMinutes: 0,
				humanMinutes: 0,
				agentMinutes: 0,
				children: [],
			};
			groups.set(c.key, g);
		}
		g.activeMinutes += row.activeMinutes;
		g.humanMinutes += row.humanMinutes;
		g.agentMinutes += row.agentMinutes;
		g.children.push(row);
	}
	const out = [...groups.values()];
	for (const g of out)
		g.children.sort((a, b) => b.activeMinutes - a.activeMinutes || a.cwd.localeCompare(b.cwd));
	out.sort(
		(a, b) =>
			KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
			b.activeMinutes - a.activeMinutes ||
			a.key.localeCompare(b.key),
	);
	return out;
}

/** 噪声与未归组的占比（分母 = 全部活跃分钟）。 */
export function bucketRatios(groups: readonly ProjectGroup[]): {
	noiseRatio: number;
	ungroupedRatio: number;
	totalMinutes: number;
} {
	let total = 0;
	let noise = 0;
	let ungrouped = 0;
	for (const g of groups) {
		total += g.activeMinutes;
		if (g.kind === 'noise') noise += g.activeMinutes;
		if (g.kind === 'ungrouped') ungrouped += g.activeMinutes;
	}
	return {
		totalMinutes: total,
		noiseRatio: total > 0 ? noise / total : 0,
		ungroupedRatio: total > 0 ? ungrouped / total : 0,
	};
}
