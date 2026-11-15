/**
 * 配置读取：三层锚点（ADR-0113 D5）。
 *
 * 合并顺序（低 → 高）：**内置默认** ← 用户级 ← 仓库级。
 *
 * - 用户级 `~/.pi/agent/extensions-data/pi-time-journal/config.json`：账本跨 cwd 全局，用户级是主层。
 * - 仓库级 `<repoRoot>/.pi/extensions-data/pi-time-journal/config.json`：**锚仓库根**，用来覆盖
 *   归并策略（噪声规则）与非 git 登记表。锚 `repoRoot` 而不是会话 cwd，是因为 `.pi/` 常被 gitignore、
 *   worktree 各自持有独立 `.pi/` —— 锚 cwd 会让同一份仓库策略在 worktree 里读不到（ADR-0059 同一理由）。
 *
 * 写入一律落**用户级**：仓库级是"仓库的声明"，由人在仓库里显式维护，不由会话偷偷改。
 */

import { deepMerge, readJsonFile, resolveConfigPaths, writeJsonAtomic } from '@zenone/pi-config';
import { DEFAULT_CONFIG, type TimeJournalConfig } from './defaults.ts';

export interface ConfigScope {
	homeDir?: string;
	/** 仓库根（`git rev-parse --git-common-dir` 的父目录）；缺省则只读用户层。 */
	repoRoot?: string | null;
}

export function userConfigFile(plugin: string, homeDir?: string): string {
	return resolveConfigPaths(plugin, homeDir ? { homeDir } : undefined).userFile;
}

/** 仓库级配置文件路径（**必须**显式传 repoRoot，不要传会话 cwd）。 */
export function repoConfigFile(plugin: string, repoRoot: string): string {
	return resolveConfigPaths(plugin, { cwd: repoRoot }).projectFile;
}

function sanitize(raw: unknown): Partial<TimeJournalConfig> | null {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
	return raw as Partial<TimeJournalConfig>;
}

/** 读取并合并配置（默认 ← 用户级 ← 仓库级）。 */
export function loadConfig(plugin: string, scope: ConfigScope = {}): TimeJournalConfig {
	let merged: TimeJournalConfig = { ...DEFAULT_CONFIG, gaps: { ...DEFAULT_CONFIG.gaps } };
	const user = sanitize(readJsonFile(userConfigFile(plugin, scope.homeDir)));
	if (user) merged = deepMerge(merged, user);
	if (scope.repoRoot) {
		const repo = sanitize(readJsonFile(repoConfigFile(plugin, scope.repoRoot)));
		if (repo) merged = deepMerge(merged, repo);
	}
	return merged;
}

/** 只读用户层（写入侧与旧调用点的窄封装）。 */
export function loadUserConfig(plugin: string, homeDir?: string): TimeJournalConfig {
	return loadConfig(plugin, { homeDir });
}

/** 把配置写回用户层（原子写）。 */
export function saveUserConfig(plugin: string, config: TimeJournalConfig, homeDir?: string): void {
	writeJsonAtomic(userConfigFile(plugin, homeDir), config);
}
