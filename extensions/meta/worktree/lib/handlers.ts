/**
 * pi-worktree — 命令处理器
 */
import { appendFact, makeFact } from '@zenone/pi-journal';
import { createLogger } from '@zenone/pi-logger';
import { basename } from 'node:path';
import { spawnSync, spawn, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { MergeStrategy } from '../types.js';
import {
	getCurrentBranch,
	execCheckoutBranch,
	execRebase,
	findInProgressDir,
	getConflictFiles,
	getMergeSourceBranch,
	isRebaseConflictPaused,
	popWorktreeStash,
	getRemoteAheadBehind,
	getAheadBehind,
} from './git.js';
import { MAIN_CHECKOUT_NAME, resolveTargetBranch, TargetResolutionError } from './target.js';
import {
	createWorktree,
	removeWorktree,
	deleteWorktreeBranch,
	pickAvailableName,
	findMergedWorktrees,
} from './worktree.js';
import {
	getManagedWorktrees,
	resolveWorktreePath,
	getRepoRoot,
	isWorktreeCwd,
	getNameFromCwd,
} from './paths.js';
import {
	showWorktreeTui,
	showOperationSubmenu,
	askSessionStrategy,
	askDeleteLeaveChoice,
	askSymlinkTargetsPanel,
	askMergeStrategy,
	askMergeTarget,
	promptWorktreeName,
	confirmDelete,
	confirmRebaseFF,
	confirmForceDelete,
	askBranchDelete,
	showConflictPanel,
	showPostMergeGuide,
	showMergeSuccessPanel,
	showMergeFailurePanel,
	buildConflictResolvePrompt,
	buildMergeAdvicePrompt,
} from './ui.js';
import { buildGroupRows } from './group-ui.js';
import { loadGroups, takeNewGroupWarnings } from './groups.js';
import {
	switchToSession,
	findExistingSession,
	createSession,
	cloneSession,
	hasClonedSession,
	findClonedSessionFile,
	resolveSessionDir,
} from './session.js';

const log = createLogger('pi-worktree');

/** 由 index.ts 注入的 ExtensionAPI，用于 sendUserMessage 等（命令 handler 的 ctx 无此能力）。 */
let _pi: any;

export function setWorktreePi(pi: any): void {
	_pi = pi;
}

// ═══════════════════════════════════════════
// 入参解析
// ═══════════════════════════════════════════

function parseArgs(input: string): { command: string; flags: Record<string, string> } {
	const trimmed = input.trim();
	const parts = trimmed ? trimmed.split(/\s+/) : [];
	const command = parts.length > 0 ? parts[0] : '';
	const flags: Record<string, string> = {};
	const extraPositional: string[] = [];
	for (let i = 1; i < parts.length; i++) {
		if (parts[i].startsWith('--')) {
			const key = parts[i].slice(2);
			flags[key] = parts[i + 1] && !parts[i + 1].startsWith('--') ? parts[++i] : '';
		} else if (flags._positional) {
			extraPositional.push(parts[i]);
		} else {
			flags._positional = parts[i];
		}
	}
	if (extraPositional.length > 0) {
		flags._extraPositional = extraPositional.join(',');
	}
	return { command, flags };
}

// ═══════════════════════════════════════════
// 命令配置
// ═══════════════════════════════════════════

export const COMMANDS = [
	'create [--name <n>]',
	'use <name>  or  main',
	'list',
	'delete <name>',
	'merge [--source <n>] [--target <b>] [--strategy <merge|squash|rebase-ff>]',
	'rebase [--source <n>] [--target <b>]',
	'sync <name>  (alias for rebase)',
	'continue',
	'abort',
	'status',
	'clean [--dry-run]',
	'prune [--dry-run]',
	'shell',
	'widget <on|off>',
	'group <list|create|merge|sync|new|edit|delete> [<组名>] [--members a,b]',
];

export function formatHelp(): string {
	return [
		'Usage: /worktree <command> [options]',
		'',
		'Commands:',
		...COMMANDS.map((c) => `  ${c}`),
		'',
		'  (no args)  open interactive switcher panel',
		'',
		'Names are auto-assigned from zodiac+star pool (e.g. Aries-Hamal)',
		'unless --name is given. Branch is always wt/<name>.',
		'Worktrees created outside the repo in <repo>-worktrees/ directory.',
		'',
		'Branches (local-first): create/rebase/merge resolve the target branch from',
		'  --from/--target → group baseRef → repo default branch (local) → current HEAD,',
		'and never guess. Local refs only; add `origin/<b>` explicitly to use a remote ref.',
	].join('\n');
}

// ═══════════════════════════════════════════
// 获取当前身份
// ═══════════════════════════════════════════

export interface RepoContext {
	repoRoot: string;
	currentName: string | null; // null = main, string = worktree name
	isWorktree: boolean;
	errorMsg: string;
}

export function getRepoContext(cwd: string): RepoContext {
	const repoRoot = getRepoRoot(cwd);
	if (!repoRoot) {
		return {
			repoRoot: '',
			currentName: null,
			isWorktree: false,
			errorMsg: 'Not inside a git repository.',
		};
	}
	if (isWorktreeCwd(cwd, repoRoot)) {
		const name = getNameFromCwd(cwd, repoRoot);
		return {
			repoRoot,
			currentName: name,
			isWorktree: true,
			errorMsg: '',
		};
	}
	return {
		repoRoot,
		currentName: null,
		isWorktree: false,
		errorMsg: '',
	};
}

// ═══════════════════════════════════════════
// 主调度
// ═══════════════════════════════════════════

export async function handleWorktreeCommand(
	args: string,
	ctx: any,
	_sessionId?: string,
): Promise<void> {
	const { command, flags } = parseArgs(args);
	const repoRoot = getRepoRoot(ctx.cwd);

	if (!repoRoot) {
		ctx.ui.notify('Not inside a git repository.', 'error');
		return;
	}

	// 显式 help：始终显示帮助文本
	if (command === 'help') {
		ctx.ui.notify(formatHelp(), 'info');
		return;
	}

	// 无参数：在 TUI 模式下显示切换器面板，否则显示帮助
	if (command === '') {
		if (!ctx.hasUI) {
			ctx.ui.notify(formatHelp(), 'info');
			return;
		}
		await handlePanel(repoRoot, ctx);
		return;
	}

	switch (command) {
		case 'create':
			await handleCreate(repoRoot, flags, ctx);
			break;
		case 'use':
			await handleUse(repoRoot, flags, ctx);
			break;
		case 'list':
			handleList(repoRoot, ctx);
			break;
		case 'delete':
			await handleDelete(repoRoot, flags, ctx);
			break;
		case 'merge':
			await handleMerge(repoRoot, flags, ctx);
			break;
		case 'rebase':
			await handleRebase(repoRoot, flags, ctx);
			break;
		case 'sync':
			// sync = rebase 别名：把 worktree 分支同步到上游最新（ADR-0018）
			await handleRebase(repoRoot, flags, ctx);
			break;
		case 'continue':
			await handleContinue(repoRoot, ctx);
			break;
		case 'abort':
			await handleAbort(repoRoot, ctx);
			break;
		case 'status':
			handleStatus(repoRoot, ctx);
			break;
		case 'clean':
			await handleClean(repoRoot, flags, ctx);
			break;
		case 'prune':
			await handlePrune(repoRoot, flags, ctx);
			break;
		case 'shell':
			handleShell(repoRoot, ctx);
			break;
		case 'widget':
			handleWidget(flags, ctx);
			break;
		case 'group': {
			// 动态 import：group-ops 需要 handlers 的 execMerge，静态引用会成环
			const { handleGroupCommand } = await import('./group-ops.js');
			await handleGroupCommand(repoRoot, flags, ctx);
			break;
		}
		default:
			ctx.ui.notify(formatHelp(), 'info');
	}

	// 多余位置参数警告
	if (flags._extraPositional) {
		ctx.ui.notify(
			`Warning: unexpected extra arguments: ${flags._extraPositional}. Only one positional argument is supported.`,
			'warning',
		);
	}
}

// ═══════════════════════════════════════════
// 工具函数

function _getCurrentName(repoRoot: string, cwd: string): string | null {
	if (isWorktreeCwd(cwd, repoRoot)) return getNameFromCwd(cwd, repoRoot);
	return null;
}

/**
 * 脏文件预览文本（用于 force 删除弹窗）。
 * 在目标 worktree 目录运行 git status，显示真实脏文件。
 */
function _dirtyPreview(worktreePath: string): string {
	try {
		const out = execSync('git status --porcelain', {
			cwd: worktreePath,
			encoding: 'utf-8',
		});
		return out.trim() || 'clean';
	} catch {
		return '(unknown)';
	}
}

/**
 * 对主仓库运行 git status（备用，当 worktree 目录不可访问时使用）。
 */
// 面板
// ═══════════════════════════════════════════

async function handlePanel(repoRoot: string, ctx: any): Promise<void> {
	const currentName = _getCurrentName(repoRoot, ctx.cwd);
	const worktrees = getManagedWorktrees(repoRoot);
	// 一级列表的 Groups 段（组声明可读性失败不阻塞面板，仅告警）
	const { groups, warnings } = loadGroups(repoRoot);
	// 只提示一次：每次打开面板都会重新发现同一条配置问题
	for (const w of takeNewGroupWarnings(warnings)) ctx.ui.notify(w, 'warning');
	const result = await showWorktreeTui(
		ctx,
		worktrees,
		currentName,
		'',
		repoRoot,
		buildGroupRows(repoRoot, groups),
	);

	switch (result.action) {
		case 'group-ops':
			if (result.target) {
				// 动态 import：group-ops 需要本模块的 execMerge，静态引用会成环
				const { runGroupMenuFlow } = await import('./group-ops.js');
				await runGroupMenuFlow(repoRoot, result.target, ctx);
			}
			break;
		case 'group-new': {
			const { runGroupWizardFlow } = await import('./group-ops.js');
			await runGroupWizardFlow(repoRoot, ctx);
			break;
		}
		case 'switch':
			if (result.target) {
				await handleUse(repoRoot, { _positional: result.target }, ctx);
			}
			break;
		case 'operations':
			if (result.target) {
				await handleOperationsSubmenu(repoRoot, result.target, ctx);
			}
			break;
		case 'fork':
			await handleFork(repoRoot, result.target || MAIN_CHECKOUT_NAME, ctx);
			break;
		case 'create':
			await handleCreate(repoRoot, {}, ctx);
			break;
		case 'delete':
			if (result.target) {
				await handleDelete(repoRoot, { _positional: result.target }, ctx);
			}
			break;
		case 'merge':
			await handleMerge(repoRoot, {}, ctx, true);
			break;
		case 'rebase':
			await handleRebase(repoRoot, {}, ctx);
			break;
		case 'shell':
			handleShell(repoRoot, ctx, result.target);
			break;
		case 'quit':
			break;
	}
}

// ═══════════════════════════════════════════
// create
// ═══════════════════════════════════════════

async function handleCreate(
	repoRoot: string,
	flags: Record<string, string>,
	ctx: any,
): Promise<void> {
	// --branch 已移除（分支固定 wt/<name>），显式提示避免用户误以为自定义分支名已生效
	if (flags.branch) {
		log.warn('--branch is no longer supported; branch is always wt/<name>', {
			branch: flags.branch,
		});
		ctx.ui.notify('--branch is no longer supported (branch is always wt/<name>)', 'warning');
	}

	// 1. 名称
	let name: string | undefined = flags.name || flags._positional;
	if (!name && ctx.hasUI) {
		const input = await promptWorktreeName(ctx);
		if (input === null) {
			ctx.ui.notify('Cancelled', 'warning');
			return;
		}
		if (input) name = input;
	}
	if (!name) name = pickAvailableName(repoRoot);

	// 2. 选择软链接目标
	const selections = await askSymlinkTargetsPanel(ctx);
	if (selections === null) {
		ctx.ui.notify('Cancelled', 'warning');
		return;
	}

	log.info('creating worktree', {
		name,
		nodeModulesStrategy: selections.nodeModulesStrategy,
		targetIds: selections.targets.map((t) => t.id).join(','),
	});

	// 3. 创建（基点：--from 显式指定 → 否则经解析链，本地优先）
	const result = createWorktree(repoRoot, name, selections.nodeModulesStrategy, selections, {
		baseRef: flags.from,
	});
	if (!result.ok) {
		ctx.ui.notify(result.message, 'error');
		return;
	}

	ctx.ui.notify(result.message, 'info');

	// 4. 自动切换
	const targetDir = result.path!;
	_switchWithCreate(repoRoot, name, targetDir, ctx);
}

async function _switchWithCreate(
	repoRoot: string,
	name: string,
	targetDir: string,
	ctx: any,
): Promise<void> {
	// 切换到新 worktree — 询问策略
	const wtDir = targetDir;
	const sessionFile = findExistingSession(wtDir, repoRoot, name);
	const hasHistory = !!sessionFile;
	const strategy = await askSessionStrategy(ctx, name, hasHistory);

	if (strategy === 'cancel') return;

	if (strategy === 'resume' && sessionFile) {
		await switchToSession(ctx, wtDir, sessionFile);
	} else if (strategy === 'clone') {
		// 克隆当前会话历史到 worktree（新建 worktree 无历史时默认选项）。
		// 源会话文件缺失（如 pi 新会话尚未落盘）时降级为 new 空会话——保证创建后一定切换，
		// 否则用户会停留在 main checkout 误以为创建失败。
		const sourceFile: string | undefined = ctx.sessionManager?.getSessionFile?.();
		if (!sourceFile || !existsSync(sourceFile)) {
			log.info('clone fallback to new session: no source session file', { wtDir });
			const newSessionFile = createSession(wtDir, repoRoot, name);
			await switchToSession(ctx, wtDir, newSessionFile);
			return;
		}
		const clonedFile = cloneSession(sourceFile, wtDir);
		await switchToSession(ctx, wtDir, clonedFile);
	} else {
		// 新开会话
		const newSessionFile = createSession(wtDir, repoRoot, name);
		await switchToSession(ctx, wtDir, newSessionFile);
	}
}

// ═══════════════════════════════════════════
// use（切换）
// ═══════════════════════════════════════════

async function handleUse(repoRoot: string, flags: Record<string, string>, ctx: any): Promise<void> {
	const target = flags._positional || flags.name;
	if (!target) {
		ctx.ui.notify('Usage: /worktree use <name> or use main', 'warning');
		return;
	}

	const isMain = target === MAIN_CHECKOUT_NAME;
	const targetCwd = isMain ? repoRoot : resolveWorktreePath(repoRoot, target);

	if (!existsSync(targetCwd)) {
		ctx.ui.notify(
			isMain ? 'Main repo root not found.' : `Worktree '${target}' not found at ${targetCwd}`,
			'error',
		);
		return;
	}

	// 验证 git 有效性
	const repoOfTarget = getRepoRoot(targetCwd);
	if (!repoOfTarget) {
		ctx.ui.notify(
			`${isMain ? 'Main repo' : `Worktree '${target}'`} is not a valid git repository.`,
			'error',
		);
		return;
	}

	// 询问操作策略
	const sessionFile = findExistingSession(targetCwd, repoRoot, target);
	const hasHistory = !!sessionFile;
	const strategy = await askSessionStrategy(ctx, target, hasHistory);

	if (strategy === 'cancel') return;

	// 策略1：仅 checkout 分支，不切换 session
	// 仅对 main 目标有效——worktree 分支已被对应目录占用，git 禁止重复 checkout
	if (strategy === 'checkout') {
		// 主检出要切到哪个分支：经解析链（ADR-0061，**不写死分支名**）
		let checkoutBranch: string;
		try {
			checkoutBranch = resolveTargetBranch(repoRoot).branch;
		} catch (err) {
			ctx.ui.notify(
				err instanceof TargetResolutionError ? err.message : `解析目标分支失败：${err}`,
				'error',
			);
			return;
		}
		const currentBranch = getCurrentBranch(repoRoot);
		if (currentBranch === checkoutBranch) {
			ctx.ui.notify(`Already on branch ${checkoutBranch}`, 'info');
			return;
		}
		try {
			const res = execCheckoutBranch(repoRoot, checkoutBranch);
			if (!res.ok) throw new Error(res.message);
			ctx.ui.notify(`Switched to branch '${checkoutBranch}'`, 'success');
		} catch (err: any) {
			ctx.ui.notify(`Checkout failed: ${err.stderr?.trim() || err.message}`, 'error');
		}
		return;
	}

	// 策略2-4：切换 session
	let fileToUse: string;
	if (strategy === 'resume' && sessionFile) {
		fileToUse = sessionFile;
	} else if (strategy === 'clone') {
		// clone 当前会话到 worktree 目录
		const sourceFile: string | undefined = ctx.sessionManager?.getSessionFile?.();
		if (!sourceFile || !existsSync(sourceFile)) {
			ctx.ui.notify('没有可克隆的活跃会话文件。', 'error');
			return;
		}
		// 检查是否已有 clone 版本（sourceCwd = 当前会话实际 cwd，可能是一个 worktree 而非 main）
		const sourceCwd: string = ctx.sessionManager?.getCwd?.() ?? repoRoot;
		const existingClone = hasClonedSession(targetCwd, sourceCwd);
		if (existingClone) {
			// 已有 clone, 询问是否覆盖
			try {
				const overwrite = await ctx.ui.confirm?.(
					`Worktree '${target}' already has a cloned session from this project.`,
					'用当前会话覆盖？[Y] 是 [N] 保留现有 [Esc] 取消',
				);
				if (overwrite === false) {
					// 保留现有 clone 会话（sourceCwd 可能是 worktree，须与 hasClonedSession 检测一致）
					const existingFile = findClonedSessionFile(targetCwd, sourceCwd);
					if (existingFile) {
						await switchToSession(ctx, targetCwd, existingFile);
					} else {
						ctx.ui.notify(
							'Found clone meta but no session file. Creating new session.',
							'warning',
						);
						fileToUse = createSession(targetCwd, repoRoot, target);
						await switchToSession(ctx, targetCwd, fileToUse);
					}
					return;
				}
				if (overwrite === undefined) return; // 取消
			} catch {
				/* ui.confirm 不支持 */
			}
		}
		fileToUse = cloneSession(sourceFile, targetCwd);
	} else {
		fileToUse = createSession(targetCwd, repoRoot, target);
	}

	log.info('switching', { target, cwd: targetCwd, sessionFile: fileToUse });
	await switchToSession(ctx, targetCwd, fileToUse);
}

// ═══════════════════════════════════════════
// fork（携带上下文切换）
// ═══════════════════════════════════════════

async function handleFork(repoRoot: string, target: string, ctx: any): Promise<void> {
	const isMain = target === MAIN_CHECKOUT_NAME;
	const targetCwd = isMain ? repoRoot : resolveWorktreePath(repoRoot, target);

	if (!existsSync(targetCwd)) {
		ctx.ui.notify(
			isMain ? 'Main repo root not found.' : `Worktree '${target}' not found.`,
			'error',
		);
		return;
	}

	log.info('fork switching', { target, cwd: targetCwd });

	// 克隆当前会话到目标 worktree
	const sourceFile: string | undefined = ctx.sessionManager?.getSessionFile?.();
	if (!sourceFile || !existsSync(sourceFile)) {
		ctx.ui.notify('没有可克隆的活跃会话，创建新会话。', 'warning');
		const sessionFile = createSession(targetCwd, repoRoot, target);
		await switchToSession(ctx, targetCwd, sessionFile);
		return;
	}

	const sessionFile = cloneSession(sourceFile, targetCwd);
	await switchToSession(ctx, targetCwd, sessionFile);
}

// ═══════════════════════════════════════════
// list
// ═══════════════════════════════════════════

function handleList(repoRoot: string, ctx: any): void {
	const wts = getManagedWorktrees(repoRoot);
	if (wts.length === 0) {
		ctx.ui.notify('No managed worktrees.', 'info');
		return;
	}
	const lines = wts.map((wt) => `  ${wt.name} -> ${wt.branch}`);
	ctx.ui.notify(`Worktrees:\n${lines.join('\n')}`, 'info');
}

// ═══════════════════════════════════════════
// delete
// ═══════════════════════════════════════════

async function handleDelete(
	repoRoot: string,
	flags: Record<string, string>,
	ctx: any,
): Promise<void> {
	const name = flags._positional || flags.name;
	if (!name) {
		ctx.ui.notify('Usage: /worktree delete <name>', 'warning');
		return;
	}

	const currentName = _getCurrentName(repoRoot, ctx.cwd);
	const isCurrent = currentName === name;

	// 先确认
	const confirmed = await confirmDelete(ctx, name);
	if (!confirmed) {
		ctx.ui.notify('Cancelled', 'info');
		return;
	}

	// 如果是当前 worktree，先切回 main（询问离开去向）
	if (isCurrent) {
		ctx.ui.notify(`Currently in worktree "${name}". Switching to main first...`, 'info');
		// 恢复路径用真实历史会话（findExistingSession），不再覆盖 main.jsonl 丢历史
		const existingSession = findExistingSession(repoRoot, repoRoot, 'main');
		const choice = await askDeleteLeaveChoice(ctx, Boolean(existingSession));
		if (choice === 'cancel') {
			ctx.ui.notify('已取消删除。', 'info');
			return;
		}
		const mainSessionFile =
			choice === 'resume' && existingSession
				? existingSession
				: createSession(repoRoot, repoRoot, 'main');
		const switched = await switchToSession(ctx, repoRoot, mainSessionFile);
		if (!switched) {
			ctx.ui.notify(
				'Failed to switch to main session. Deletion aborted to keep current worktree.',
				'error',
			);
			return;
		}
	}

	// 尝试安全删除
	let result = removeWorktree(repoRoot, name);

	// 脏文件？
	if (
		!result.ok &&
		(result.message.includes('modified') ||
			result.message.includes('untracked') ||
			result.message.includes('contains'))
	) {
		const preview = _dirtyPreview(resolveWorktreePath(repoRoot, name));
		const forceOk = await confirmForceDelete(ctx, name, preview);
		if (forceOk) {
			result = removeWorktree(repoRoot, name, true);
		} else {
			ctx.ui.notify(result.message, 'error');
			return;
		}
	}

	if (!result.ok) {
		ctx.ui.notify(result.message, 'error');
		return;
	}

	// 分支处理：检查是否已合并
	const branch = `wt/${name}`;
	const mergedCheck = spawnSync('git', ['merge-base', '--is-ancestor', branch, 'HEAD'], {
		cwd: repoRoot,
		encoding: 'utf-8',
	});
	const unmerged = mergedCheck.status !== 0;
	const branchDecision = await askBranchDelete(ctx, name, unmerged);
	if (branchDecision === 'delete') {
		const branchMsgs = deleteWorktreeBranch(repoRoot, name, true);
		result.message += '\n' + branchMsgs.join('\n');
	} else if (branchDecision === 'keep') {
		result.message += '\n(branch kept)';
	}

	ctx.ui.notify(result.message, 'info');
}

// ═══════════════════════════════════════════
// merge
// ═══════════════════════════════════════════

/** git 命令超时（毫秒）。本地 merge/rebase 命令的上限。 */
export const GIT_TIMEOUT_MS = 120_000;

export interface GitRunResult {
	/** 退出码；超时或被信号终止时为 null */
	status: number | null;
	stdout: string;
	stderr: string;
	/** 是否因超时被 kill（区分 spawn error 等其它 status=null 情形） */
	timedOut: boolean;
}

/**
 * 异步执行 git 命令（spawn + Promise），带超时。
 * merge 流程用它替代 spawnSync，避免阻塞 TUI 事件循环导致「合并中」提示无法渲染。
 */
export function runGit(
	cwd: string,
	args: string[],
	timeoutMs = GIT_TIMEOUT_MS,
): Promise<GitRunResult> {
	return new Promise((resolve) => {
		const child = spawn('git', args, { cwd });
		let stdout = '';
		let stderr = '';
		let timedOut = false;

		const timer = setTimeout(() => {
			timedOut = true;
			child.kill('SIGKILL');
		}, timeoutMs);

		child.stdout?.on('data', (d: Buffer) => {
			stdout += d.toString('utf-8');
		});
		child.stderr?.on('data', (d: Buffer) => {
			stderr += d.toString('utf-8');
		});
		child.on('error', (err) => {
			clearTimeout(timer);
			resolve({ status: null, stdout, stderr: stderr || err.message, timedOut: false });
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			resolve({ status: timedOut ? null : code, stdout, stderr, timedOut });
		});
	});
}

export interface MergeResult {
	ok: boolean;
	message: string;
	conflicts: Array<{ file: string; lines: string }>;
	/** 当前所在分支（冲突时留在 targetBranch） */
	currentBranch?: string;
	/** 是否进行了 stash（用户后续需处理） */
	stashed?: boolean;
	/** 切换 stash 前的原始分支（用于 abort 时恢复） */
	originalBranch?: string;
	/** rebase 已成功后主仓库 ff-merge 失败，worktree 分支已前进、未被回滚 */
	failedAfterRebase?: boolean;
	/** 合并已成功，但恢复未提交改动（stash pop）时冲突（无 MERGE_HEAD，需手动解决或放弃） */
	stashPopConflict?: boolean;
}

/**
 * 非冲突失败的中文提示映射。
 * execMerge/execRebaseFF 的 message 保持英文（测试依赖），此处做用户可读映射。
 */
export function formatMergeFailure(result: MergeResult, targetBranch: string): string {
	if (result.failedAfterRebase)
		return '合并失败（fast-forward 失败）。源分支已在 worktree 内完成 rebase（未回滚），可稍后重试合并或手动处理';
	const m = result.message;
	if (m.includes('Cannot stash')) return '无法 stash 你的未提交改动，请先提交或手动 stash';
	if (m.includes('Cannot checkout')) return `无法切换到 ${targetBranch}，已回滚`;
	if (m.includes('commit failed')) return 'squash 合并成功但提交失败，已回滚';
	return '合并失败，已回滚：' + m;
}

/**
 * 拉取 target 最新（用户主动触发的远端同步，本地优先：不自动调用）。
 * checkout target → pull --ff-only → checkout 回原分支，任何一步失败都恢复原分支并返回错误。
 * 回切原分支失败时视为拉取失败（返回 ok=false 且 error 说明当前停留分支），绝不静默。
 */
export function pullTargetLatest(
	repoRoot: string,
	targetBranch: string,
): { ok: boolean; error: string } {
	const orig = getCurrentBranch(repoRoot);
	let ok = false;
	let error = '';
	try {
		const co = spawnSync('git', ['checkout', targetBranch], { cwd: repoRoot, stdio: 'ignore' });
		if (co.status !== 0) throw new Error('checkout ' + targetBranch + ' failed');
		const pl = spawnSync('git', ['pull', 'origin', targetBranch, '--ff-only'], {
			cwd: repoRoot,
			encoding: 'utf-8',
			timeout: GIT_TIMEOUT_MS,
		});
		if (pl.status === null) {
			// 超时被 kill（status=null）：给用户可读提示，而非 stderr 为空的 "unknown error"
			throw new Error('拉取超时（' + GIT_TIMEOUT_MS / 1000 + 's），请检查网络后重试');
		}
		if (pl.status !== 0) throw new Error((pl.stderr || '').trim());
		ok = true;
	} catch (e: any) {
		error =
			String(e?.stderr || e?.message || '')
				.trim()
				.split('\n')
				.pop() || 'unknown error';
	} finally {
		if (orig) {
			const back = spawnSync('git', ['checkout', orig], { cwd: repoRoot, stdio: 'ignore' });
			if (back.status !== 0) {
				// 回切失败：明确告知当前停留分支，避免用户仓库被静默留在 target 分支
				ok = false;
				error = error || 'checkout ' + targetBranch + ' failed';
				error += `；切换回 ${orig} 失败，当前停留在 ${targetBranch}`;
			}
		}
	}
	return { ok, error };
}

/**
 * 清理残留的合并状态（merge 失败后的统一收尾）。
 * 存在 MERGE_HEAD 说明合并被中断（如超时 kill 遗留）→ 用 --abort 重置工作区，与「已回滚」文案一致；
 * 否则用 --quit（无 merge 时静默成功，不产生 fatal 噪音）。
 */
function cleanupMergeState(repoRoot: string): void {
	let inMerge = false;
	try {
		inMerge = !!execSync('git rev-parse -q --verify MERGE_HEAD', {
			cwd: repoRoot,
			encoding: 'utf-8',
			timeout: 5000,
		}).trim();
	} catch {
		inMerge = false;
	}
	try {
		execSync(inMerge ? 'git merge --abort' : 'git merge --quit', {
			cwd: repoRoot,
			encoding: 'utf-8',
			timeout: 5000,
			stdio: 'ignore',
		});
	} catch {
		/* best-effort cleanup */
	}
}

/**
 * 收集当前未合并（conflicted）文件及其 diff @@ 行，供冲突提示/面板使用。
 */
async function collectConflictFiles(
	git: (args: string[]) => Promise<GitRunResult>,
): Promise<Array<{ file: string; lines: string }>> {
	const unmergedRes = await git(['diff', '--name-only', '--diff-filter=U']);
	const unmerged = (unmergedRes.stdout || '').trim();
	const conflicts: Array<{ file: string; lines: string }> = [];
	for (const f of unmerged.split('\n').filter(Boolean)) {
		const diffRes = await git(['diff', '--', f]);
		const diffOut = diffRes.stdout || '';
		conflicts.push({
			file: f,
			lines: diffOut
				.split('\n')
				.filter((l) => l.startsWith('@@'))
				.slice(0, 3)
				.join('; '),
		});
	}
	return conflicts;
}

export async function execMerge(
	repo: string,
	sourceBranch: string,
	targetBranch: string,
	strategy: MergeStrategy = 'merge',
	timeoutMs = GIT_TIMEOUT_MS,
): Promise<MergeResult> {
	const git = (args: string[]) => runGit(repo, args, timeoutMs);

	const origBranch = getCurrentBranch(repo);
	let dirty = '';
	let stashed = false;
	try {
		dirty = execSync('git status --porcelain', { cwd: repo, encoding: 'utf-8' }).trim();
	} catch {
		/* may not be a git repo in merge context */
	}

	if (dirty) {
		const stash = await git(['stash', 'push', '-m', 'worktree-merge-auto-' + Date.now()]);
		if (stash.status !== 0) {
			return { ok: false, message: 'Cannot stash changes', conflicts: [] };
		}
		stashed = true;
	}

	const checkout = await git(['checkout', targetBranch]);
	if (checkout.status !== 0) {
		if (stashed) await git(['stash', 'pop']);
		return { ok: false, message: "Cannot checkout '" + targetBranch + "'", conflicts: [] };
	}

	// 本地优先：merge 纯本地执行，不自动 pull 远端。
	// 需要与远端同步时由用户在面板手动「拉取最新」。
	const isSquash = strategy === 'squash';
	const merge = await git(
		isSquash
			? ['merge', sourceBranch, '--squash']
			: ['merge', sourceBranch, '--no-ff', '--log'],
	);

	if (merge.status === 0) {
		// squash 需手动提交
		if (isSquash) {
			const commit = await git([
				'commit',
				'-m',
				`Squash merge '${sourceBranch}' -> '${targetBranch}'`,
			]);
			if (commit.status !== 0) {
				await git(['checkout', origBranch]);
				if (stashed) await git(['stash', 'pop']);
				return {
					ok: false,
					message: 'Squash merge succeeded but commit failed',
					conflicts: [],
				};
			}
		}
		await git(['checkout', origBranch]);
		if (stashed) {
			const pop = await git(['stash', 'pop']);
			if (pop.status !== 0) {
				// stash pop 可能冲突：合并进来的分支也改了工作区的未提交文件
				const conflicts = await collectConflictFiles(git);
				if (conflicts.length > 0) {
					return {
						ok: false,
						message:
							'Stash pop conflict in ' + conflicts.length + ' file(s) after merge.',
						conflicts,
						currentBranch: origBranch,
						stashed: true,
						originalBranch: origBranch,
						stashPopConflict: true,
					};
				}
				// 无冲突：区分空 stash（stash push 对仅 untracked 文件返回 exit 0 但未保存内容）
				// 与其他非冲突失败（如权限/磁盘——未提交改动可能仍留在 stash 里，需记录告警）
				if (/(No stash|No local changes)/i.test(pop.stderr || '')) {
					// 空 stash，正常忽略
				} else {
					log.warn('stash pop failed without conflict after merge', {
						repo,
						stderr: (pop.stderr || '').trim(),
					});
				}
			}
		}
		return {
			ok: true,
			message: "Merged '" + sourceBranch + "' -> '" + targetBranch + "' (" + strategy + ')',
			conflicts: [],
		};
	}

	const conflictFiles = await collectConflictFiles(git);

	if (conflictFiles.length > 0) {
		// P0-1: 冲突
		if (isSquash) {
			// squash merge 不产生 MERGE_HEAD，/worktree continue/abort 均不可用
			// 必须主动 reset 清理工作区
			await git(['reset', '--hard', 'HEAD']);
			await git(['checkout', origBranch]);
			if (stashed) await git(['stash', 'pop']);
			return {
				ok: false,
				message:
					'Squash merge conflict in ' +
					conflictFiles.length +
					' file(s). Working tree has been reset. Resolve conflicts in the worktree and re-run merge.',
				conflicts: conflictFiles,
			};
		}
		// 普通 merge：留在 targetBranch，用户解决后用 /worktree continue
		return {
			ok: false,
			message: 'Merge failed. ' + conflictFiles.length + ' file(s) conflict.',
			conflicts: conflictFiles,
			currentBranch: targetBranch,
			stashed,
			originalBranch: stashed ? origBranch : undefined,
		};
	}

	// 非冲突失败（分支不存在等）→ 恢复原始状态
	await git(['checkout', origBranch]);
	if (stashed) await git(['stash', 'pop']);
	const stderr = merge.stderr?.trim() || 'unknown error';
	return {
		ok: false,
		message: 'Merge failed: ' + stderr.split('\n').pop(),
		conflicts: [],
	};
}

// ═══════════════════════════════════════════
// rebase + fast-forward（线性历史，无 merge commit）
// ═══════════════════════════════════════════

/**
 * Rebase worktree 分支到 target 分支后 fast-forward 合并。
 *
 * 核心约束：sourceBranch 在 worktree 中被 checkout，git 禁止从主仓库 rebase 它。
 * 因此 rebase 操作必须从 worktree 目录内执行（那里 branch 已是当前 HEAD）。
 *
 * 流程：
 *   1. stash 主仓库 dirty
 *   2. checkout target（主仓库内完成，target 即 main，不是 worktree branch）
 *   3. 在 worktree 目录内 `git rebase <targetBranch>`（当前 HEAD = sourceBranch）
 *   4. 若冲突 → abort（从 worktree 内），恢复原始状态，报告
 *   5. 切回主仓库 target → `git merge <sourceBranch> --ff-only`（此时已可 ff）
 *   6. 恢复原始分支，pop stash
 *
 * @param sourceDir source worktree 的实际目录路径（rebase 在此目录内执行）
 */
export async function execRebaseFF(
	repo: string,
	sourceBranch: string,
	targetBranch: string,
	sourceDir: string,
	timeoutMs = GIT_TIMEOUT_MS,
): Promise<MergeResult> {
	const mainGit = (args: string[]) => runGit(repo, args, timeoutMs);
	const wtGit = (args: string[]) => runGit(sourceDir, args, timeoutMs);

	if (!existsSync(sourceDir)) {
		return { ok: false, message: 'Worktree directory not found: ' + sourceDir, conflicts: [] };
	}

	// 验证 worktree 的 HEAD 确实是 sourceBranch
	const wtBranch = getCurrentBranch(sourceDir);
	if (wtBranch !== sourceBranch) {
		return {
			ok: false,
			message:
				"Worktree is on '" +
				wtBranch +
				"', expected '" +
				sourceBranch +
				"'. Cannot rebase.",
			conflicts: [],
		};
	}

	// 检查 worktree 是否有脏文件（rebase 前清理，避免 git 拒绝的模糊报错）
	try {
		const wtDirty = execSync('git status --porcelain', {
			cwd: sourceDir,
			encoding: 'utf-8',
		}).trim();
		if (wtDirty) {
			return {
				ok: false,
				message:
					"Worktree '" +
					sourceBranch +
					"' has uncommitted changes. Commit or stash them first.",
				conflicts: [],
			};
		}
	} catch {
		/* worktree dir might be inaccessible, skip dirty check */
	}

	const origBranch = getCurrentBranch(repo);
	let mainDirty = '';
	let mainStashed = false;
	try {
		mainDirty = execSync('git status --porcelain', { cwd: repo, encoding: 'utf-8' }).trim();
	} catch {
		/* git inaccessible, treat as clean */
	}

	if (mainDirty) {
		const stashResult = await mainGit([
			'stash',
			'push',
			'-m',
			'worktree-merge-auto-' + Date.now(),
		]);
		if (stashResult.status !== 0) {
			return { ok: false, message: 'Cannot stash changes in main repo', conflicts: [] };
		}
		mainStashed = true;
	}

	// 本地优先：不 fetch/pull 远端，rebase 目标直接指向本地 target 分支
	const checkout = await mainGit(['checkout', targetBranch]);
	if (checkout.status !== 0) {
		if (mainStashed) await mainGit(['stash', 'pop']);
		return { ok: false, message: "Cannot checkout '" + targetBranch + "'", conflicts: [] };
	}

	// ═══════════════════════════════════════════════
	// Rebase 在 worktree 目录内执行
	// 不需要指定 branch——worktree 的 HEAD 就是 sourceBranch
	// ═══════════════════════════════════════════════
	const ontoRef = targetBranch;
	const rebase = await wtGit(['rebase', ontoRef]);

	if (rebase.status !== 0) {
		const unmergedRes = await wtGit(['diff', '--name-only', '--diff-filter=U']);
		const unmerged = (unmergedRes.stdout || '').trim();
		const conflictFiles = unmerged.split('\n').filter(Boolean);

		if (conflictFiles.length > 0) {
			// 从 worktree 内 abort
			await wtGit(['rebase', '--abort']);
			// 恢复主仓库
			await mainGit(['checkout', origBranch]);
			if (mainStashed) await mainGit(['stash', 'pop']);
			const conflicts: Array<{ file: string; lines: string }> = [];
			for (const f of conflictFiles) {
				const diffRes = await wtGit(['diff', '--', f]);
				const diffOut = diffRes.stdout || '';
				conflicts.push({
					file: f,
					lines: diffOut
						.split('\n')
						.filter((l) => l.startsWith('@@'))
						.slice(0, 3)
						.join('; '),
				});
			}
			return {
				ok: false,
				message:
					'Rebase conflict: ' +
					conflictFiles.length +
					' file(s). Resolve conflicts in worktree and re-run merge with rebase-ff.',
				conflicts: conflicts,
			};
		}

		// 非冲突失败——恢复主仓库
		await mainGit(['checkout', origBranch]);
		if (mainStashed) await mainGit(['stash', 'pop']);
		const stderr = rebase.stderr?.trim() || 'unknown error';
		return {
			ok: false,
			message: 'Rebase failed: ' + stderr.split('\n').pop(),
			conflicts: [],
		};
	}

	// Rebase 成功 → 切回主仓库 target → fast-forward merge（纯本地）
	await mainGit(['checkout', targetBranch]);

	const ffMerge = await mainGit(['merge', sourceBranch, '--ff-only']);
	if (ffMerge.status !== 0) {
		await mainGit(['checkout', origBranch]);
		if (mainStashed) await mainGit(['stash', 'pop']);
		return {
			ok: false,
			message: 'Fast-forward merge failed after rebase (unexpected)',
			conflicts: [],
			failedAfterRebase: true,
		};
	}

	await mainGit(['checkout', origBranch]);
	if (mainStashed) {
		const pop = await mainGit(['stash', 'pop']);
		if (pop.status !== 0) {
			const conflicts = await collectConflictFiles(mainGit);
			if (conflicts.length > 0) {
				return {
					ok: false,
					message:
						'Stash pop conflict in ' +
						conflicts.length +
						' file(s) after fast-forward merge.',
					conflicts,
					currentBranch: origBranch,
					stashed: true,
					originalBranch: origBranch,
					stashPopConflict: true,
				};
			}
			// 无冲突：区分空 stash（stash push 对仅 untracked 文件返回 exit 0 但未保存内容）
			// 与其他非冲突失败（如权限/磁盘——未提交改动可能仍留在 stash 里，需记录告警）
			if (/(No stash|No local changes)/i.test(pop.stderr || '')) {
				// 空 stash，正常忽略
			} else {
				log.warn('stash pop failed without conflict after rebase-ff', {
					repo,
					stderr: (pop.stderr || '').trim(),
				});
			}
		}
	}
	return {
		ok: true,
		message: "Rebased '" + sourceBranch + "' and fast-forward merged -> '" + targetBranch + "'",
		conflicts: [],
	};
}

export async function handleMerge(
	repoRoot: string,
	flags: Record<string, string>,
	ctx: any,
	fromPanel = false,
): Promise<void> {
	const allWorktrees = getManagedWorktrees(repoRoot);
	const currentName = _getCurrentName(repoRoot, ctx.cwd);

	let sourceWorktree = flags.source || currentName || '';
	if (!sourceWorktree && allWorktrees.length > 0 && ctx.hasUI) {
		// Pick source from TUI
		const result = await showWorktreeTui(
			ctx,
			allWorktrees,
			currentName,
			'选择要合并的来源：',
			repoRoot,
		);
		if (
			result.action !== 'switch' &&
			result.action !== 'fork' &&
			result.action !== 'operations'
		) {
			ctx.ui.notify('Cancelled', 'info');
			return;
		}
		sourceWorktree = result.target || '';
	}

	if (!sourceWorktree || sourceWorktree === MAIN_CHECKOUT_NAME) {
		ctx.ui.notify('Please specify --source <worktree-name>', 'warning');
		return;
	}

	const sourceBranch = 'wt/' + sourceWorktree;

	// ── 目标分支选择 ──
	// 显式 --target 优先；有 UI 时列出所有本地分支让用户选择（排除被其他
	// worktree checkout 的分支），避免误合并到非预期分支；无 UI 且未指定时
	// 交给 resolveTargetBranch（显式 → 组 baseRef → origin/HEAD → 当前 HEAD → 报错，
	// ADR-0061；不写死任何分支名）。
	let targetBranch = flags.target || '';
	if (!targetBranch && ctx.hasUI) {
		const picked = await askMergeTarget(ctx, repoRoot);
		if (!picked) return; // 用户取消
		targetBranch = picked;
	}
	if (!targetBranch) {
		// 自动解析（本地优先，ADR-0061）——不写死分支名，解析不出来就报错不猜
		try {
			const resolved = resolveTargetBranch(repoRoot);
			targetBranch = resolved.branch;
			log.info('resolved merge target branch', {
				branch: resolved.branch,
				source: resolved.source,
				local: resolved.isLocal,
			});
		} catch (err) {
			ctx.ui.notify(
				err instanceof TargetResolutionError ? err.message : `解析目标分支失败：${err}`,
				'error',
			);
			return;
		}
	}

	// ── 策略选择 ──
	let strategy: MergeStrategy = 'merge';
	if (
		flags.strategy === 'merge' ||
		flags.strategy === 'squash' ||
		flags.strategy === 'rebase-ff'
	) {
		strategy = flags.strategy;
	} else if (ctx.hasUI) {
		const picked = await askMergeStrategy(ctx);
		if (!picked) {
			ctx.ui.notify('Cancelled', 'info');
			return;
		}
		strategy = picked;
	}

	log.info('merging', {
		source: sourceBranch,
		target: targetBranch,
		strategy,
		repo: basename(repoRoot),
	});

	// P2-6: 合并前确认（含只读同步差距提示）
	if (ctx.hasUI) {
		let confirmed: boolean;
		if (strategy === 'rebase-ff') {
			confirmed = await confirmRebaseFF(ctx, sourceWorktree, sourceBranch, targetBranch);
		} else {
			// 只读诊断：本地 target 落后远端 N 提交。无远端/远端分支不存在/失败 → null，静默不显示。
			// 仅非 rebase-ff 策略需要此提示（rebase-ff 走 confirmRebaseFF，不显示差距），避免白做网络 fetch。
			const sync = await getRemoteAheadBehind(repoRoot, targetBranch);
			const syncHint =
				sync && sync.behind > 0
					? `\n注意：本地 ${targetBranch} 落后远端 ${sync.behind} 个提交（push 前建议先同步）`
					: '';
			// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
			confirmed = await ctx.ui.confirm(
				`Merge '${sourceBranch}' -> '${targetBranch}'? (${strategy})`,
				syncHint,
			);
		}
		if (!confirmed) {
			ctx.ui.notify('Cancelled', 'info');
			return;
		}
	}

	// 进行中提示：仅用 TUI 状态栏（footer 持续显示，异步化后实时可见，finally 清除）。
	// 不用 ctx.ui.notify：pi 的 notify('info') 是聊天区持久行（非 toast），merge 完成后
	// 若无紧随的成功 notify 替换会残留「合并中」，失败/冲突分支的 error/warning 也不替换。
	if (ctx.hasUI) {
		const statusMsg = `合并中 ${sourceBranch} -> ${targetBranch}...`;
		// 状态栏文本支持 ANSI 颜色（footer 仅去除换行/tab），用主题色高亮
		ctx.ui.setStatus?.(
			'pi-worktree',
			ctx.theme?.fg ? ctx.theme.fg('warning', statusMsg) : statusMsg,
		);
	}

	let result: MergeResult;
	try {
		if (strategy === 'rebase-ff') {
			const sourceDir = resolveWorktreePath(repoRoot, sourceWorktree);
			result = await execRebaseFF(repoRoot, sourceBranch, targetBranch, sourceDir);
		} else {
			result = await execMerge(repoRoot, sourceBranch, targetBranch, strategy);
		}
	} finally {
		if (ctx.hasUI) {
			ctx.ui.setStatus?.('pi-worktree', '');
		}
	}

	if (result.ok) {
		if (ctx.hasUI && fromPanel) {
			const targetSync = await getRemoteAheadBehind(repoRoot, targetBranch);
			const choice = await showMergeSuccessPanel(
				ctx,
				sourceBranch,
				targetBranch,
				targetSync,
				// rebase-ff 改写了本地 target，需用户自行 push 才能让远端生效（插件不代推，ADR-0019）
				strategy === 'rebase-ff' ? targetBranch : undefined,
			);
			if (choice.action === 'switch') {
				await handleUse(repoRoot, { _positional: targetBranch }, ctx);
			} else if (choice.action === 'pull') {
				const pullRes = pullTargetLatest(repoRoot, targetBranch);
				if (pullRes.ok) {
					ctx.ui.notify(`已拉取 ${targetBranch} 最新`, 'success');
				} else {
					ctx.ui.notify('拉取失败：' + pullRes.error, 'error');
				}
			} else if (choice.action === 'menu') {
				await handlePanel(repoRoot, ctx);
			}
			// dismiss: 原地不动（成功合并后已切回合并前的原分支，而非 target）
		} else {
			ctx.ui.notify(
				'已合并 ' +
					sourceBranch +
					' -> ' +
					targetBranch +
					(strategy === 'rebase-ff'
						? `（rebase + ff）。下一步：git push origin ${targetBranch}`
						: ''),
				'success',
			);
		}
	} else if (result.conflicts.length > 0) {
		if (result.stashPopConflict) {
			// 合并本身已成功（merge 提交已创建），冲突来自恢复用户未提交改动（stash pop）。
			// 此时无 MERGE_HEAD，/worktree continue/abort 均不可用；Agent 修复后仅需 git add，无需 commit。
			if (ctx.hasUI) {
				const action = await showConflictPanel(
					ctx,
					result.conflicts,
					repoRoot,
					'合并已成功，此冲突来自恢复你的未提交改动（合并分支也改了这些文件）。',
					'stash-pop',
				);
				if (action.action === 'agent') {
					const confirmed = await ctx.ui.confirm?.(
						'让 Agent 自动修复这些冲突？',
						'Agent 会读取 git 历史与提交意图后直接修改你的工作区文件，\n可能覆盖你的改动、或做出与你预期不同的取舍。',
					);
					if (confirmed && _pi) {
						const prompt = buildConflictResolvePrompt({
							strategy: 'stash-pop',
							sourceBranch,
							targetBranch,
							conflicts: result.conflicts,
						});
						appendFact(
							_pi,
							makeFact({
								kind: 'inject',
								writer: 'worktree',
								channel: 'command',
								detail: { route: 'conflict-prompt', strategy: 'stash-pop' },
							}),
						);
						await _pi.sendUserMessage(prompt, { deliverAs: 'followUp' });
					}
				} else if (action.action === 'shell') {
					// 冲突发生在当前分支目录（merge 成功后已切回原分支）
					await handleShell(repoRoot, ctx);
				}
				// stay: 不动（冲突文件保留，稍后手动处理）
			} else {
				const summary = result.conflicts.map((c) => '  - ' + c.file).join('\n');
				ctx.ui.notify(
					'合并已成功，但恢复你的未提交改动时冲突（合并分支也改了这些文件）：\n' +
						summary +
						'\n请手动解决冲突后 git add，或放弃这些未提交改动。',
					'warning',
				);
			}
			if (fromPanel) await handlePanel(repoRoot, ctx);
			return;
		}
		if (strategy === 'squash' || strategy === 'rebase-ff') {
			// squash / rebase-ff 冲突时 execMerge/execRebaseFF 已回滚（reset / rebase --abort），
			// 无冲突状态可解决，弹冲突面板反而误导 Agent 执行 rebase --continue（会失败）。
			const guide =
				strategy === 'squash'
					? `squash 合并冲突，工作区已回滚。建议先 /worktree rebase 同步到最新 ${targetBranch}，再重新 merge。`
					: `rebase-ff 合并冲突，工作区已回滚。请在源 worktree 里 /worktree rebase 同步到最新 ${targetBranch} 并解决冲突，再重新 merge。`;
			ctx.ui.notify(guide, 'warning');
			if (fromPanel) await handlePanel(repoRoot, ctx);
			return;
		}
		const stashMsg = result.stashed ? '\n(你的未提交改动已自动 stash，中止可恢复)' : '';
		if (ctx.hasUI) {
			const action = await showConflictPanel(ctx, result.conflicts, repoRoot, stashMsg);
			if (action.action === 'agent') {
				const confirmed = await ctx.ui.confirm?.(
					'让 Agent 自动修复这些冲突？',
					'Agent 会读取 git 历史与提交意图后直接修改你的工作区文件，\n可能覆盖你的改动、或做出与你预期不同的取舍。',
				);
				if (confirmed && _pi) {
					const prompt = buildConflictResolvePrompt({
						// squash / rebase-ff 冲突已在上面 return（回滚 notify），此处只剩 merge 策略
						strategy: 'merge',
						sourceBranch,
						targetBranch,
						conflicts: result.conflicts,
					});
					appendFact(
						_pi,
						makeFact({
							kind: 'inject',
							writer: 'worktree',
							channel: 'command',
							detail: { route: 'conflict-prompt', strategy: 'merge' },
						}),
					);
					await _pi.sendUserMessage(prompt, { deliverAs: 'followUp' });
				}
			} else if (action.action === 'shell') {
				// 冲突发生在主仓库（repoRoot 的 target 分支），不是源 worktree
				await handleShell(repoRoot, ctx, 'main');
			} else if (action.action === 'abort') {
				await handleAbort(repoRoot, ctx);
			}
			// stay: 不动
		} else {
			const summary = result.conflicts.map((c) => '  - ' + c.file).join('\n');
			ctx.ui.notify(
				'Merge conflict in ' +
					result.conflicts.length +
					' file(s):\n' +
					summary +
					stashMsg +
					'\nUse /worktree continue or /worktree abort',
				'error',
			);
		}
	} else {
		// 非冲突失败（checkout 失败、工作区脏、rebase 失败等）
		const failureMsg = formatMergeFailure(result, targetBranch);
		// 统一清理残留合并状态：在分发任何 action 前执行，覆盖 retry/pull/close 全部路径。
		cleanupMergeState(repoRoot);
		if (ctx.hasUI) {
			const m = result.message;
			let suggestion: string;
			if (m.includes('Cannot checkout'))
				suggestion = '检查目标分支是否存在、是否被其他 worktree 占用';
			else if (m.includes('Cannot stash'))
				suggestion = '先提交或手动 stash 未提交改动，再重试';
			else if (m.includes('commit failed'))
				suggestion = 'squash 已成功但提交失败，检查 git 提交配置';
			else if (m.includes('Rebase failed'))
				suggestion = '查看源 worktree 内 rebase 状态，或让 Agent 诊断根因';
			else suggestion = '让 Agent 诊断根因，或打开终端手动 git 处理';

			const action = await showMergeFailurePanel(ctx, failureMsg, suggestion);
			if (action.action === 'agent') {
				const confirmed = await ctx.ui.confirm?.(
					'让 Agent 分析并给出建议命令？',
					'Agent 只给建议命令步骤，不执行、不 push。你确认后手动执行。',
				);
				if (confirmed && _pi) {
					const prompt = buildMergeAdvicePrompt({
						sourceBranch,
						targetBranch,
						strategy,
						failureMessage: result.message,
						targetSync: await getRemoteAheadBehind(repoRoot, targetBranch),
						sourceAheadBehind: getAheadBehind(repoRoot, sourceBranch),
					});
					appendFact(
						_pi,
						makeFact({
							kind: 'inject',
							writer: 'worktree',
							channel: 'command',
							detail: { route: 'conflict-prompt', strategy: 'merge-advice' },
						}),
					);
					await _pi.sendUserMessage(prompt, { deliverAs: 'followUp' });
				}
			} else if (action.action === 'retry') {
				await handleMerge(
					repoRoot,
					{ source: sourceWorktree, target: targetBranch, strategy },
					ctx,
					fromPanel,
				);
				return;
			} else if (action.action === 'shell') {
				await handleShell(repoRoot, ctx, targetBranch);
			} else if (action.action === 'pull') {
				// 用户主动拉取 target 最新（本地优先：仅此路径触发远端同步），成功后重试
				const pullRes = pullTargetLatest(repoRoot, targetBranch);
				if (pullRes.ok) {
					await handleMerge(
						repoRoot,
						{ source: sourceWorktree, target: targetBranch, strategy },
						ctx,
						fromPanel,
					);
				} else {
					ctx.ui.notify('拉取失败：' + pullRes.error, 'error');
				}
				return;
			}
			// close: 不动
			if (fromPanel) await handlePanel(repoRoot, ctx);
		} else {
			ctx.ui.notify(failureMsg, 'error');
		}
	}
}

// ═══════════════════════════════════════════
// rebase
// ═══════════════════════════════════════════

export async function handleRebase(
	repoRoot: string,
	flags: Record<string, string>,
	ctx: any,
): Promise<void> {
	const allWorktrees = getManagedWorktrees(repoRoot);
	const currentName = _getCurrentName(repoRoot, ctx.cwd);

	let sourceWorktree = flags.source || currentName || '';
	if (!sourceWorktree && allWorktrees.length > 0 && ctx.hasUI) {
		// Pick source from TUI
		const result = await showWorktreeTui(
			ctx,
			allWorktrees,
			currentName,
			'选择要变基的来源：',
			repoRoot,
		);
		if (
			result.action !== 'switch' &&
			result.action !== 'fork' &&
			result.action !== 'operations'
		) {
			ctx.ui.notify('Cancelled', 'info');
			return;
		}
		sourceWorktree = result.target || '';
	}

	if (!sourceWorktree || sourceWorktree === MAIN_CHECKOUT_NAME) {
		ctx.ui.notify(
			'Please specify --source <worktree-name> or switch to a worktree first.',
			'warning',
		);
		return;
	}

	const sourceBranch = 'wt/' + sourceWorktree;
	// 目标分支：显式 --target → 否则经解析链（本地优先，ADR-0061，不写死分支名）
	let ontoBranch: string;
	if (flags.target) {
		ontoBranch = flags.target;
	} else {
		try {
			const resolved = resolveTargetBranch(repoRoot);
			ontoBranch = resolved.branch;
			log.info('resolved rebase target branch', {
				branch: resolved.branch,
				source: resolved.source,
				local: resolved.isLocal,
			});
		} catch (err) {
			ctx.ui.notify(
				err instanceof TargetResolutionError ? err.message : `解析目标分支失败：${err}`,
				'error',
			);
			return;
		}
	}
	const sourceDir = resolveWorktreePath(repoRoot, sourceWorktree);

	log.info('rebasing', { source: sourceBranch, onto: ontoBranch, repo: basename(repoRoot) });
	// 进行中提示：本地 rebase 很快且 execRebase 同步阻塞，无需 notify/setStatus 进行中提示。
	// （pi 的 notify('info') 是聊天区持久行，rebase 完成后无紧随成功 notify 替换会残留）

	// Worktree-Local Rebase（ADR-0018）：变基在持有该分支的 worktree 目录内执行
	const result = execRebase(repoRoot, sourceBranch, ontoBranch, sourceDir, {
		fetch: flags.fetch !== undefined,
	});

	if (result.ok) {
		// P0-2: rebase 成功 → 步骤引导
		if (ctx.hasUI) {
			await showPostMergeGuide(ctx, repoRoot, result.message, 'rebase');
		} else {
			ctx.ui.notify(result.message, 'success');
		}
	} else if (result.conflicts.length > 0) {
		// P0-1: 冲突保留（execRebase 已不再自动 abort）
		const conflictItems = result.conflicts.map((f) => ({ file: f, lines: '' }));
		if (ctx.hasUI) {
			const action = await showConflictPanel(ctx, conflictItems, repoRoot);
			if (action.action === 'agent') {
				const confirmed = await ctx.ui.confirm?.(
					'让 Agent 自动修复这些冲突？',
					'Agent 会读取 git 历史与提交意图后直接修改你的工作区文件，\n可能覆盖你的改动、或做出与你预期不同的取舍。',
				);
				if (confirmed && _pi) {
					const prompt = buildConflictResolvePrompt({
						strategy: 'rebase',
						sourceBranch,
						targetBranch: ontoBranch,
						conflicts: conflictItems,
					});
					appendFact(
						_pi,
						makeFact({
							kind: 'inject',
							writer: 'worktree',
							channel: 'command',
							detail: { route: 'conflict-prompt', strategy: 'rebase' },
						}),
					);
					await _pi.sendUserMessage(prompt, { deliverAs: 'followUp' });
				}
			} else if (action.action === 'shell') {
				// rebase 冲突发生在源 worktree 内（sourceDir），不是主仓库
				await handleShell(repoRoot, ctx, sourceWorktree);
			} else if (action.action === 'abort') {
				// handleAbort 自动定位 worktree 内的 rebase 状态并 --abort
				await handleAbort(repoRoot, ctx);
			}
			// stay: 不动（保留冲突暂停状态，供 /worktree continue 或用户手工处理）
		} else {
			const summary = result.conflicts.map((f) => '  - ' + f).join('\n');
			ctx.ui.notify(
				'Rebase conflict in ' +
					result.conflicts.length +
					' file(s):\n' +
					summary +
					'\nUse /worktree continue or /worktree abort',
				'error',
			);
		}
	} else {
		ctx.ui.notify('Rebase failed: ' + result.message, 'error');
		// 失败收尾：仅当失败原因不是"冲突暂停"时才清理残留 rebase 状态。
		// 冲突暂停（isRebaseConflictPaused）说明 worktree 停在待解决状态且可能已有
		// 用户手工解决的进度——无条件 abort 会销毁这些进度（ADR-0018 冲突保留语义）。
		if (isRebaseConflictPaused(sourceDir)) {
			return;
		}
		try {
			// 非冲突失败时若残留 rebase 状态，从发起目录（worktree 内）abort
			execSync('git rebase --abort', { cwd: sourceDir, encoding: 'utf-8' });
		} catch {
			/* ignore */
		}
	}
}

// ═══════════════════════════════════════════
// 操作子菜单分发
// ═══════════════════════════════════════════

async function handleOperationsSubmenu(
	repoRoot: string,
	worktreeName: string,
	ctx: any,
): Promise<void> {
	const subResult = await showOperationSubmenu(ctx, worktreeName);

	switch (subResult.action) {
		case 'switch':
			await handleUse(repoRoot, { _positional: worktreeName }, ctx);
			break;
		case 'fork':
			await handleFork(repoRoot, worktreeName, ctx);
			break;
		case 'merge':
			await handleMerge(repoRoot, { source: worktreeName }, ctx, true);
			break;
		case 'rebase':
			await handleRebase(repoRoot, { source: worktreeName }, ctx);
			break;
		case 'delete':
			await handleDelete(repoRoot, { _positional: worktreeName }, ctx);
			break;
		case 'shell':
			handleShell(repoRoot, ctx, worktreeName);
			break;
		case 'cancel':
			// 返回面板
			await handlePanel(repoRoot, ctx);
			break;
	}
}

// ═══════════════════════════════════════════
// clean
// ═══════════════════════════════════════════

async function handleClean(
	repoRoot: string,
	flags: Record<string, string>,
	ctx: any,
): Promise<void> {
	const currentName = _getCurrentName(repoRoot, ctx.cwd);
	const exclude = new Set(currentName ? [currentName] : []);
	const dryRun = flags.dry !== undefined || flags['dry-run'] !== undefined;

	const merged = findMergedWorktrees(repoRoot, exclude);
	if (merged.length === 0) {
		ctx.ui.notify('No merged worktrees to clean.', 'info');
		return;
	}
	if (dryRun) {
		ctx.ui.notify(
			`Would remove:\n${merged.map((m) => `  ${m.name} (${m.branch})`).join('\n')}`,
			'info',
		);
		return;
	}

	// P1-1: 确认弹窗
	if (ctx.hasUI) {
		// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
		const confirmed = await ctx.ui.confirm(
			`Delete ${merged.length} merged worktree(s)?`,
			merged.map((m) => `  ${m.name} (${m.branch})`).join('\n'),
		);
		if (!confirmed) {
			ctx.ui.notify('已取消清理。', 'info');
			return;
		}
	}

	const results: string[] = [];
	for (const wt of merged) {
		const r = removeWorktree(repoRoot, wt.name);
		results.push(r.ok ? 'Removed ' + wt.name : r.message);
		if (r.ok) {
			results.push(...deleteWorktreeBranch(repoRoot, wt.name, true));
		}
	}
	ctx.ui.notify(results.join('\n'), 'info');
}

// ═══════════════════════════════════════════
// prune（清理孤儿 worktree 元数据 + 孤儿 session 目录提示）
// ═══════════════════════════════════════════

async function handlePrune(
	repoRoot: string,
	flags: Record<string, string>,
	ctx: any,
): Promise<void> {
	const dryRun = flags.dry !== undefined || flags['dry-run'] !== undefined;

	// 1. prune 前收集所有受管 worktree 记录（手动 rm -rf 的目录在 git 记录中仍存在，可被检测）
	const wts = getManagedWorktrees(repoRoot);

	// 2. 执行 git worktree prune（清理元数据中已不存在的目录记录）
	if (!dryRun) {
		try {
			execSync('git worktree prune', { cwd: repoRoot, encoding: 'utf-8' });
		} catch (err: any) {
			ctx.ui.notify(`prune failed: ${err.stderr?.trim() || err.message}`, 'error');
			return;
		}
	}

	// 3. 孤儿 session 目录检测：worktree 目录已不存在但其 session 目录还在（不自动删除）
	const orphanSessions = wts
		.filter((wt) => !existsSync(wt.path))
		.map((wt) => resolveSessionDir(wt.path))
		.filter((dir) => existsSync(dir));

	const lines: string[] = [];
	lines.push(
		dryRun
			? '修剪（预演）：将移除缺失目录的 git worktree 元数据。'
			: '已修剪 git worktree 元数据。',
	);
	if (orphanSessions.length > 0) {
		lines.push('Orphaned session directories (not deleted — clean manually):');
		for (const dir of orphanSessions) lines.push('  ' + dir);
	} else {
		lines.push('No orphaned session directories.');
	}
	ctx.ui.notify(lines.join('\n'), 'info');
}

// ═══════════════════════════════════════════
// continue（P0-3）
// ═══════════════════════════════════════════

async function handleContinue(repoRoot: string, ctx: any): Promise<void> {
	// 自动定位进行中的 merge/rebase 所在目录（main 根或 worktree，ADR-0018）
	const rebaseDir = findInProgressDir(repoRoot, 'rebase');
	const mergeDir = findInProgressDir(repoRoot, 'merge');

	if (!rebaseDir && !mergeDir) {
		ctx.ui.notify('No merge or rebase in progress.', 'info');
		return;
	}

	ctx.ui.notify('Continuing...', 'info');

	if (rebaseDir) {
		try {
			execSync('git add -u', { cwd: rebaseDir, encoding: 'utf-8' });
			execSync('git rebase --continue', { cwd: rebaseDir, encoding: 'utf-8' });
			ctx.ui.notify('Rebase continued successfully.', 'success');
			// 尝试 pop stash（如果有的话）
			popWorktreeStash(repoRoot);
		} catch (err: any) {
			ctx.ui.notify('Continue failed: ' + (err.stderr?.trim() || err.message), 'error');
		}
		return;
	}

	if (mergeDir) {
		// 合并需要用户先 git add 解决冲突的文件
		const conflictFiles = getConflictFiles(mergeDir);
		if (conflictFiles.length > 0) {
			ctx.ui.notify(
				'仍存在合并冲突，请先解决冲突，再 /worktree continue。\n' +
					'  或使用 /worktree abort 取消。',
				'warning',
			);
			return;
		}
		// 无冲突 → 尝试 git merge --continue
		try {
			execSync('git merge --continue --no-edit', {
				cwd: mergeDir,
				encoding: 'utf-8',
			});
			ctx.ui.notify('Merge continued successfully.', 'success');
			popWorktreeStash(repoRoot);
		} catch (err: any) {
			ctx.ui.notify('Continue failed: ' + (err.stderr?.trim() || err.message), 'error');
		}
	}
}

// ═══════════════════════════════════════════
// abort（P0-3）
// ═══════════════════════════════════════════

async function handleAbort(repoRoot: string, ctx: any): Promise<void> {
	// 自动定位进行中的 merge/rebase 所在目录（main 根或 worktree，ADR-0018）
	const rebaseDir = findInProgressDir(repoRoot, 'rebase');
	const mergeDir = findInProgressDir(repoRoot, 'merge');

	if (!rebaseDir && !mergeDir) {
		ctx.ui.notify('No merge or rebase to abort.', 'info');
		return;
	}

	ctx.ui.notify('Aborting...', 'info');

	if (rebaseDir) {
		try {
			execSync('git rebase --abort', { cwd: rebaseDir, encoding: 'utf-8' });
			ctx.ui.notify('Rebase aborted.', 'success');
			popWorktreeStash(repoRoot);
		} catch (err: any) {
			ctx.ui.notify('Abort failed: ' + (err.stderr?.trim() || err.message), 'error');
		}
	}
	if (mergeDir) {
		try {
			execSync('git merge --abort', { cwd: mergeDir, encoding: 'utf-8' });
			ctx.ui.notify('Merge aborted.', 'success');
			popWorktreeStash(repoRoot);
		} catch (err: any) {
			ctx.ui.notify('Abort failed: ' + (err.stderr?.trim() || err.message), 'error');
		}
	}
}

// ═══════════════════════════════════════════
// status（P0-3）
// ═══════════════════════════════════════════

function handleStatus(repoRoot: string, ctx: any): void {
	// 自动定位进行中的 merge/rebase 所在目录（main 根或 worktree，ADR-0018）
	const rebaseDir = findInProgressDir(repoRoot, 'rebase');
	const mergeDir = findInProgressDir(repoRoot, 'merge');

	if (rebaseDir) {
		const conflicts = getConflictFiles(rebaseDir);
		let branch = 'unknown';
		try {
			branch = execSync('git rev-parse --abbrev-ref HEAD', {
				cwd: rebaseDir,
				encoding: 'utf-8',
			}).trim();
		} catch {
			/* ignore */
		}
		const msg =
			'Rebase in progress on ' +
			branch +
			(conflicts.length > 0 ? '\nConflict files: ' + conflicts.join(', ') : '');
		ctx.ui.notify(msg, 'info');
	} else if (mergeDir) {
		const source = getMergeSourceBranch(mergeDir);
		const conflicts = getConflictFiles(mergeDir);
		const msg =
			'Merge in progress' +
			(source ? ' (merging ' + source + ')' : '') +
			(conflicts.length > 0 ? '\nConflict files: ' + conflicts.join(', ') : '');
		ctx.ui.notify(msg, 'info');
	} else {
		ctx.ui.notify('No merge or rebase in progress.', 'info');
	}
}

// ═══════════════════════════════════════════
// shell
// ═══════════════════════════════════════════

// ═══════════════════════════════════════════
// widget（切换 widget 可见性）
// ═══════════════════════════════════════════

function handleWidget(flags: Record<string, string>, ctx: any): void {
	const arg = flags._positional || '';
	if (arg === 'off') {
		log.info('widget hidden');
		try {
			// 尝试通过 widget-wrangler 或直接设置 widget
			ctx.ui.setStatus?.('pi-worktree', '');
		} catch {
			/* ignore */
		}
		ctx.ui.notify('Worktree widget hidden', 'info');
	} else if (arg === 'on') {
		log.info('widget visible');
		const repoRoot = getRepoRoot(ctx.cwd);
		if (repoRoot) {
			const wts = getManagedWorktrees(repoRoot);
			const currentName = _getCurrentName(repoRoot, ctx.cwd);
			const label = currentName ? `wt:${currentName}` : `main:${wts.length}`;
			try {
				ctx.ui.setStatus?.('pi-worktree', label);
			} catch {
				/* ignore */
			}
		}
		ctx.ui.notify('Worktree widget visible', 'info');
	} else {
		ctx.ui.notify(
			'Usage: /worktree widget <on|off>\n  on   Show worktree widget in status bar\n  off  Hide worktree widget',
			'info',
		);
	}
}

// 导出仅供单测直接驱动三分支 opener（ADR-0151 D5）；生产路径仍由 handleMerge 的 shell 动作调用。
export function handleShell(repoRoot: string, ctx: any, targetName?: string): void {
	const name = targetName || _getCurrentName(repoRoot, ctx.cwd);
	if (!name) {
		ctx.ui.notify('没有活跃的工作树，请先切换到其中一个。', 'warning');
		return;
	}

	const isMain = name === 'main';
	const targetDir = isMain ? repoRoot : resolveWorktreePath(repoRoot, name);
	if (!existsSync(targetDir)) {
		ctx.ui.notify(`Worktree directory not found: ${targetDir}`, 'error');
		return;
	}

	const inTmux = !!process.env.TMUX;
	const inWarp =
		process.env.TERM_PROGRAM === 'WarpTerminal' || !!process.env.WARP_IS_LOCAL_SHELL_SESSION;
	// 平台 URL opener（ADR-0151）：Windows 没有 `xdg-open`；用 rundll32 走
	// FileProtocolHandler，自定义协议（warp://）仍由系统协议处理器分发。
	const [opener, openerPrefix]: [string, string[]] =
		process.platform === 'darwin'
			? ['open', []]
			: process.platform === 'win32'
				? ['rundll32', ['url.dll,FileProtocolHandler']]
				: ['xdg-open', []];

	if (inTmux) {
		spawn('tmux', ['split-window', '-h', '-c', targetDir], { stdio: 'ignore' }).unref();
		ctx.ui.notify(`Opened shell in worktree "${name}"`, 'info');
	} else if (inWarp) {
		const url = `warp://action/new_tab?path=${encodeURIComponent(targetDir)}`;
		spawn(opener, [...openerPrefix, url], {
			detached: true,
			stdio: 'ignore',
		}).unref();
		ctx.ui.notify(`Opened Warp tab for worktree "${name}"`, 'info');
	} else if (process.platform === 'darwin') {
		ctx.ui.notify(
			`Worktree path:\n  ${targetDir}\nUse 'cd "${targetDir}"' or open a new terminal.`,
			'info',
		);
	} else {
		ctx.ui.notify(`cd "${targetDir}"`, 'info');
	}
}
