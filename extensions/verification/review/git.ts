import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('review');

// ═══════════════════════════════════════════════════════════════════════════
// git 辅助（与合并前完全一致）
// ═══════════════════════════════════════════════════════════════════════════

export async function getMergeBase(pi: ExtensionAPI, branch: string): Promise<string | null> {
	try {
		const { stdout: upstream, code: upstreamCode } = await pi.exec('git', [
			'rev-parse',
			'--abbrev-ref',
			`${branch}@{upstream}`,
		]);
		if (upstreamCode === 0 && upstream.trim()) {
			const { stdout: mergeBase, code } = await pi.exec('git', [
				'merge-base',
				'HEAD',
				upstream.trim(),
			]);
			if (code === 0 && mergeBase.trim()) return mergeBase.trim();
		}
		const { stdout: mergeBase, code } = await pi.exec('git', ['merge-base', 'HEAD', branch]);
		if (code === 0 && mergeBase.trim()) return mergeBase.trim();
		return null;
	} catch {
		return null;
	}
}

export async function getLocalBranches(pi: ExtensionAPI): Promise<string[]> {
	const { stdout, code } = await pi.exec('git', ['branch', '--format=%(refname:short)']);
	if (code !== 0) return [];
	return stdout
		.trim()
		.split('\n')
		.filter((b) => b.trim());
}

/**
 * `%aI`（严格 ISO 8601）→ `MM-DD HH:mm`（本地时区）。
 *
 * 非当年补年份（`YYYY-MM-DD HH:mm`）：列表上限 1000 条（ADR-0121 D5），跨年是常态，
 * 只留 `MM-DD` 会让 2024/2025 的同一天同一分钟渲染成完全同一行，正好毁掉「选锚点」的判据。
 *
 * 解析失败返回空串（由 `formatCommitLabel()` 退化成不带时间的单段文案），
 * 但必须 `log.warn` 留痕：否则线上表现只是「有的行没时间」，无从归因。
 */
export function formatCommitTime(iso: string): string {
	const t = new Date(iso);
	if (Number.isNaN(t.getTime())) {
		log.warn('提交时间解析失败（git 的 aI 字段不是 ISO 8601？）: %s', iso);
		return '';
	}
	const pad = (n: number) => String(n).padStart(2, '0');
	const monthDay = `${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
	return t.getFullYear() === new Date().getFullYear()
		? monthDay
		: `${t.getFullYear()}-${monthDay}`;
}

/** `git log` 记录分隔符（`--pretty` 里写成 0x1f 字符）：备注可含空格，字段边界不能靠空白字符猜。 */
export const COMMIT_FIELD_SEP = '\x1f';

/**
 * 读最近的提交。
 *
 * 返回 `null` 表示**读取失败**（`git log` 非零退出），与「成功但没有提交」（`[]`）区分开：
 * 调用方若把两者混为「到底了」，一次 git 失败就会变成确定性的假结论且永久禁掉重试。
 */
export async function getRecentCommits(
	pi: ExtensionAPI,
	limit: number = 10,
	skip: number = 0,
): Promise<Array<{ sha: string; title: string; time: string }> | null> {
	// 用 `--pretty` 而非 `--oneline`：后者只有 `%H` + `%s`，拿不到 `%aI`（时间）；
	// 而 `%x1f` 让三个字段的边界与备注内容无关。
	const args = ['log', '--pretty=format:%H%x1f%aI%x1f%s', '-n', `${limit}`];
	if (skip > 0) args.push(`--skip=${skip}`);
	const { stdout, stderr, code } = await pi.exec('git', args);
	if (code !== 0) {
		log.warn('git log 失败（code=%d, skip=%d）: %s', code, skip, (stderr || stdout).trim());
		return null;
	}
	return stdout
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line)
		.map((line) => {
			const [sha = '', iso = '', ...rest] = line.split(COMMIT_FIELD_SEP);
			return { sha, title: rest.join(COMMIT_FIELD_SEP), time: formatCommitTime(iso) };
		});
}

export async function hasUncommittedChanges(pi: ExtensionAPI): Promise<boolean> {
	const { stdout, code } = await pi.exec('git', ['status', '--porcelain']);
	return code === 0 && stdout.trim().length > 0;
}

export async function hasPendingChanges(pi: ExtensionAPI): Promise<boolean> {
	const { stdout, code } = await pi.exec('git', ['status', '--porcelain']);
	if (code !== 0) return false;
	const lines = stdout
		.trim()
		.split('\n')
		.filter((line) => line.trim());
	const trackedChanges = lines.filter((line) => !line.startsWith('??'));
	return trackedChanges.length > 0;
}

export function parsePrReference(ref: string): number | null {
	const trimmed = ref.trim();
	const num = parseInt(trimmed, 10);
	if (!isNaN(num) && num > 0) return num;
	const urlMatch = trimmed.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/);
	if (urlMatch) return parseInt(urlMatch[1], 10);
	return null;
}

export async function getPrInfo(
	pi: ExtensionAPI,
	prNumber: number,
): Promise<{ baseBranch: string; title: string; headBranch: string } | null> {
	const { stdout, code } = await pi.exec('gh', [
		'pr',
		'view',
		String(prNumber),
		'--json',
		'baseRefName,title,headRefName',
	]);
	if (code !== 0) return null;
	try {
		const data = JSON.parse(stdout);
		return { baseBranch: data.baseRefName, title: data.title, headBranch: data.headRefName };
	} catch {
		return null;
	}
}

export async function checkoutPr(
	pi: ExtensionAPI,
	prNumber: number,
): Promise<{ success: boolean; error?: string }> {
	log.info('Checking out PR #%d', prNumber);
	const { stdout, stderr, code } = await pi.exec('gh', ['pr', 'checkout', String(prNumber)]);
	if (code !== 0) {
		log.warn('PR checkout failed: #%d — %s', prNumber, (stderr || stdout).trim());
		return { success: false, error: stderr || stdout || '检出 PR 失败' };
	}
	log.info('PR #%d checked out successfully', prNumber);
	return { success: true };
}

export async function getCurrentBranch(pi: ExtensionAPI): Promise<string | null> {
	const { stdout, code } = await pi.exec('git', ['branch', '--show-current']);
	if (code === 0 && stdout.trim()) return stdout.trim();
	return null;
}

export async function getHeadSha(pi: ExtensionAPI): Promise<string | undefined> {
	const { stdout, code } = await pi.exec('git', ['rev-parse', 'HEAD']);
	return code === 0 && stdout.trim() ? stdout.trim() : undefined;
}

export async function getDefaultBranch(pi: ExtensionAPI): Promise<string> {
	const { stdout, code } = await pi.exec('git', [
		'symbolic-ref',
		'refs/remotes/origin/HEAD',
		'--short',
	]);
	if (code === 0 && stdout.trim()) return stdout.trim().replace('origin/', '');
	const branches = await getLocalBranches(pi);
	if (branches.includes('main')) return 'main';
	if (branches.includes('master')) return 'master';
	return 'main';
}
