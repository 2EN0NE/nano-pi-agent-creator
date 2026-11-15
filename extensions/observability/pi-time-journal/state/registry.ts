/**
 * 非 git 项目登记表（`projects.json`）。
 *
 * 与阈值规则分开存：这是"我登记的数据"，不是"口径"。
 *
 * 两层：用户级（账号级共享，任何 cwd 都生效）← 仓库级（`<repoRoot>/.pi/...`，覆盖本仓库）。
 * 仓库级锚 **repoRoot** 而非会话 cwd——`worktree` 各自持有 `.pi/`，锚 cwd 会读不到仓库声明。
 */

import { readJsonFile, resolvePaths, writeJsonAtomic } from '@zenone/pi-state';

export interface NonGitEntry {
	path: string;
	label: string;
}

export interface Registry {
	nonGit: NonGitEntry[];
}

const FILE_NAME = 'projects.json';

export interface RegistryScope {
	homeDir?: string;
	/** 仓库根；缺省则只读用户层。 */
	repoRoot?: string | null;
}

export function registryFile(plugin: string, homeDir?: string): string {
	return resolvePaths(plugin, { homeDir, fileName: FILE_NAME }).userFile;
}

/** 仓库级登记表（锚 repoRoot，不锚会话 cwd）。 */
export function repoRegistryFile(plugin: string, repoRoot: string): string {
	return resolvePaths(plugin, { cwd: repoRoot, fileName: FILE_NAME }).projectFile;
}

function parse(raw: unknown): NonGitEntry[] {
	const list = (raw as { nonGit?: unknown } | null)?.nonGit;
	if (!Array.isArray(list)) return [];
	const out: NonGitEntry[] = [];
	for (const entry of list) {
		if (typeof entry !== 'object' || entry === null) continue;
		const rec = entry as Record<string, unknown>;
		const path = rec.path;
		if (typeof path !== 'string' || path.length === 0) continue;
		const label = typeof rec.label === 'string' && rec.label.length > 0 ? rec.label : path;
		out.push({ path, label });
	}
	return out;
}

/** 用户级 ← 仓库级合并（同名 path 以仓库级 label 为准）。 */
export function loadRegistry(plugin: string, scope: RegistryScope | string = {}): Registry {
	// 兼容旧的 `loadRegistry(plugin, homeDir)` 调用形态
	const opts: RegistryScope = typeof scope === 'string' ? { homeDir: scope } : scope;
	const merged = new Map<string, NonGitEntry>();
	for (const e of parse(readJsonFile(registryFile(plugin, opts.homeDir)))) merged.set(e.path, e);
	if (opts.repoRoot) {
		for (const e of parse(readJsonFile(repoRegistryFile(plugin, opts.repoRoot)))) {
			merged.set(e.path, e);
		}
	}
	return { nonGit: [...merged.values()] };
}

/** 写回**用户级**（登记是用户数据；仓库级由人在仓库里显式维护）。 */
export function saveRegistry(plugin: string, registry: Registry, homeDir?: string): void {
	writeJsonAtomic(registryFile(plugin, homeDir), registry);
}

/** 追加一条登记（幂等：同 path 覆盖 label）。 */
export function addRegistryEntry(plugin: string, entry: NonGitEntry, homeDir?: string): Registry {
	const current = loadRegistry(plugin, { homeDir });
	const next: Registry = {
		nonGit: [...current.nonGit.filter((e) => e.path !== entry.path), entry],
	};
	saveRegistry(plugin, next, homeDir);
	return next;
}
