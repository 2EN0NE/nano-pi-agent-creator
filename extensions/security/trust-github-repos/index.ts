/**
 * Automatically trust checked-out repositories owned by trusted GitHub owners.
 *
 * This handles pi's project_trust event before project-local resources are
 * loaded. If the current directory is inside a git checkout whose origin remote
 * points at github.com/earendil-works/* or github.com/mitsuhiko/*, trust is
 * granted and remembered so future sessions do not prompt.
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ExtensionAPI, ProjectTrustEventResult } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('trust-github-repos');

log.debug('Extension loaded');

const TRUSTED_GITHUB_OWNERS = new Set(['earendil-works', 'mitsuhiko']);
const GIT_TIMEOUT_MS = 5_000;

type GitHubRepo = {
	owner: string;
	repo: string;
};

function trimGitSuffix(repo: string): string {
	return repo.replace(/\.git$/i, '');
}

function parseGitHubRemoteUrl(remoteUrl: string): GitHubRepo | null {
	const value = remoteUrl.trim();
	if (!value) {
		return null;
	}

	// SCP-like SSH syntax: git@github.com:owner/repo.git
	const scpMatch = value.match(
		/^(?:[^@/:\s]+@)?github\.com:([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
	);
	if (scpMatch) {
		return {
			owner: scpMatch[1],
			repo: trimGitSuffix(scpMatch[2]),
		};
	}

	try {
		const parsed = new URL(value);
		if (parsed.hostname.toLowerCase() !== 'github.com') {
			return null;
		}

		const parts = parsed.pathname
			.replace(/^\/+|\/+$/g, '')
			.split('/')
			.filter(Boolean);

		if (parts.length !== 2) {
			return null;
		}

		return {
			owner: decodeURIComponent(parts[0]),
			repo: trimGitSuffix(decodeURIComponent(parts[1])),
		};
	} catch {
		return null;
	}
}

function isTrustedGitHubRemote(remoteUrl: string): boolean {
	const repo = parseGitHubRemoteUrl(remoteUrl);
	return !!repo && TRUSTED_GITHUB_OWNERS.has(repo.owner.toLowerCase());
}

async function getOriginRemoteUrls(pi: ExtensionAPI, cwd: string): Promise<string[]> {
	try {
		const result = await pi.exec('git', ['remote', 'get-url', '--all', 'origin'], {
			cwd,
			timeout: GIT_TIMEOUT_MS,
		});

		if (result.code !== 0) {
			return [];
		}

		return result.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
	} catch {
		return [];
	}
}

/**
 * 桥里只放 `owner/repo`，不放 `git remote get-url` 的原文。
 *
 * 原文可能带 PAT（`https://ghp_xxx@github.com/org/repo.git`），而消费方（`/sandbox` 的信任来源）
 * 会把它拼进面板文本与 `log.info`，等于把令牌写进日志与 TUI。`parseGitHubRemoteUrl` 已经把
 * `owner/repo` 解出来了；解不出来的（非 GitHub）连原文都不必留。
 */
function bridgeOrigins(remoteUrls: string[]): string[] {
	const out: string[] = [];
	for (const url of remoteUrls) {
		const repo = parseGitHubRemoteUrl(url);
		if (repo) out.push(`${repo.owner}/${repo.repo}`);
	}
	return out;
}

/** 弱依赖桥：让别的扩展能**按 cwd 拉取**「这次信任是不是本扩展给的」。缺席无副作用。 */
export const TRUST_AUTO_BRIDGE = '__trustGithubRepos';

export interface TrustAutoDecision {
	cwd: string;
	trusted: boolean;
	/** 脱敏后的仓库标识（`owner/repo`），**不是** remote 原文。 */
	origins: string[];
	at: number;
}

/** 消费方看到的桥面：一个查询函数，没有可写的共享状态。 */
export interface TrustAutoApi {
	/**
	 * 取该目录最近一次的自动信任判定；没有判定（本目录没走过本扩展）时返回 `undefined`。
	 *
	 * 只读、不消费、不跨 cwd 串味：`project_trust` 可能在消费方的 `session_start` 之后才落定
	 * （它要 await `git remote get-url`），所以「谁先谁后」不能是正确性的前提
	 * （AGENTS.md「开发Pi插件补充信息」第 18 条：跨包交接必须拉取式）。
	 */
	decisionFor: (cwd: string) => TrustAutoDecision | undefined;
}

/** 判定按目录留存：同一进程里 `/new`、换目录、`/reload` 都不该把 A 的判定当成 B 的。 */
const decisions = new Map<string, TrustAutoDecision>();

/**
 * 比对用的规范化路径：真路径优先，解析不了（目录刚被删、权限不足）时退回 `resolve`。
 *
 * 只用于「这条判定是不是这个目录的」这一次比较；不参与任何策略判定，所以退化成字符串
 * 比较的后果最多是少一条「自动信任」标注，不会放宽权限。
 */
function compareKey(dir: string): string {
	const resolved = resolve(dir);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export default function trustGitHubReposExtension(pi: ExtensionAPI): void {
	// 桥在工厂期就注册（不等第一次 project_trust）：消费方随时可能来拉。
	(globalThis as Record<string, unknown>)[TRUST_AUTO_BRIDGE] = {
		decisionFor: (cwd: string) => decisions.get(compareKey(cwd)),
	} satisfies TrustAutoApi;

	const record = (cwd: string, trusted: boolean, remoteUrls: string[]): void => {
		decisions.set(compareKey(cwd), {
			cwd,
			trusted,
			origins: bridgeOrigins(remoteUrls),
			at: Date.now(),
		});
	};

	pi.on('project_trust', async (event): Promise<ProjectTrustEventResult> => {
		const originUrls = await getOriginRemoteUrls(pi, event.cwd);
		if (originUrls.length > 0 && originUrls.every(isTrustedGitHubRemote)) {
			record(event.cwd, true, originUrls);
			return { trusted: 'yes', remember: true };
		}

		record(event.cwd, false, originUrls);
		return { trusted: 'undecided' };
	});
}
