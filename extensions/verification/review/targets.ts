import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import { getMergeBase } from './git.js';
import { hydrateProfile, type ReviewProfile } from './profiles.js';

const log = createLogger('review');

// ═══════════════════════════════════════════════════════════════════════════
// 审查目标类型（与合并前一致）
// ═══════════════════════════════════════════════════════════════════════════

export type ReviewTarget =
	| { type: 'staged' }
	| { type: 'uncommitted' }
	| { type: 'baseBranch'; branch: string }
	| { type: 'commit'; sha: string; title?: string }
	| { type: 'sinceCommit'; sha: string; title?: string }
	| { type: 'pullRequest'; prNumber: number; baseBranch: string; title: string }
	| { type: 'folder'; paths: string[] };

/**
 * 循环修复的**有效审查目标**（ADR-0106）：
 *
 * 循环可收敛当且仅当「修复会改变被审工件」。`staged` 审的是 index，而修复落在工作区
 * （全程无 `git add`），故 index 不变、第二轮看到的内容与第一轮相同 → 从第二轮起降级为
 * `uncommitted`。其余可循环目标的工件就是工作区或文件本身，无需降级。
 *
 * 首轮永远用原目标：“这次提交到底改了什么”的语义不能被降级破坏。
 */
export function degradeLoopTarget(target: ReviewTarget, pass: number): ReviewTarget {
	if (pass === 1) return target;
	if (target.type === 'staged') return { type: 'uncommitted' };
	return target;
}

/**
 * 循环修复的交接消息：审查报告**原文** + `## fix` 提示词。
 *
 * 抽成纯函数以便单测（命令 handler 在闭包里，无法直接调用）。报告不截断、不改写——
 * 截断会静默丢发现项，改写等于又把「复述发现项」这层有损环节加回来。
 */
export function buildFixHandoffMessage(
	verb: string,
	reviewReport: string,
	fixPrompt: string,
): string {
	return [
		`以下是本轮${verb}的完整报告原文——直接取自${verb}分支的最后一条消息，未经二次总结，不会丢失任何发现项。它就是本次修复所依据的${verb}结论，请据此实施修复。`,
		'',
		'<review-report>',
		reviewReport.trim(),
		'</review-report>',
		'',
		fixPrompt.trim(),
	].join('\n');
}

/**
 * 「单条提交 × 循环修复」冲突的两句文案：**唯一**声明处。
 *
 * 选择器（提前反馈）与命令入口（兜底）是两条路径，但说的是同一条限制——两处各写一份文案
 * 必然漂移成两个说法，用户会以为是两种不同的错误（ADR-0153 D4 修订）。
 */
export const SINGLE_COMMIT_LOOP_WHY = '单条提交不能循环修复（修复不会改变已提交的历史）';
/** 恢复路径必须给出：循环模式仍然开着，用户不说清楚就只能靠试错去找设置项 */
export const SINGLE_COMMIT_LOOP_HINT = '请在「设置」里关闭循环修复，或改选「某提交之后」';

/**
 * 哪些目标适合循环修复：工件必须会因修复而改变。
 *
 * 单条提交档排除在外——它审的是历史，修复落在工作区而历史不变，第二轮看到的内容与第一轮相同。
 * `sinceCommit` 的工件是「锚点到工作区」，修复会改变它，故放行（ADR-0121 D4）。
 */
export function isLoopCompatibleTarget(target: ReviewTarget): boolean {
	return target.type !== 'commit';
}

/**
 * 目标是否属于该方案的可用档位（ADR-0121 D6）。
 *
 * `sinceCommit` 只在提供循环修复的方案下有定义：该档的价值就是「审 → 修 → 再审」的收敛回路，
 * 不循环的方案里的同名段只是占位文案，放行等于把这段自述当审查指令发给模型。
 * 三个现有方案都提供循环修复（ADR-0153 D1），故当前没有方案被拦；闸门留给将来新增的方案。
 * 选择器列表只是 UI 层，命令入口（`/review since`）能绕开它——两处都必须判同一个谓词，
 * 否则「闸门」只是列表里的一个 if。
 */
export function isTargetSupportedByProfile(
	profile: Pick<ReviewProfile, 'supportsLoopFixing'>,
	target: ReviewTarget,
): boolean {
	if (target.type === 'sinceCommit') return profile.supportsLoopFixing;
	return true;
}

