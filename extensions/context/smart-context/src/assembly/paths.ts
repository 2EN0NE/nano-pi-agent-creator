/**
 * 装配的路径与家族推导。
 *
 * 锚点规则（ADR-0129 D1 后果 / ADR-0113 D9 同类教训）：指导包与 `mapping.json`
 * 随代码入库，解析基准是 **repoRoot**，不是会话 cwd —— 否则每个 worktree 各持一份、
 * 主仓库的声明在成员 worktree 里静默不可见。
 */

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

/** 仓库根：用 `--git-common-dir` 的父目录（worktree 内也有效；`--show-toplevel` 会返回 worktree 自身） */
export function repoRootFor(cwd: string): string {
	try {
		const commonDir = execFileSync(
			'git',
			['rev-parse', '--path-format=absolute', '--git-common-dir'],
			{ cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
		).trim();
		if (commonDir) return join(commonDir, '..');
	} catch {
		// 非 git 仓库（离线包、临时目录）：退回 cwd，不阻断装配
	}
	return cwd;
}

export function guidanceRoot(repoRoot: string): string {
	return join(repoRoot, 'docs', 'model-guidance');
}

export function mappingFile(repoRoot: string): string {
	return join(guidanceRoot(repoRoot), 'mapping.json');
}

/**
 * 模型 id → 家族键：取首个字母段。
 *
 * `claude-opus-4-8-v4-pro` → `claude`；`deepseek-v4.1-flash` → `deepseek`；
 * `gpt-6-luna` → `gpt`。家族键才是稳定维度（模型 id 会升级换代）。
 */
export function familyOf(modelId: string): string {
	const m = /^[a-z]+/i.exec(modelId ?? '');
	return (m?.[0] ?? 'unknown').toLowerCase();
}
