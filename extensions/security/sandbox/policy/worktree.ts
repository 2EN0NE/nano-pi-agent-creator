/**
 * git worktree 的元数据写白名单（ADR-0163 D8 补充）。
 *
 * worktree 的 cwd 里 `.git` 是**文件**（`gitdir: …`），git 真正写的是主仓库的 `.git`：
 * 各自的 `worktrees/<name>/`（index / HEAD / COMMIT_EDITMSG / logs/HEAD）与共享的
 * `objects` / `refs` / `logs` / `packed-refs`。它们全在 cwd 锚点之外，默认的
 * 「锚点 + 缓存白名单」写白名单会让 `git commit` 一律撞 `index.lock: Operation not permitted`。
 *
 * 加白是**窄的**：只放行 git 自己需要的元数据路径，绝不整体放行主仓库 `.git`——
 * 否则 `config`（core.hooksPath / fsmonitor）与 `hooks/` 会立刻变成提权跳板
 * （内置硬 deny 与上游 mandatory deny 都以 cwd 为锚点，管不到锚点外的 `.git`）。
 * `--separate-git-dir` 同样把元数据放在锚点外，按同一条规则处理（`commonDir === gitDir`）。
 */

import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { canonicalize } from './paths.js';

export interface WorktreeGitMeta {
	/** 本 worktree 的私有 gitdir（含 index / HEAD / 提交信息）。 */
	gitDir: string;
	/** 共享对象库所在的 commondir（普通仓库等于 gitDir）。 */
	commonDir: string;
	/** 需要放进 `allowWrite` 的路径（已 canonicalize）。 */
	allowWrite: string[];
	/** 必须放进 `denyWrite` 的路径：worktree 侧的 config.worktree（可设 core.hooksPath）。 */
	denyWrite: string[];
}

function readText(file: string): string | undefined {
	try {
		return readFileSync(file, 'utf8');
	} catch {
		return undefined;
	}
}

function resolveCommonDir(gitDir: string): string {
	const raw = readText(join(gitDir, 'commondir'))?.trim();
	if (!raw) return gitDir;
	return canonicalize(resolve(gitDir, raw));
}

/**
 * 解析 cwd 的 git 元数据位置；普通仓库（`.git` 是目录）或解析失败返回 `undefined`。
 *
 * 只看 `.git` 是不是**文件**：目录形态（锚点内的普通仓库 / 子目录）不需要额外加白，
 * 越界读 `.git` 内容失败也不该把策略弄崩，按「未检测到」处理（fail-safe：不放权）。
 */
export function resolveWorktreeGitMeta(cwd: string): WorktreeGitMeta | undefined {
	const dotGit = join(cwd, '.git');
	try {
		if (!statSync(dotGit).isFile()) return undefined;
	} catch {
		return undefined;
	}
	const match = /^gitdir:\s*(.+)$/m.exec(readText(dotGit) ?? '');
	const rawGitDir = match?.[1].trim();
	if (!rawGitDir) return undefined;

	const gitDir = canonicalize(resolve(cwd, rawGitDir));
	const commonDir = resolveCommonDir(gitDir);
	// `commonDir === gitDir` 时（`--separate-git-dir`）gitData 下同样有 hooks/config → 一并 deny。
	const allowWrite = [
		gitDir,
		join(commonDir, 'objects'),
		join(commonDir, 'refs'),
		join(commonDir, 'logs'),
		join(commonDir, 'packed-refs'),
	];
	const denyWrite = [
		join(gitDir, 'config'),
		join(gitDir, 'config.worktree'),
		join(commonDir, 'hooks'),
		join(commonDir, 'config'),
	];
	return { gitDir, commonDir, allowWrite, denyWrite };
}
