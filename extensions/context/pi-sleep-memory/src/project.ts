import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

/**
 * 项目锚点（GLOSSARY.md「项目锚点」/ ADR-0187 D1）：
 * - git 仓库内：共享主仓库根（`--git-common-dir` 的父目录），主仓/worktree/子目录归一；
 *   submodule 保持自身顶层，不锚到父仓 `.git/modules/`。
 * - 非 git：`realpath` 归一后的精确目录，不向上继承父目录。
 */
const ANCHOR_CACHE_LIMIT = 512;
const anchors = new Map<string, ProjectAnchorInfo>();
/**
 * 锚点解析失败降级时的告警钩子（index.ts 注入 log.warn；独立 CLI 进程不注入，保持零 @zenone 依赖）。
 */
let warnHook: ((message: string) => void) | undefined;

export interface ProjectAnchorInfo {
	/** 归一化后的项目锚点。 */
	anchor: string;
	/** 位于 git 仓库内时为主仓库根（或 submodule 顶层），非 git 为 null。 */
	gitRoot: string | null;
}

export function setProjectAnchorWarner(fn: ((message: string) => void) | undefined): void {
	warnHook = fn;
}

export function clearProjectAnchorCache(): void {
	anchors.clear();
}

function runGit(cwd: string, args: string[]): string | null {
	try {
		const out = execFileSync('git', ['-C', cwd, ...args], {
			encoding: 'utf8',
			timeout: 3000,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		return out || null;
	} catch {
		return null;
	}
}

function realpathOrResolve(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function computeAnchor(cwd: string): ProjectAnchorInfo {
	// submodule：git common dir 指向父仓 .git/modules/<name>，项目应独立为 submodule 顶层。
	if (runGit(cwd, ['rev-parse', '--show-superproject-working-tree'])) {
		const top = runGit(cwd, ['rev-parse', '--show-toplevel']);
		if (top) {
			const anchor = realpathOrResolve(top);
			return { anchor, gitRoot: anchor };
		}
	}
	// `--path-format=absolute` 需 git ≥ 2.31（老 Linux 主机可能没有）：失败时退回相对形式并自行 resolve。
	let commonDir = runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	if (!commonDir) {
		const relative = runGit(cwd, ['rev-parse', '--git-common-dir']);
		if (relative) {
			commonDir = resolve(cwd, relative);
			warnHook?.(
				`git --path-format=absolute unavailable (git too old?), fell back to relative --git-common-dir for ${cwd}`,
			);
		}
	}
	if (commonDir) {
		const root = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
		const anchor = realpathOrResolve(root);
		return { anchor, gitRoot: anchor };
	}
	return { anchor: realpathOrResolve(cwd), gitRoot: null };
}

/**
 * 进程内永久缓存（按 path 键）：锚点在一次会话内极少变化，且解析会同步 spawn `git`。
 * render/输入热路径上反复重解析会在 TTL 过期时阻塞界面（TUI 渲染线程）。
 */
export function projectAnchorInfo(cwd: string): ProjectAnchorInfo {
	const key = resolve(cwd);
	const cached = anchors.get(key);
	if (cached) return cached;
	const info = computeAnchor(key);
	if (anchors.size >= ANCHOR_CACHE_LIMIT) {
		const oldest = anchors.keys().next().value;
		if (oldest !== undefined) anchors.delete(oldest);
	}
	anchors.set(key, info);
	return info;
}

export function resolveProjectAnchor(cwd: string): string {
	return projectAnchorInfo(cwd).anchor;
}

export function sameProject(a: string, b: string): boolean {
	return resolveProjectAnchor(a) === resolveProjectAnchor(b);
}
