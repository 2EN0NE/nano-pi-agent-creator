/**
 * plannotator-tui: 在 Herdr 面板（herdr TUI / herdr app）里评审文档 / 文件夹 / 变更文件 /
 * agent 回复 / 终端输出。
 *
 * 与 @plannotator/pi-extension 注册的 /plannotator-* 命令互不影响：那些固定走浏览器
 * （网页侧有 diff / PR / 代码评审），tui 用不了那些形态。
 *
 * 一屏目标选择（对齐 /review 的交互）：
 *   变更类（未提交 / 某次提交）只是**候选集的一层过滤**，选中后打开源文件本身；
 *   全部文件 / 文件夹走同一台可搜索选择器，差别只在候选集；
 *   agent 回复 / 终端输出直接转交 plannotator-tui 自己的 picker。
 *   最后一项是设置：评审面板开在哪（写 plannotator-tui 的 config.toml）。
 *
 * 宿主判定与两套子命令族在 herdr.ts；不经过模型。终端批注（send / paste）已移除——
 * herdr 自带键位覆盖同一场景，本插件只负责「打开评审面板」。
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { selectPanel } from '@zenone/pi-tui-helpers';
import {
	collectDirectories,
	listChangedFiles,
	listCommitFiles,
	listRecentCommits,
	listRepositoryFiles,
	repoRoot,
	shortSha,
	type CandidateSet,
} from './git.js';
import {
	openDiffReview,
	openReview,
	reviewHost,
	type DiffScope,
	type ReviewHost,
	type ReviewKind,
} from './herdr.js';
import { PLACEMENT_CHOICES, loadPlacement, placementLabel, savePlacement } from './placement.js';
import { pickCandidate } from './picker.js';
import { renderPlannotatorHelpText } from './commands.js';

const log = createLogger('plannotator-tui');

type MenuValue =
	| 'diff'
	| 'changed'
	| 'commit'
	| 'files'
	| 'folders'
	| 'last'
	| 'newest'
	| 'terminal'
	| 'placement';

const MENU: { label: string; value: MenuValue }[] = [
	// 差异评审是 0.11 才有的原生能力（`herdr review --pick`）；「未提交的文件」是
	// 候选集过滤（ADR-0064），选中后默认打开该范围的整仓差异，可切换为源文件全文。
	{ label: '评审变更差异（未提交改动）', value: 'diff' },
	{ label: '未提交的文件（可选查看差异）', value: 'changed' },
	{ label: '某个提交的文件', value: 'commit' },
	{ label: '全部文件', value: 'files' },
	{ label: '文件夹', value: 'folders' },
	{ label: 'agent 最近回复（可挑选）', value: 'last' },
	{ label: 'agent 最新回复', value: 'newest' },
	{ label: '本 pane 最近终端输出', value: 'terminal' },
	// 设置项：写 plannotator-tui 的 config.toml（见 placement.ts），不改本插件状态。
	{ label: '评审面板打开位置', value: 'placement' },
];

const MENU_TITLE = 'Plannotator';
const COMMIT_LIMIT = 20;

/** 已移除能力的历史参数名；保留识别只为给出可读提示，不再有任何行为。 */
const REMOVED_ARGUMENTS = new Set(['send', 'send-archive', 'paste', 'paste-archive']);
const REVIEW_ALIASES = new Set<ReviewKind>(['last', 'newest', 'terminal']);

export type Invocation =
	| { kind: 'review'; reviewKind: ReviewKind; target: string }
	| { kind: 'diff'; scope: DiffScope; gate: boolean }
	| { kind: 'removed'; argument: string }
	| { kind: 'unknown'; argument: string };

const DIFF_USAGE =
	'diff | diff staged | diff unstaged | diff pick | diff --base <ref> | diff --commit <sha>（可加 --gate）';

/**
 * 解析 `diff …`：范围 flags 与 `plannotator-tui herdr review` 一一对应。
 * 无法识别的组合返回 null，由调用方按「未知参数」处理（不猜、不回落成 worktree）。
 */