export async function loadProjectReviewGuidelines(
	cwd: string,
	guidelinesFile: string,
): Promise<string | null> {
	log.debug('Searching for %s from cwd=%s', guidelinesFile, cwd);
	let currentDir = path.resolve(cwd);

	while (true) {
		const piDir = path.join(currentDir, '.pi');
		const guidelinesPath = path.join(currentDir, guidelinesFile);

		const piStats = await fs.stat(piDir).catch(() => null);
		if (piStats?.isDirectory()) {
			const guidelineStats = await fs.stat(guidelinesPath).catch(() => null);
			if (guidelineStats?.isFile()) {
				try {
					const content = await fs.readFile(guidelinesPath, 'utf8');
					const trimmed = content.trim();
					if (trimmed) {
						log.info(
							'Loaded %s from %s (%d chars)',
							guidelinesFile,
							guidelinesPath,
							trimmed.length,
						);
					}
					return trimmed ? trimmed : null;
				} catch (err) {
					log.warn(
						'Failed to read %s at %s: %s',
						guidelinesFile,
						guidelinesPath,
						err instanceof Error ? err.message : String(err),
					);
					return null;
				}
			}
			log.debug('No %s found at %s', guidelinesFile, currentDir);
			return null;
		}

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// 提示词构建（模板变量来自 profile.prompts，运行时替换）
// ═══════════════════════════════════════════════════════════════════════════

function fillTemplate(text: string, vars: Record<string, string>): string {
	let out = text;
	for (const [k, v] of Object.entries(vars)) {
		out = out.replace(new RegExp(`\\{${k}\\}`, 'g'), v);
	}
	return out;
}

/**
 * 组装模型真正收到的提示词：rubric + 连接语 + 目标段。
 *
 * 连接语按 profile 的 verb/object 生成——旧版写死英文的 code review 连接语，
 * 会让非代码审查方案（如 ADR 评审）收到误导性字样。
 */
export function composeFullPrompt(inputProfile: ReviewProfile, targetPrompt: string): string {
	const profile = hydrateProfile(inputProfile);
	return `${profile.prompts.get('rubric')}\n\n---\n\n请${profile.verb}以下范围内的${profile.object}：\n\n${targetPrompt}`;
}

export async function buildReviewPrompt(
	pi: ExtensionAPI,
	inputProfile: ReviewProfile,
	target: ReviewTarget,
	options?: { includeLocalChanges?: boolean },
): Promise<string> {
	const profile = hydrateProfile(inputProfile);
	const p = profile.prompts;
	// includeLocalChanges 只在 baseBranch / pullRequest 分支拼接 localChanges 段。
	// staged / uncommitted / commit / folder 直接返回原段——循环修复对所有非 commit 目标
	// 都传 true（见 isLoopCompatibleTarget），那些目标是 no-op 而非漏拼：staged 段本身
	// 就明令「不得包含未暂存或未跟踪的文件」。
	// sinceCommit 段**自包含**（已要求读未跟踪文件），故同样忽略 includeLocalChanges——
	// 叠上去会让模型收到两组重复且措辞冲突的指令（ADR-0121 D3）。
	const includeLocalChanges = options?.includeLocalChanges === true;

	switch (target.type) {
		case 'staged':
			return p.get('staged')!;

		case 'uncommitted':
			return p.get('uncommitted')!;

		case 'baseBranch': {
			const mergeBase = await getMergeBase(pi, target.branch);
			const basePrompt = mergeBase
				? fillTemplate(p.get('baseBranch')!, {
						baseBranch: target.branch,
						mergeBaseSha: mergeBase,
					})
				: fillTemplate(p.get('baseBranchFallback')!, { branch: target.branch });
			return includeLocalChanges ? `${basePrompt} ${p.get('localChanges')!}` : basePrompt;
		}

		case 'commit':
			if (target.title) {
				return fillTemplate(p.get('commitWithTitle')!, {
					sha: target.sha,
					title: target.title,
				});
			}
			return fillTemplate(p.get('commit')!, { sha: target.sha });

		case 'sinceCommit': {
			// 锚点提交自身不在范围内：`git diff <sha>`（不带 `..HEAD`）天然覆盖锚点之后的一切。
			// 与 commit / commitWithTitle 同型两段式：`fillTemplate()` 只替换显式传入的变量，
			// 未传的 `{title}` 会原样留在提示词里（ADR-0121 D2）。
			if (target.title?.trim()) {
				return fillTemplate(p.get('sinceCommitWithTitle')!, {
					sha: target.sha,
					title: target.title,
				});
			}
			return fillTemplate(p.get('sinceCommit')!, { sha: target.sha });
		}

		case 'pullRequest': {
			const mergeBase = await getMergeBase(pi, target.baseBranch);
			const vars = {
				prNumber: String(target.prNumber),
				title: target.title,
				baseBranch: target.baseBranch,
			};
			const basePrompt = mergeBase
				? fillTemplate(p.get('pullRequest')!, { ...vars, mergeBaseSha: mergeBase })
				: fillTemplate(p.get('pullRequestFallback')!, vars);
			return includeLocalChanges ? `${basePrompt} ${p.get('localChanges')!}` : basePrompt;
		}

		case 'folder':
			return fillTemplate(p.get('folder')!, { paths: target.paths.join(', ') });
	}
}

/** 开审提示里的目标短语（中文：与选择器、通知、日志同一语种） */
export function getUserFacingHint(_profile: ReviewProfile, target: ReviewTarget): string {
	switch (target.type) {
		case 'staged':
			return '已暂存区';
		case 'uncommitted':
			return '工作区全部变更';
		case 'baseBranch':
			return `对比基分支 '${target.branch}'`;
		case 'commit': {
			const shortSha = target.sha.slice(0, 7);
			return target.title ? `提交 ${shortSha}：${target.title}` : `提交 ${shortSha}`;
		}
		case 'sinceCommit': {
			const shortSha = target.sha.slice(0, 7);
			return target.title
				? `${shortSha} 之后的变更：${target.title}`
				: `${shortSha} 之后的变更`;
		}
		case 'pullRequest': {
			const shortTitle =
				target.title.length > 30 ? target.title.slice(0, 27) + '...' : target.title;
			return `PR #${target.prNumber}：${shortTitle}`;
		}
		case 'folder': {
			const joined = target.paths.join(', ');
			return joined.length > 40 ? `路径 ${joined.slice(0, 37)}...` : `路径 ${joined}`;
		}
	}
}