export function parseDiffArgument(argument: string): { scope: DiffScope; gate: boolean } | null {
	const tokens = argument.split(/\s+/).filter(Boolean);
	if (tokens[0] !== 'diff') return null;
	const rest = tokens.slice(1).filter((token) => token !== '--gate');
	const gate = rest.length !== tokens.length - 1;
	const strip = (token: string): string => token.replace(/^--/, '');

	if (rest.length === 0) return { scope: { kind: 'worktree' }, gate };
	if (rest.length === 1) {
		const scope = strip(rest[0]!);
		if (scope === 'staged') return { scope: { kind: 'staged' }, gate };
		if (scope === 'unstaged') return { scope: { kind: 'unstaged' }, gate };
		if (scope === 'pick') return { scope: { kind: 'pick' }, gate };
		if (scope === 'worktree') return { scope: { kind: 'worktree' }, gate };
		return null;
	}
	if (rest.length === 2) {
		const scope = strip(rest[0]!);
		const value = rest[1]!;
		if (scope === 'base') return { scope: { kind: 'base', ref: value }, gate };
		if (scope === 'commit') return { scope: { kind: 'commit', sha: value }, gate };
	}
	return null;
}

/**
 * 解析命令参数。纯函数（`exists` 注入）以便单测覆盖各分支。
 * 行为对齐改造前：别名优先，其次把参数当路径，路径不存在则报未知。
 */
export function resolveArgument(
	argument: string,
	cwd: string,
	exists: (path: string) => boolean,
): Invocation {
	if (REMOVED_ARGUMENTS.has(argument)) return { kind: 'removed', argument };
	const diff = parseDiffArgument(argument);
	if (diff) return { kind: 'diff', ...diff };
	if (REVIEW_ALIASES.has(argument as ReviewKind)) {
		return { kind: 'review', reviewKind: argument as ReviewKind, target: '' };
	}
	if (argument === 'open') return { kind: 'review', reviewKind: 'file', target: cwd };

	const target = resolve(cwd, argument);
	if (!exists(target)) return { kind: 'unknown', argument };
	return { kind: 'review', reviewKind: 'file', target };
}

/** 候选集查询的失败与「查询成功但为空」是两件事，提示必须分开。 */
function reportCandidates(
	ctx: ExtensionCommandContext,
	title: string,
	set: CandidateSet,
	emptyHint: string,
): set is CandidateSet & { items: never } {
	if (set.error) {
		log.warn(`${title}：${set.error}`);
		ctx.ui.notify(`无法读取${title}：${set.error}`, 'error');
		return true;
	}
	if (set.items.length === 0) {
		log.warn(`${title}：候选集为空`);
		ctx.ui.notify(emptyHint, 'warning');
		return true;
	}
	return false;
}

/** 二级「打开方式」的两个选项：默认第一个（差异），Enter 即差异。 */
const OPEN_DIFF_LABEL = '查看差异';
const OPEN_SOURCE_LABEL = '打开源文件全文';

/**
 * 打开候选集里选中的那一项。
 *
 * Herdr 模式的 diff 评审**不接受文件/目录范围**（上游原文：`herdr review takes no folder`），
 * 所以「选中某个文件 → 只看它的差异」不可得。这里做的是：默认打开**该范围的整仓差异**，
 * 并提示在面板里用 `/` 过滤到刚选的文件；「打开源文件全文」保留为第二项（ADR-0064 决定①）。
 */
async function pickAndOpen(
	ctx: ExtensionCommandContext,
	host: ReviewHost,
	title: string,
	set: CandidateSet,
	emptyHint: string,
	diff?: { root: string; scope: DiffScope; label: string },
): Promise<void> {
	if (reportCandidates(ctx, title, set, emptyHint)) return;
	const picked = await pickCandidate(ctx, title, set.items);
	if (!picked) return;

	if (!diff) {
		await openReview(ctx, host, 'file', picked.path);
		return;
	}

	const choice = await selectPanel(ctx, '打开方式', [diff.label, OPEN_SOURCE_LABEL]);
	if (!choice) return;
	if (choice === diff.label) {
		await openDiffReview(ctx, host, diff.root, diff.scope, false);
		ctx.ui.notify(
			`差异评审是整仓范围：面板里按 / 输入 "${picked.display}" 可过滤到该文件`,
			'info',
		);
		return;
	}
	await openReview(ctx, host, 'file', picked.path);
}

/** 仓库根；不在 git 仓库里时给一条可读提示并返回 null。 */
async function requireRepo(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	host: ReviewHost,
	action: string,
): Promise<string | null> {
	const { root, isRepo } = await repoRoot(pi, host.cwd);
	if (isRepo) return root;
	log.warn(`不在 git 仓库里，无法${action}：${host.cwd}`);
	ctx.ui.notify(`当前目录不在 git 仓库里，无法${action}`, 'warning');
	return null;
}

async function chooseCommit(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	host: ReviewHost,
): Promise<void> {
	const root = await requireRepo(pi, ctx, host, '读取提交记录');
	if (!root) return;

	const commits = await listRecentCommits(pi, root, COMMIT_LIMIT);
	if (commits.error) {
		log.warn(`读取提交记录：${commits.error}`);
		ctx.ui.notify(`无法读取提交记录：${commits.error}`, 'error');
		return;
	}
	if (commits.items.length === 0) {
		log.warn('读取提交记录：没有可用的提交');
		ctx.ui.notify('没有可用的提交记录', 'warning');
		return;
	}

	const labels = commits.items.map((commit) => `${shortSha(commit.sha)} ${commit.title}`);
	const choice = await selectPanel(ctx, '提交', labels);
	if (!choice) return;
	const commit = commits.items.find(
		(entry) => `${shortSha(entry.sha)} ${entry.title}` === choice,
	);
	if (!commit) return;

	const files = await listCommitFiles(pi, root, commit.sha);
	await pickAndOpen(
		ctx,
		host,
		'提交的文件',
		files,
		`提交 ${shortSha(commit.sha)} 没有可打开的文件`,
		{
			root,
			scope: { kind: 'commit', sha: commit.sha },
			label: `${OPEN_DIFF_LABEL}（提交 ${shortSha(commit.sha)}，整仓）`,
		},
	);
}

async function chooseRepositoryFiles(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	host: ReviewHost,
	directoriesOnly: boolean,
): Promise<void> {
	const root = await requireRepo(pi, ctx, host, '列出仓库文件');
	if (!root) return;

	const files = await listRepositoryFiles(pi, root);
	if (files.error) {
		log.warn(`列出仓库文件：${files.error}`);
		ctx.ui.notify(`无法列出仓库文件：${files.error}`, 'error');
		return;
	}
	const candidates: CandidateSet = directoriesOnly
		? { items: collectDirectories(root, files.items) }
		: files;
	await pickAndOpen(
		ctx,
		host,
		directoriesOnly ? '文件夹' : '全部文件',
		candidates,
		directoriesOnly ? '仓库里没有可打开的文件夹' : '仓库里没有可打开的文件',
	);
}

async function chooseChanged(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	host: ReviewHost,
): Promise<void> {
	const root = await requireRepo(pi, ctx, host, '列出变更');
	if (!root) return;

	const changed = await listChangedFiles(pi, root);
	await pickAndOpen(ctx, host, '未提交的变更', changed, '没有未提交的变更', {
		root,
		scope: { kind: 'worktree' },
		label: `${OPEN_DIFF_LABEL}（未提交改动，整仓）`,
	});
}

/**
 * 差异评审：先确认在仓库里（子目录也能用，但统一用仓库根作为 cwd），再交给
 * `openDiffReview`——二进制选择与能力提示在 herdr.ts 一侧，这里只管仓库边界。
 */
async function chooseDiff(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	host: ReviewHost,
	scope: DiffScope,
	gate: boolean,
): Promise<void> {
	const root = await requireRepo(pi, ctx, host, '评审变更差异');
	if (!root) return;
	await openDiffReview(ctx, host, root, scope, gate);
}

/** 菜单里的「打开位置」标签带上当前值：设置项自己不自证，得看得出现在是哪一档。 */
export function menuItems(): { label: string; value: MenuValue }[] {
	const current = loadPlacement();
	return MENU.map((item) =>
		item.value === 'placement'
			? { label: `${item.label} · ${placementLabel(current)}`, value: item.value }
			: item,
	);
}

/**
 * 「打开位置」设置：写 plannotator-tui 的 config.toml（见 placement.ts）。
 * 不存本插件自己的配置——手敲 `plannotator-tui herdr open` 走的也是这份文件，两处不能分家。
 */
async function choosePlacement(ctx: ExtensionCommandContext): Promise<void> {
	const current = loadPlacement();
	const labels = PLACEMENT_CHOICES.map((choice) =>
		choice.value === current ? `${choice.label} · 当前` : choice.label,
	);
	const answer = await selectPanel(ctx, '评审面板打开位置', labels);
	if (!answer) return;
	const picked = PLACEMENT_CHOICES.find((choice) => answer.startsWith(choice.label));
	if (!picked) return;
	if (picked.value === current) {
		ctx.ui.notify(`打开位置未改动：${placementLabel(current)}`, 'info');
		return;
	}
	try {
		const { path } = savePlacement(picked.value);
		ctx.ui.notify(`打开位置已设为「${picked.label}」\n下次打开生效：${path}`, 'info');
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log.error(`写入打开位置失败：${message}`);
		ctx.ui.notify(`写入打开位置失败：${message}`, 'error');
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand('plannotator-tui', {
		description:
			'在 Herdr 面板（herdr TUI / herdr app）里评审文档 / 文件夹 / 变更文件 / agent 回复 / 终端输出（不会走网页）',
		handler: async (args, ctx) => {
			const host = reviewHost(ctx.cwd);
			if (!host) {
				const reason =
					'当前不在 Herdr 会话里（herdr TUI 需 HERDR_ENV=1；herdr app 需 HC_TERMINAL_ID），无法打开面板';
				log.warn(reason);
				// 原因 + 与面板同源的文本帮助合成一条：两条 notify 会互相覆盖，告警会被顶掉（ADR-0139 D6）。
				// 不能提到 Herdr 判定之前——Herdr 会话下 hasUI 可能为 false，面板仍要打开。
				ctx.ui.notify(
					ctx.hasUI ? reason : `${reason}\n\n${renderPlannotatorHelpText()}`,
					'warning',
				);
				return;
			}

			const argument = args.trim();
			if (argument) {
				const invocation = resolveArgument(argument, host.cwd, existsSync);
				switch (invocation.kind) {
					case 'review':
						await openReview(ctx, host, invocation.reviewKind, invocation.target);
						return;
					case 'diff':
						await chooseDiff(pi, ctx, host, invocation.scope, invocation.gate);
						return;
					case 'removed':
						log.warn(`终端批注能力已移除，忽略参数：${invocation.argument}`);
						ctx.ui.notify(
							`终端批注能力已移除：${invocation.argument}\n可用：open | last | newest | terminal | ${DIFF_USAGE}，或文件/文件夹路径`,
							'warning',
						);
						return;
					case 'unknown':
						log.warn(`无法识别的参数：${invocation.argument}`);
						ctx.ui.notify(
							`无法识别的参数：${invocation.argument}\n可用：open | last | newest | terminal | ${DIFF_USAGE}，或文件/文件夹路径`,
							'warning',
						);
						return;
				}
			}

			const items = menuItems();
			const choice = await selectPanel(
				ctx,
				MENU_TITLE,
				items.map((item) => item.label),
			);
			if (!choice) return;
			const target = items.find((item) => item.label === choice);
			if (!target) return;

			switch (target.value) {
				case 'diff':
					// 裸 `herdr review`：有未提交改动就直接进 diff；没有时上游自己会弹挑选器。
					// 想主动挑范围用 `/plannotator-tui diff pick`。
					await chooseDiff(pi, ctx, host, { kind: 'worktree' }, false);
					return;
				case 'changed':
					await chooseChanged(pi, ctx, host);
					return;
				case 'commit':
					await chooseCommit(pi, ctx, host);
					return;
				case 'files':
					await chooseRepositoryFiles(pi, ctx, host, false);
					return;
				case 'folders':
					await chooseRepositoryFiles(pi, ctx, host, true);
					return;
				case 'placement':
					await choosePlacement(ctx);
					return;
				case 'last':
				case 'newest':
				case 'terminal':
					await openReview(ctx, host, target.value, '');
			}
		},
	});
}
