/**
 * doc-review — 文稿评审（技术文章 / 全文提炼），profile 驱动 + 分块流程控制
 *
 * 与 `/review` 的区别：审的是**文稿本身**（成稿快照），不碰 git 目标维度（ADR-0096）。
 *
 * 读代码前先知道这几条约定（ADR 编号见 docs/adr/）：
 *
 * 1. **分块计划由代码产生或验算**（ADR-0077）：均分/按标题两种由代码算；「Agent 自主分」
 *    是模型提案 + 代码四条验算（无缺口/无重叠/单块 ≤2000 行且 ≤48KB/块数 ≤ 上限），
 *    不过则回喂具体错误重试 2 次，仍不过**降级为按标题分**并对用户可见。
 * 2. **阻塞级别是代码常量**（ADR-0079）：`BLOCKING_LEVELS = ['P0','P1']`，P2/P3 只报告。
 *    这推翻了 `/review` 的 P0/P1/P2 —— 文稿的 P2 无法穷尽，照搬会跑满轮次失败退出。
 * 3. **无参照源时 P0 整级停用**（ADR-0079）：`digest` 没给原文 → 只判内部一致，
 *    报告标注「未校验忠实度」，阻塞退化为仅 P1。代码事实，不是提示词里的嘱咐。
 * 4. **快照在 `<cwd>/tmp/.doc-review/<sessionId>/`**（ADR-0080）：目录自带 `.gitignore: *`；
 *    每轮评审前留 `pass-N.md`，当前文件与上轮快照 hash 不一致就停下询问。
 * 5. **报告是 custom entry**（ADR-0082）：代码解析条目、代码算数、代码渲染，
 *    **不参与 LLM 上下文**；模型只贡献合成轮的全局裁决文字。
 * 6. **判据是插件资产**（ADR-0081）：类型与 rubric 从插件目录读，用户不能增类型/改判据；
 *    可配的只有 ADR-0078 的三个数字（见 config.ts）。
 *
 * 命令：`/review doc [...]`（交互或带参）、`/review-end`（仅返回 / 返回并总结）。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { DynamicBorder } from '@earendil-works/pi-coding-agent';
import { Container, SelectList, Text, type SelectItem } from '@earendil-works/pi-tui';
import { appendFact, makeFact } from '@zenone/pi-journal';
import { docReviewCommands, renderDocReviewHelpText } from './command-help.js';
import { createLogger } from '@zenone/pi-logger';
import {
	TitleBar,
	promptPath,
	resolvePathInput,
	selectPanel,
	withPluginHelp,
	type PathHistory,
} from '@zenone/pi-tui-helpers';
import {
	CHUNK_STRATEGIES,
	HARD_MAX_BYTES,
	HARD_MAX_LINES,
	LOOP_MAX_PASSES,
	READ_HARD_CAP_BYTES,
	type ChunkPlan,
	type ChunkStrategy,
	type DocType,
	type Finding,
	type ParsedReview,
	type DimensionRating,
} from './types.js';
import { loadConfig, saveConfig } from './config.js';
import { fillTemplate, loadTypes } from './prompt-loader.js';
import {
	DEFAULT_LIMITS,
	adoptAgentPlan,
	checkEqualParts,
	countLines,
	planByLines,
	planChunks,
	validateChunkBytes,
	validateChunkPlan,
} from './chunking.js';
import {
	blockingFindings,
	countByPriority,
	mergeReviews,
	parseReview,
	verdictSaysBlocking,
} from './grading.js';
import {
	copySnapshot,
	ensureSessionDir,
	hashText,
	isUnchangedSinceSnapshot,
	sessionDir,
	writeSnapshot,
} from './snapshots.js';
import { appendReport, countSourceRefs, type ReportData } from './report.js';
import {
	binaryRejection,
	inspectDoc,
	largeDocPrompt,
	looksBinary,
	oversizedLineRejection,
	preferredStrategy,
	readCapRejection,
	strategiesFor,
	strategyNotice,
	type DocCapabilities,
} from './format.js';
import { resolveDocFile, ExtractError, type ExtractDeps, type ResolvedDoc } from './extract.js';
import { openSettingsPanel } from './settings-panel.js';
import {
	runWizard,
	strategyWasChosen,
	type DocRead,
	type WizardConstraints,
	type WizardState,
} from './wizard.js';

import { isCompacting, waitForCompactionToSettle } from '../compaction.js';
import { findNewUserMessageId } from '../branch-label.js';
import {
	collectTurnSnapshot,
	formatTurnSnapshot,
	waitForLandedPromptNode,
	waitForPromptLanded,
	waitForSessionIdle,
} from '../turn.js';
import {
	DOC_BRANCH_STATUS as BRANCH_STATUS,
	DOC_STATUS_KEY,
	getActiveDocRun,
	isDocReviewRunning,
	persistDocActive,
	restoreDocStatus,
	setActiveDocRun,
	setDocBranchWidget as setBranchWidget,
	setDocReviewRunning,
	setDocStatus as setStatus,
} from './state.js';

const log = createLogger('doc-review');

/** 单轮等待上限：分块评审可能很慢，但要能失败而不是永远挂着 */
const TURN_TIMEOUT_MS = 15 * 60 * 1000;
const POLL_MS = 100;

const TYPES = loadTypes();
const DEFAULT_TYPE = TYPES[0];
if (!DEFAULT_TYPE) throw new Error('doc-review: 未加载到任何类型');

/** 本会话确认过的路径（按用途分键） */
const PATHS_ENTRY = 'doc-review-paths';
const PATH_KEY_DOC = 'doc';
const PATH_KEY_SOURCE = 'source';

interface AssistantSnapshot {
	id: string;
	text: string;
	stopReason?: string;
}

function extractText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === 'object' && (block as { type?: string }).type === 'text') {
			const text = (block as { text?: unknown }).text;
			if (typeof text === 'string') parts.push(text);
		}
	}
	return parts.join('\n');
}

function getLastAssistant(ctx: ExtensionContext): AssistantSnapshot | null {
	const entries = ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as {
			id?: string;
			type?: string;
			message?: { role?: string; content?: unknown; stopReason?: string };
		};
		if (entry.type !== 'message' || entry.message?.role !== 'assistant') continue;
		return {
			id: entry.id ?? '',
			text: extractText(entry.message.content),
			stopReason: entry.message.stopReason,
		};
	}
	return null;
}

/**
 * 按提示词内容识别「本次提示词已落盘的 user 节点」的共享实现在 `../turn.js`
 * （`waitForLandedPromptNode`）：重试路径不能用「任意新 user 消息」判据。
 */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 一轮的结局。`aborted` = 用户按了 Esc（pi 把当前轮标记成 aborted）；
 * `error` = 模型/接口失败。两者都**不能**当作「拿到空回复继续下一块」。
 */
type TurnFate = 'ok' | 'aborted' | 'error' | 'timeout';

interface TurnResult {
	snapshot: AssistantSnapshot | null;
	fate: TurnFate;
}

/** 发一条 prompt 并捕获这一轮的助手输出（turn 开始 → 等待完成 → 取最后一条） */
async function sendAndCapture(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	prompt: string,
	tag: string,
): Promise<TurnResult> {
	const turnStartedAt = Date.now();
	log.info('send prompt: tag=%s, len=%d', tag, prompt.length);
	// 压缩进行中 prompt() 会静默失败：发送前等压缩收尾（工单 02/03 共用原语）
	const compactionWait = await waitForCompactionToSettle({
		logLabel: `doc-review-prompt:${tag}`,
		onWaitStart: () => {
			if (ctx.hasUI) {
				ctx.ui.setStatus(DOC_STATUS_KEY, '| doc-review: 等待上下文压缩完成…');
			}
		},
		onWaitEnd: () => {
			if (ctx.hasUI) restoreDocStatus(ctx);
		},
	});
	if (compactionWait.timedOut) {
		const detail = `等待上下文压缩超时（${compactionWait.elapsedMs}ms）`;
		log.error(
			'doc-review prompt not sent: tag=%s failureDetail=%s elapsedMs=%d compacting=%s timedOut=%s',
			tag,
			detail,
			Date.now() - turnStartedAt,
			isCompacting(),
			compactionWait.timedOut,
		);
		ctx.ui.notify(`${detail}，评审中止`, 'error');
		return { snapshot: null, fate: 'timeout' };
	}
	// 会话空闲稳定窗口 + 落盘确认（ADR-0190 D5）：与 /review 主路径共用同一套原语。
	const idleWaitHandlers = {
		onWaitStart: () => {
			if (ctx.hasUI) {
				ctx.ui.setStatus(DOC_STATUS_KEY, '| doc-review: 等待会话空闲…');
			}
		},
		onWaitTick: (elapsedMs: number) => {
			if (ctx.hasUI) {
				ctx.ui.setStatus(
					DOC_STATUS_KEY,
					`| doc-review: 等待会话空闲… ${Math.round(elapsedMs / 1000)}s`,
				);
			}
		},
		onWaitEnd: () => {
			if (ctx.hasUI) restoreDocStatus(ctx);
		},
	};
	const idleWait = await waitForSessionIdle(ctx, {
		logLabel: `doc-review-prompt:${tag}`,
		...idleWaitHandlers,
	});
	if (idleWait.timedOut) {
		const detail = `等待会话空闲超时（${idleWait.elapsedMs}ms）`;
		log.error(
			'doc-review prompt not sent: tag=%s failureDetail=%s elapsedMs=%d compacting=%s %s',
			tag,
			detail,
			Date.now() - turnStartedAt,
			isCompacting(),
			formatTurnSnapshot(
				collectTurnSnapshot(ctx, {
					baselineAssistantId: getLastAssistant(ctx)?.id || undefined,
				}),
			),
		);
		ctx.ui.notify(`${detail}，评审中止`, 'error');
		return { snapshot: null, fate: 'timeout' };
	}
	// 基线快照必须在压缩/空闲等待**之后**、发送之前取：等待期（最长 120s + 600s）里其他扩展的
	// 自动续跑或用户消息会产生新的助手消息，拿等待前的旧基线会把别人的轮次误判成本轮响应
	// （与 runtime.ts executeReview 的提示词快照同口径）。
	// 重试前还要再采样一次（见 attempt > 1）：退避等待期间同样可能产生新消息。
	let baseline = getLastAssistant(ctx)?.id ?? '';
	let seenEntryIds = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));
	const getPromptNodeId = () =>
		findNewUserMessageId(ctx.sessionManager.getEntries(), seenEntryIds);
	let landed = false;
	let sendError: string | undefined;
	for (let attempt = 1; attempt <= 2; attempt++) {
		if (attempt > 1) {
			log.warn(
				'doc-review prompt not landed; retrying send (attempt %d/2, tag=%s)',
				attempt,
				tag,
			);
			const retryIdle = await waitForSessionIdle(ctx, {
				logLabel: `doc-review-prompt:${tag}:retry`,
				...idleWaitHandlers,
			});
			if (retryIdle.timedOut) break;
			// 首条提示词可能只是落盘晚于 landing 超时：等空闲后复查，已送达就不再重发。
			// 复查只认「内容匹配的新 user 节点」：等待期间用户/其他扩展也可能产生 user 消息或
			// pending 队列，按「任意新 user 消息」会把别人的消息误判成本轮提示词已落盘而跳过重发。
			if (await waitForLandedPromptNode(ctx, seenEntryIds, prompt)) {
				landed = true;
				break;
			}
			// 确认首条未送达、准备重发：等待期间可能有其他轮次推进，必须重采样基线/条目集，
			// 否则会把别人的 user/助手消息误判成本轮提示词已落盘或本轮响应。
			baseline = getLastAssistant(ctx)?.id ?? '';
			seenEntryIds = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));
		}
		try {
			await Promise.resolve(pi.sendUserMessage(prompt, { deliverAs: 'followUp' }));
		} catch (error) {
			sendError = error instanceof Error ? error.message : String(error);
			log.warn(
				'doc-review prompt send failed (attempt %d/2, tag=%s): %s',
				attempt,
				tag,
				sendError,
			);
			continue;
		}
		if (await waitForPromptLanded(ctx, getPromptNodeId)) {
			landed = true;
			break;
		}
		log.warn(
			'doc-review prompt did not land within timeout (attempt %d/2, tag=%s)',
			attempt,
			tag,
		);
	}
	if (!landed) {
		const detail = sendError
			? `提示词发送失败：${sendError}`
			: '提示词未能送达（会话忙或提示词被丢弃）';
		log.error(
			'doc-review prompt not landed after 2 attempts: tag=%s failureDetail=%s elapsedMs=%d %s',
			tag,
			detail,
			Date.now() - turnStartedAt,
			formatTurnSnapshot(
				collectTurnSnapshot(ctx, { baselineAssistantId: baseline || undefined }),
			),
		);
		ctx.ui.notify(`${detail}，评审中止`, 'error');
		return { snapshot: null, fate: 'timeout' };
	}
	// 发送成功后才记 inject 事实：压缩等待/落盘确认失败时提示词并未送达
	appendFact(
		pi,
		makeFact({
			kind: 'inject',
			writer: 'doc-review',
			channel: 'command',
			mode: ctx.mode,
			detail: { route: 'doc-review-prompt', tag, promptChars: prompt.length },
		}),
	);

	const deadline = Date.now() + TURN_TIMEOUT_MS;
	let started = false;
	let lastTick = 0;
	while (Date.now() < deadline) {
		const snapshot = getLastAssistant(ctx);
		if (snapshot && snapshot.id !== baseline) {
			started = true;
			break;
		}
		const elapsed = Date.now() - turnStartedAt;
		if (ctx.hasUI && elapsed - lastTick >= 1000) {
			lastTick = elapsed;
			ctx.ui.setStatus(
				DOC_STATUS_KEY,
				`| doc-review: 等待评审响应… ${Math.round(elapsed / 1000)}s`,
			);
		}
		await sleep(POLL_MS);
	}
	if (ctx.hasUI) restoreDocStatus(ctx);
	if (!started) {
		const snapshotInfo = collectTurnSnapshot(ctx, {
			baselineAssistantId: baseline || undefined,
		});
		log.error(
			'doc-review turn failed: tag=%s stage=turn-start failureDetail=%s elapsedMs=%d %s',
			tag,
			'turn did not start in time',
			Date.now() - turnStartedAt,
			formatTurnSnapshot(snapshotInfo),
		);
		return { snapshot: null, fate: 'timeout' };
	}
	await ctx.waitForIdle();

	const snapshot = getLastAssistant(ctx);
	if (!snapshot) {
		const snapshotInfo = collectTurnSnapshot(ctx, {
			baselineAssistantId: baseline || undefined,
		});
		log.error(
			'doc-review turn failed: tag=%s stage=turn-end failureDetail=%s elapsedMs=%d %s',
			tag,
			'no assistant snapshot after idle',
			Date.now() - turnStartedAt,
			formatTurnSnapshot(snapshotInfo),
		);
		return { snapshot: null, fate: 'timeout' };
	}
	if (snapshot.stopReason === 'aborted' || snapshot.stopReason === 'error') {
		const snapshotInfo = collectTurnSnapshot(ctx, {
			baselineAssistantId: baseline || undefined,
			gotAssistant: snapshot,
		});
		log.warn(
			'turn ended abnormally: tag=%s stopReason=%s elapsedMs=%d %s',
			tag,
			snapshot.stopReason,
			Date.now() - turnStartedAt,
			formatTurnSnapshot(snapshotInfo),
		);
	}
	log.info(
		'turn done: tag=%s, chars=%d, stopReason=%s',
		tag,
		snapshot.text.length,
		snapshot.stopReason,
	);
	const fate: TurnFate =
		snapshot.stopReason === 'aborted'
			? 'aborted'
			: snapshot.stopReason === 'error'
				? 'error'
				: 'ok';
	return { snapshot, fate };
}

/**
 * 导航到分支基点，并清掉 pi 顺手塞进输入框的「目标消息全文」。
 *
 * pi 的 `navigateTree` 有个副作用：目标若是一条**用户消息**，它会把该消息的完整内容写进输入框
 * （语义是「改完再发一次」），且把 leaf 移到它的父节点。而 doc-review 的分支基点恰恰是首条用户消息
 * （见 `resolveBase`），于是每块/每轮导航回来都会把那条消息粘回输入框——如果当初是用
 * `/skill:xxx 需求…` 发的，粘回来的还是带 `<skill>` 标签的**展开后文本**，用户看到的就是
 * 「输入框里出现技能提示词」。
 *
 * 这份文本是导航的副产物、不是用户的草稿（pi 只在输入框为空时才写），所以直接清掉。
 */
async function navigateTo(
	ctx: ExtensionCommandContext,
	targetId: string,
	options: {
		summarize?: boolean;
		customInstructions?: string;
		replaceInstructions?: boolean;
	} = {},
): Promise<{ cancelled: boolean }> {
	const before = ctx.ui.getEditorText().trim();
	const result = await ctx.navigateTree(targetId, options);
	if (!result.cancelled && before === '' && ctx.ui.getEditorText().trim() !== '') {
		log.info(
			'cleared editor text injected by navigateTree (target %s is a user message)',
			targetId,
		);
		ctx.ui.setEditorText('');
	}
	return result;
}

/**
 * `leaf` 是否落在 `originId` 的根路径上（含 `leaf === originId`）。
 *
 * 不能用 `leaf !== originId` 判「仍停在评审分支上」：pi 的 `navigateTree` 目标若是一条**用户消息**，
 * 它把 leaf 移到该消息的父节点（见 `navigateTo` 注释）。而循环模式正常收尾时会 `navigateTo(originId)`
 * 回到原处，于是 `leaf !== originId` 依然成立——成功的一次循环会被报成「评审已中止」，
 * 还会持久化一个假返回点（随后 `/review-end` 又把那条用户消息粘回输入框）。
 *
 * 判据换成「leaf 与 originId 在同一条根路径上」：正常回到原处时二者必为祖先/自身关系；
 * 而中止时 leaf 已经落在新分支上（与 originId 分叉），两者互不为祖先。
 */
export function isOnOriginPath(
	ctx: Pick<ExtensionCommandContext, 'sessionManager'>,
	originId: string,
	leaf: string,
): boolean {
	return ctx.sessionManager.getBranch(originId).some((entry) => entry.id === leaf);
}

/** 回到本轮的分支基点（块之间/轮之间隔离上下文） */
async function ensureBase(ctx: ExtensionCommandContext, baseId: string): Promise<boolean> {
	const leaf = ctx.sessionManager.getLeafId();
	if (leaf === baseId) return true;
	const result = await navigateTo(ctx, baseId, { summarize: false });
	return !result.cancelled;
}

function resolveBase(ctx: ExtensionCommandContext): string | undefined {
	const entries = ctx.sessionManager.getEntries();
	const firstUser = entries.find(
		(entry) =>
			(entry as { type?: string }).type === 'message' &&
			(entry as { message?: { role?: string } }).message?.role === 'user',
	);
	return (
		(firstUser as { id?: string } | undefined)?.id ??
		ctx.sessionManager.getLeafId() ??
		undefined
	);
}

// ═══════════════════════════════════════════════════════════════════════════
// 分块计划
// ═══════════════════════════════════════════════════════════════════════════

function singleChunkPlan(text: string): ChunkPlan {
	const totalLines = countLines(text);
	return {
		strategy: 'headings',
		totalLines,
		chunks: [{ index: 1, start: 1, end: totalLines, label: '整篇' }],
	};
}

/** 行 + 字节两道验算合成一个「这个计划能不能用」的判断 */
function planProblems(plan: ChunkPlan, text: string, maxChunks: number): string[] {
	const limits = { maxLines: HARD_MAX_LINES, maxBytes: HARD_MAX_BYTES, maxChunks };
	const rowCheck = validateChunkPlan(plan, limits);
	const byteCheck = validateChunkBytes(plan, text, limits);
	return [...rowCheck.errors, ...byteCheck.errors];
}

function formatPlanForLog(plan: ChunkPlan): string {
	return plan.chunks
		.map((chunk) => `#${chunk.index} L${chunk.start}-${chunk.end} ${chunk.label}`)
		.join(' | ');
}

/**
 * 产出本轮的分块计划。
 * ≥ 阈值时才走策略；「Agent 自主分」的提案轮失败会降级为按标题分（必须对用户可见）。
 *
 * 导出供单测：阈值必须由调用方传入（见 `splitThresholdChars` 的注释），不能自己读配置。
 */
export async function buildPlan(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	opts: {
		type: DocType;
		path: string;
		sourcePath?: string;
		text: string;
		strategy: ChunkStrategy;
		parts?: number;
		forceStrategy: boolean;
		/**
		 * 本次运行的阈值，由调用方在向导开始前取定（见 handler 里的注释）。
		 * 这里**不重新 loadConfig()**：否则「是否问过策略屏」与「是否真的分块」会用两份不同的阈值。
		 */
		splitThresholdChars: number;
	},
	maxChunks: number,
): Promise<ChunkPlan | null> {
	if (!opts.forceStrategy && opts.text.length < opts.splitThresholdChars) {
		const single = singleChunkPlan(opts.text);
		const problems = planProblems(single, opts.text, maxChunks);
		if (problems.length === 0) {
			log.info(
				'below threshold (%d < %d) → single pass',
				opts.text.length,
				opts.splitThresholdChars,
			);
			return single;
		}
		// 低于阈值 ≠ 一定读得完：行/字节仍可能超单块硬上限（ADR-0077：单块也会被 read 静默截断）。
		// 这里按行硬切，不中止——文稿本身没问题，只是「一整块」这个假设不成立。
		const byLines = planByLines(opts.text, {
			maxLines: HARD_MAX_LINES,
			maxBytes: HARD_MAX_BYTES,
			maxChunks,
		});
		const splitProblems = planProblems(byLines, opts.text, maxChunks);
		if (splitProblems.length > 0) {
			log.error('below-threshold line split invalid: %s', splitProblems.join('; '));
			ctx.ui.notify(
				`分块计划无法通过验算：${splitProblems[0]}——本次评审中止（不会用读不完的块去问模型）`,
				'error',
			);
			return null;
		}
		log.warn(
			'below threshold (%d < %d) but single chunk invalid (%s) → split into %d chunks by lines',
			opts.text.length,
			opts.splitThresholdChars,
			problems[0],
			byLines.chunks.length,
		);
		ctx.ui.notify(
			`文稿低于分块阈值但整篇一块读不完（${problems[0]}）→ 已按行切为 ${byLines.chunks.length} 块`,
			'warning',
		);
		// notify 会滚掉，报告是持久产物：这条降级必须进 notes，否则事后看报告只有
		// 「strategy=equal + 3 块」，核不出「为什么低于阈值却被切了」。
		return {
			...byLines,
			notes: [
				`文稿低于分块阈值（${opts.text.length} < ${opts.splitThresholdChars} 字符）但整篇一块读不完（${problems[0]}），已按行切为 ${byLines.chunks.length} 块`,
			],
		};
	}

	if (opts.strategy === 'agent') {
		for (let attempt = 1; attempt <= 2; attempt++) {
			const prompt = fillTemplate(opts.type.prompts.get('plan') ?? '', {
				path: opts.path,
				planSourceHint: planSourceHint(opts.sourcePath),
				maxChunks,
				totalLines: countLines(opts.text),
			});
			const turn = await sendAndCapture(pi, ctx, prompt, `plan-try${attempt}`);
			// 中止/失败都不重试也不降级：用户按了 Esc 就别再打扰模型，调用失败也别拿猜的计划顶上
			if (turn.fate === 'aborted') {
				ctx.ui.notify('分块计划轮已中断（Esc），本次评审取消', 'warning');
				return null;
			}
			if (turn.fate !== 'ok' || !turn.snapshot) {
				ctx.ui.notify(`分块计划轮调用失败（${turn.fate}），本次评审取消`, 'error');
				return null;
			}
			const snapshot = turn.snapshot;
			if (snapshot.text.length > 2000) {
				log.warn(
					'agent plan looks like an echo (%d chars), rejected',
					snapshot.text.length,
				);
				ctx.ui.notify('分块计划输出过长（疑似回显原文），已作废', 'warning');
				continue;
			}
			const { plan, errors } = adoptAgentPlan(opts.text, snapshot.text, maxChunks);
			if (plan) {
				log.info('agent plan accepted: %d chunks', plan.chunks.length);
				return plan;
			}
			log.warn('agent plan rejected (attempt %d): %s', attempt, errors.join('; '));
			ctx.ui.notify(`分块计划未通过验算：${errors.slice(0, 3).join('；')}`, 'warning');
		}
		const fallback = planChunks({ text: opts.text, strategy: 'headings', maxChunks });
		const fallbackProblems = planProblems(fallback, opts.text, maxChunks);
		if (fallbackProblems.length > 0) {
			log.error('degraded plan is invalid: %s', fallbackProblems.join('; '));
			ctx.ui.notify(
				`分块计划无法通过验算：${fallbackProblems[0]}——本次评审中止（不会用读不完的块去问模型）`,
				'error',
			);
			return null;
		}
		ctx.ui.notify('已降级为「按 markdown 标题分」', 'warning');
		log.warn('agent plan failed → degraded to headings plan');
		return { ...fallback, degradedFrom: 'agent' };
	}

	const plan = planChunks({
		text: opts.text,
		strategy: opts.strategy,
		parts: opts.parts,
		maxChunks,
	});
	const problems = planProblems(plan, opts.text, maxChunks);
	if (problems.length > 0) {
		log.error('plan validation failed: %s', problems.join('; '));
		ctx.ui.notify(
			`分块计划无法通过验算：${problems[0]}——本次评审中止（不会用读不完的块去问模型）`,
			'error',
		);
		return null;
	}
	return plan;
}

// ═══════════════════════════════════════════════════════════════════════════
// prompt 组装
// ═══════════════════════════════════════════════════════════════════════════

/** 计划轮用的参照源提示：明确「有没有源」，避免模型对着不存在的源做对齐 */
function planSourceHint(sourcePath: string | undefined): string {
	return sourcePath
		? `本文有参照源：\`${sourcePath}\`。切块时优先让块的边界与原文对应章节对齐，便于逐块核对忠实度。`
		: '本文没有参照源：按文稿自身结构切块。';
}

function sourceRule(sourcePath: string | undefined): string {
	if (!sourcePath) return '本文没有参照源：不涉及原文核对，也不得评论忠实度。';
	return `改动涉及事实 / 数字 / 结论时，先到原文 \`${sourcePath}\` 用 grep / read 核对。`;
}

/** 参照源的准入样本：`looksBinary` 只看开头 8KB（魔数 + 控制字符比例） */
const SOURCE_SAMPLE_BYTES = 8192;

/**
 * 读参照源开头一段，用于「模型能不能 grep 它」的判定。
 *
 * 为什么只读样本：参照源常是几十 MB 的原文 / 日志，整读只为回答「是不是文本」不值当；
 * `looksBinary` 的判定本身也只用到开头。
 */
async function readSourceSample(file: string): Promise<string> {
	const handle = await fs.open(file, 'r');
	try {
		const buffer = Buffer.alloc(SOURCE_SAMPLE_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return buffer.subarray(0, bytesRead).toString('utf-8');
	} finally {
		await handle.close();
	}
}

function formatFindingForPrompt(finding: Finding): string {
	const where = finding.line === undefined ? 'L?' : `L${finding.line}`;
	const anchor = finding.anchor ? ` ${finding.anchor}` : '';
	const suggestion = finding.suggestion ? ` · 建议：${finding.suggestion}` : '';
	return `- [${finding.priority}] ${where}${anchor} · ${finding.problem}${suggestion}`;
}

function formatRatingsForPrompt(ratings: DimensionRating[]): string {
	if (ratings.length === 0) return '（无评级）';
	return ratings
		.map((rating) => `- ${rating.dimension}：${rating.level} · ${rating.note}`)
		.join('\n');
}

function chunkPrompt(
	type: DocType,
	options: {
		path: string;
		sourcePath?: string;
		start: number;
		end: number;
		index: number;
		total: number;
	},
): string {
	const template = type.prompts.get('chunk') ?? '';
	// 判据是插件资产（ADR-0081），必须**随每个块下发**：块提示里只写「按 rubric 判据」时，
	// 模型手里没有 rubric（doc-review 不注入 system prompt），实测它会去工作区找
	// `prompts.md`/rubric 文件（一次运行里 30+ 次 ls/cd/grep），在别的仓库里更是直接没有判据。
	const rubric = (type.prompts.get('rubric') ?? '').trim();
	const body = rubric
		? `以下是本次评审的**全部判据**（rubric）。只按它判级，不要去工作区查找 rubric / prompts 文件。\n\n${rubric}\n\n---\n\n${template}`
		: template;
	return fillTemplate(body, {
		path: options.path,
		start: options.start,
		end: options.end,
		index: options.index,
		total: options.total,
		sourceRule: sourceRule(options.sourcePath),
	});
}

function parseChanges(text: string): string[] {
	const changes: string[] = [];
	let inSection = false;
	for (const line of text.split('\n')) {
		if (/^\s*#{0,6}\s*改动清单/.test(line)) {
			inSection = true;
			continue;
		}
		if (!inSection) continue;
		const match = /^\s*[-*+]\s+(.+)$/.exec(line);
		if (match) changes.push(match[1].trim());
		else if (line.trim() !== '') inSection = false;
	}
	return changes.slice(0, 30);
}

// ═══════════════════════════════════════════════════════════════════════════
// 评审主流程
// ═══════════════════════════════════════════════════════════════════════════

/** 导出以便单测驱动（`test/vitest/extensions/doc-review-run.test.ts`） */
export interface RunOptions {
	type: DocType;
	path: string;
	sourcePath?: string;
	strategy: ChunkStrategy;
	parts?: number;
	forceStrategy: boolean;
	loop: boolean;
	baseId: string;
	originId?: string;
	/** 与向导同一份阈值（见 handler 里 pinning 注释） */
	splitThresholdChars: number;
	/** 原始文件（PDF 提取的场景；报告里要能追溯到源文件） */
	originPath?: string;
	/**
	 * 与向导同一份块数上限。**不能在这里重新 loadConfig()**：设置页会在向导中途更新
	 * configStore 缓存（`saveConfig`），重读会让「能力闸门/段数屏」用旧值、`buildPlan` 用新值，
	 * 用户按默认路径走完所有屏后才在 `buildPlan` 被中止。
	 */
	maxChunks: number;
}

/**
 * 大文稿确认（B 类对话框：由用户显式发起的 `/review doc` 走到 `runReview` 时触发，不是自动弹出的）。
 * 无人可确认时按取消处理——扩大块数意味着更长耗时与更高花费，不能替用户默认点头。
 */
async function confirmRaiseCap(
	ctx: ExtensionCommandContext,
	caps: DocCapabilities,
	maxChunks: number,
): Promise<boolean> {
	const prompt = largeDocPrompt(caps, maxChunks);
	if (!ctx.hasUI) {
		ctx.ui.notify(`${prompt}（无界面可确认，已取消）`, 'error');
		return false;
	}
	const continueOption = `继续（上限提到 ${caps.minChunks} 块）`;
	// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
	const answer = await ctx.ui.select(prompt, [continueOption, '取消']);
	// 整串比较（与 `askStrategyStep` 一致）：按前缀判会让改文案变成静默取消
	return answer === continueOption;
}

export async function runReview(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	opts: RunOptions,
): Promise<void> {
	try {
		await runReviewInner(pi, ctx, opts);
	} finally {
		// 任何退出路径（正常完成 / Esc 中断 / 抛错）都要摘掉运行期 widget：
		// 它会占 transcript 的行，留着会把随后渲染的报告卡片顶出视口。
		setBranchWidget(ctx, undefined);
	}
}

async function runReviewInner(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	opts: RunOptions,
): Promise<void> {
	const sessionId = ctx.sessionManager.getSessionId();
	const dir = sessionDir(ctx.cwd, sessionId);
	// 参照源与评审对象同口径：PDF 先提取成文本，二进制明确拒绝。
	// 交互流里 `askSourceStep` 已做过同样的准入；这里兜命令行 `--source`（它跳过了参照源屏）。
	// 为什么必须拦截：prompt 让模型「到原文 grep / read 核对」，二进制既 grep 不了也拿不到行号，
	// 而 `allowP0` / `sourceChecked` 只按「有没有路径」放行 P0——报告会把「没核对到」说成「已核对」。
	if (opts.sourcePath) {
		let resolvedSource: ResolvedDoc;
		try {
			resolvedSource = await resolveDocFile(opts.sourcePath, dir);
		} catch (error) {
			// 边界：提取类失败（缺 pdftotext / 扫描件）自带可执行信息，原样呈现；不降级成「无参照源」
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`参照源不可用：${message}`, 'error');
			log.error('refused: unusable source %s: %s', opts.sourcePath, message);
			return;
		}
		if (looksBinary(await readSourceSample(resolvedSource.path))) {
			ctx.ui.notify(binaryRejection(opts.sourcePath, '参照源'), 'error');
			log.error('refused: binary source %s', opts.sourcePath);
			return;
		}
		if (resolvedSource.path !== opts.sourcePath) {
			log.info(
				'source resolved to extracted text: %s → %s',
				opts.sourcePath,
				resolvedSource.path,
			);
		}
		opts = { ...opts, sourcePath: resolvedSource.path };
	}
	// 评审对象解析：PDF 在这里换成提取出的文本，之后所有读取/分块/报告都指向它
	const resolvedDoc = await resolveDocFile(opts.path, dir);
	if (resolvedDoc.extractedFrom) {
		log.info(
			'reviewing extracted text: %s (from %s)',
			resolvedDoc.path,
			resolvedDoc.extractedFrom,
		);
		opts = { ...opts, path: resolvedDoc.path };
	}
	// PDF 的评审对象是会话内的临时提取稿（自忽略、随会话销毁、重复提取会覆盖同名文件）：
	// 循环修复的修订只会落在那一份稿子里，用户的原 PDF 一个字也不会变——报告里的「修订」会让人
	// 以为原稿已改好。向导的模式屏对 PDF 不提供这个选项；这里兼做底部兑底（`--path xxx.pdf`
	// 会跳过目标屏/模式屏，只有这里知道它到底是不是提取稿）。
	// 判据必须同时看 `originPath`：向导的目标屏已经把 `path` 换成提取稿（`resolveDocFile` 只看到
	// `.txt`，`extractedFrom` 为 undefined），原 PDF 只能从向导传下来的 `originPath` 认出来。
	const extractedFrom = opts.originPath ?? resolvedDoc.extractedFrom;
	if (opts.loop && extractedFrom) {
		ctx.ui.notify(
			`PDF 提取稿不支持「循环修复」：修订只能落在临时提取稿上，原文件 ${extractedFrom} 不会变；已改为只审不改`,
			'warning',
		);
		log.warn('loop disabled for extracted pdf: %s', extractedFrom);
		opts = { ...opts, loop: false };
	}
	// 无参照源时 P0 整级停用（ADR-0079）：digest 必须给原文才允许判「失真」
	const allowP0 = opts.type.reference === 'none' ? true : Boolean(opts.sourcePath);

	// 内存硬上限：这条必须在整读之前命中（1GB 日志读进来会直接拖垮进程，确认也救不了）
	const stat = await fs.stat(opts.path);
	if (stat.size > READ_HARD_CAP_BYTES) {
		ctx.ui.notify(readCapRejection(stat.size), 'error');
		log.error('refused: %d bytes > read cap %d', stat.size, READ_HARD_CAP_BYTES);
		return;
	}
	// 读完才能判二进制/超长行；大小粗筛已经挡在整读之前
	const original = await fs.readFile(opts.path, 'utf-8');
	// 能力闸门：不是文本 → 拒绝（实测 14.5MB PDF 被当文本切成 297 块，跑了 3 分钟产出幻觉报告）
	const caps = inspectDoc(original);
	if (caps.format === 'binary') {
		ctx.ui.notify(binaryRejection(opts.path), 'error');
		log.error('refused: binary document %s', opts.path);
		return;
	}
	// 单行超单块上限：按行切分救不了 → 硬拒
	if (caps.oversizedLine !== undefined) {
		ctx.ui.notify(oversizedLineRejection(caps), 'error');
		log.error(
			'refused: oversized line %d (%d bytes) in %s',
			caps.oversizedLine,
			caps.totalBytes,
			opts.path,
		);
		return;
	}
	// 超出默认包络：不阻拦，问一次就把**本次**上限提到够用（不改配置，不动长期状态）
	if (caps.minChunks > opts.maxChunks) {
		if (!(await confirmRaiseCap(ctx, caps, opts.maxChunks))) {
			log.info(
				'cancelled at large-doc confirm: need %d > %d',
				caps.minChunks,
				opts.maxChunks,
			);
			ctx.ui.notify('已取消本次评审（未发送任何块）', 'info');
			return;
		}
		opts = { ...opts, maxChunks: caps.minChunks };
		ctx.ui.notify(`本次块数上限提到 ${caps.minChunks} 块`, 'info');
		log.info('raised maxChunks for this run: %d', caps.minChunks);
	}
	await writeSnapshot(dir, 0, original);
	log.info(
		'run start: type=%s, path=%s, chars=%d, source=%s, loop=%s, strategy=%s',
		opts.type.id,
		opts.path,
		original.length,
		opts.sourcePath ?? '-',
		opts.loop,
		opts.strategy,
	);
	// 进行中：状态栏从第一刻就有东西，用户知道「在跑」以及「怎么停」。
	// 措辞是「中断」不是「停止」：Esc 是 pi 的原生中断，插件不绑定、也不拦截它（见 tui-interaction-patterns 3.5.1）。
	// 文案必须区分「在评审分支里跑」与「在当前会话里跑」：没有 originId 时并没有新会话
	const where = opts.originId ? '评审分支 · 新会话' : '当前会话';
	setStatus(ctx, `${opts.type.label} 评审中（${where}）· Esc 中断`);
	setBranchWidget(ctx, `文稿分析中（${where}）· ${opts.type.label} · 逐块评审`);
	if (!allowP0) {
		ctx.ui.notify('未提供参照源：本次不校验忠实度，P0 级停用（仅 P1 阻塞）', 'warning');
		log.warn('P0 disabled for this run (no reference source)');
	}

	const changes: string[] = [];
	// 只放「整趟运行」的说明（如 PDF 来源）；每轮的计划说明进 `passNotes`，否则循环 N 轮会重复 N 次
	const baseNotes: string[] = [];
	if (extractedFrom) baseNotes.push(`评审对象是 PDF 提取文本（来源：${extractedFrom}）`);
	let pass = 0;
	let coverage = { done: 0, total: 0, chunks: [] as ChunkPlan['chunks'] };
	let report: ReportData | null = null;

	while (pass < LOOP_MAX_PASSES) {
		pass += 1;
		const text = await fs.readFile(opts.path, 'utf-8');
		// 本轮产生的说明（计划降级 / 小节合并 / 输出截断）：report 每轮重建，跨轮累积会重复
		const passNotes: string[] = [];

		if (pass > 1) {
			const check = await isUnchangedSinceSnapshot(opts.path, dir, pass - 1);
			if (!check.unchanged) {
				log.warn(
					'file changed outside the loop (snapshot=%s current=%s)',
					check.snapshotHash,
					check.currentHash,
				);
				const choice = await selectPanel(ctx, 'doc-review · 文稿被外部修改', [
					'继续（以当前文件为准）',
					'中止评审',
				]);
				if (choice !== '继续（以当前文件为准）') {
					ctx.ui.notify('已中止：文稿被外部修改，评审结果不作数', 'warning');
					return;
				}
				await writeSnapshot(dir, pass - 1, text);
			}
		}

		const plan = await buildPlan(pi, ctx, { ...opts, text }, opts.maxChunks);
		// null = 计划轮被中止 / 调用失败 / 计划无法通过验算（原因已在 buildPlan 内告知）
		if (plan === null) return;
		if (plan.degradedFrom) passNotes.push(`分块策略从「${plan.degradedFrom}」降级为按标题分`);
		if (plan.notes) passNotes.push(...plan.notes);
		log.info(
			'plan: strategy=%s, chunks=%d → %s',
			plan.strategy,
			plan.chunks.length,
			formatPlanForLog(plan),
		);

		const reviews: ParsedReview[] = [];
		let doneChunks = 0;
		for (const chunk of plan.chunks) {
			if (!(await ensureBase(ctx, opts.baseId))) {
				ctx.ui.notify('导航被取消，评审中止', 'warning');
				return;
			}
			setStatus(
				ctx,
				`${opts.loop ? '循环 ' : ''}pass ${pass} · 块 ${chunk.index}/${plan.chunks.length} · Esc 中断`,
			);
			setBranchWidget(
				ctx,
				`文稿分析中（${where}）· 块 ${chunk.index}/${plan.chunks.length} · pass ${pass}`,
			);
			const turn = await sendAndCapture(
				pi,
				ctx,
				chunkPrompt(opts.type, {
					path: opts.path,
					sourcePath: opts.sourcePath,
					start: chunk.start,
					end: chunk.end,
					index: chunk.index,
					total: plan.chunks.length,
				}),
				`chunk-p${pass}-${chunk.index}`,
			);
			// 用户按 Esc（aborted）→ 立刻停：绝不再发下一块（UAT 实测曾连发 22 块）
			if (turn.fate === 'aborted') {
				ctx.ui.notify(
					`评审已中断（Esc）：已完成 ${doneChunks}/${plan.chunks.length} 块，本次不产出报告`,
					'warning',
				);
				log.warn('aborted by user at chunk %d/%d', chunk.index, plan.chunks.length);
				return;
			}
			if (turn.fate !== 'ok' || !turn.snapshot) {
				ctx.ui.notify(
					`第 ${chunk.index} 块调用失败（${turn.fate}），评审中止——已完成 ${doneChunks}/${plan.chunks.length} 块`,
					'error',
				);
				log.error(
					'turn failed at chunk %d/%d: %s',
					chunk.index,
					plan.chunks.length,
					turn.fate,
				);
				return;
			}
			const snapshot = turn.snapshot;
			if (snapshot.stopReason === 'length') {
				passNotes.push(`块 ${chunk.index} 的输出被截断（stopReason=length）`);
			}
			reviews.push(parseReview(snapshot.text, { allowP0 }));
			doneChunks += 1;
		}

		// 合成轮：只给汇总（条目不重读全文），产出全局裁决
		const aggregated = mergeReviews(reviews);
		if (!(await ensureBase(ctx, opts.baseId))) {
			ctx.ui.notify('导航被取消，评审中止', 'warning');
			return;
		}
		setStatus(ctx, `${opts.loop ? '循环 ' : ''}pass ${pass} · 合成 · Esc 中断`);
		setBranchWidget(ctx, `文稿分析中（${where}）· 合成全局裁决 · pass ${pass}`);
		const synthPrompt = fillTemplate(opts.type.prompts.get('synthesize') ?? '', {
			findings:
				aggregated.findings.length > 0
					? aggregated.findings.map(formatFindingForPrompt).join('\n')
					: '（各块未报出带位置的发现）',
			ratings: formatRatingsForPrompt(aggregated.ratings),
			path: opts.path,
			sourceRule: sourceRule(opts.sourcePath),
		});
		const synthTurn = await sendAndCapture(pi, ctx, synthPrompt, `synthesize-p${pass}`);
		if (synthTurn.fate === 'aborted') {
			ctx.ui.notify('评审已中断（Esc）：合成轮未执行，本次不产出报告', 'warning');
			log.warn('aborted by user at synthesize round');
			return;
		}
		if (synthTurn.fate !== 'ok' || !synthTurn.snapshot) {
			ctx.ui.notify(`合成轮调用失败（${synthTurn.fate}），评审中止`, 'error');
			log.error('synthesize failed: %s', synthTurn.fate);
			return;
		}
		const synthSnapshot = synthTurn.snapshot;
		// 合成轮要产出「全局裁决」，截断或空回复等于没有裁决；此时出报告会伪装成已评审全文
		if (synthSnapshot.stopReason === 'length' || synthSnapshot.text.trim() === '') {
			const reason =
				synthSnapshot.stopReason === 'length'
					? '合成轮输出被截断（达到输出上限）'
					: '合成轮返回空内容';
			ctx.ui.notify(
				`${reason}：全局裁决不可用，本次不产出报告（块级发现 ${aggregated.findings.length} 条已丢弃，请重跑）`,
				'error',
			);
			log.error(
				'synthesize unusable: stopReason=%s, chars=%d',
				synthSnapshot.stopReason ?? '-',
				synthSnapshot.text.length,
			);
			return;
		}
		const synthParsed = parseReview(synthSnapshot.text, { allowP0 });
		const merged = mergeReviews([aggregated, synthParsed]);

		coverage = { done: doneChunks, total: plan.chunks.length, chunks: plan.chunks };

		const blocking = blockingFindings(merged.findings);
		const blockingByVerdict =
			merged.findings.length === 0 && synthSnapshot
				? verdictSaysBlocking(synthSnapshot.text)
				: false;
		const isBlocking = blocking.length > 0 || blockingByVerdict;
		const counts = countByPriority(merged.findings);

		report = {
			typeLabel: opts.type.label,
			path: opts.path,
			sourcePath: opts.sourcePath,
			sourceChecked: allowP0 && Boolean(opts.sourcePath),
			sampled: countSourceRefs(merged.findings, merged.plus),
			mode: opts.loop ? 'loop' : 'review-only',
			passes: pass,
			coverage,
			verdict: isBlocking ? 'blocking' : 'clean',
			counts,
			blocking,
			nonBlocking: merged.findings.filter(
				(finding) => finding.priority === 'P2' || finding.priority === 'P3',
			),
			unlocated: merged.unlocated,
			plus: merged.plus,
			ratings: dedupeRatings(merged.ratings),
			notes: [...baseNotes, ...passNotes, ...merged.crossNotes],
			changes: [...changes],
		};

		log.info(
			'pass %d done: chunks=%d/%d, findings=%d (P0=%d,P1=%d), blocking=%s',
			pass,
			doneChunks,
			plan.chunks.length,
			merged.findings.length,
			counts.P0,
			counts.P1,
			isBlocking,
		);

		if (!opts.loop || !isBlocking) break;
		if (pass >= LOOP_MAX_PASSES) break;

		// 修订轮：真改原文件（ADR-0080），改前核对参照源，改后列改动清单
		const beforeHash = await currentHash(opts.path);
		if (!(await ensureBase(ctx, opts.baseId))) {
			ctx.ui.notify('导航被取消，评审中止', 'warning');
			return;
		}
		setStatus(ctx, `循环 pass ${pass} · 修订 · Esc 中断`);
		ctx.ui.notify(
			`pass ${pass}：存在阻塞项（P0 ×${counts.P0}，P1 ×${counts.P1}），开始修订`,
			'info',
		);
		const fixTurn = await sendAndCapture(
			pi,
			ctx,
			fillTemplate(opts.type.prompts.get('fix') ?? '', {
				path: opts.path,
				sourcePath: opts.sourcePath ?? '',
				sourceRule: sourceRule(opts.sourcePath),
			}),
			`fix-p${pass}`,
		);
		if (fixTurn.fate === 'aborted') {
			// Esc 只中止生成，**不回滚**已执行的 edit/write 工具：必须核对文件才能说「未改动」。
			const afterAbort = await currentHash(opts.path);
			if (afterAbort === beforeHash) {
				ctx.ui.notify('已中断（Esc）：本轮未改动文稿', 'warning');
				log.warn('fix pass aborted by user (no change)');
			} else {
				ctx.ui.notify(
					`已中断（Esc）：文稿已被改动（pass ${pass} 未完成），请先核对 ${opts.path} 再重试`,
					'error',
				);
				log.warn('fix pass aborted after partial edit (hash changed)');
			}
			return;
		}
		if (fixTurn.fate !== 'ok' || !fixTurn.snapshot) {
			ctx.ui.notify(`修订轮调用失败（${fixTurn.fate}），循环中止`, 'error');
			return;
		}
		const fixSnapshot = fixTurn.snapshot;
		changes.push(...parseChanges(fixSnapshot.text).map((change) => `pass ${pass}：${change}`));

		const afterHash = await currentHash(opts.path);
		if (afterHash === beforeHash) {
			ctx.ui.notify('修订轮没有产生改动，循环停止（保留现有报告）', 'warning');
			log.warn('fix pass produced no change; stop loop');
			break;
		}
		await copySnapshot(dir, pass, opts.path);
	}

	if (pass >= LOOP_MAX_PASSES) {
		ctx.ui.notify(`循环达到 ${LOOP_MAX_PASSES} 轮上限，仍有阻塞项——按失败处理`, 'warning');
		if (report) report.notes.push(`达到 ${LOOP_MAX_PASSES} 轮上限，仍有阻塞项`);
	}

	setStatus(ctx, undefined);

	if (opts.loop) {
		// 循环模式自动收尾：先回到原分支，再把报告 append 在原分支（ADR-0083 D5）
		if (opts.originId) {
			await navigateTo(ctx, opts.originId, { summarize: false });
		}
		// 摘 widget 必须在 appendReport **之前**：报告卡片首次渲染时 widget 还挂着，
		// 就正好落在注释里担心的「占行把卡片标题顶出视口」那个窗口里。
		setBranchWidget(ctx, undefined);
		if (report) appendReport(pi, report);
		setActiveDocRun(null);
		persistDocActive(pi, null);
		ctx.ui.notify(
			report && report.verdict === 'clean'
				? `循环完成：无阻塞项（${pass} 轮）`
				: `循环结束：仍有阻塞项（${pass} 轮），详见报告`,
			report && report.verdict === 'clean' ? 'info' : 'warning',
		);
		return;
	}

	// 同上：先摘 widget，再让报告卡片渲染
	setBranchWidget(ctx, undefined);
	if (report) appendReport(pi, report);
	// 只有 fresh 模式才有返回点（opts.originId）。「当前会话」模式无处可回：设 active 会让状态栏和
	// 完成提示指向一个不存在的返回点，且无 originId 的 active 在 /reload 后会被 restoreActive 丢弃。
	const activeRun = opts.originId
		? {
				originId: opts.originId,
				typeId: opts.type.id,
				path: opts.path,
				sourcePath: opts.sourcePath,
				loop: opts.loop,
			}
		: null;
	setActiveDocRun(activeRun);
	persistDocActive(pi, activeRun);
	setStatus(ctx, activeRun ? BRANCH_STATUS : undefined);
	ctx.ui.notify(
		`评审完成：${report?.verdict === 'clean' ? '无阻塞项' : `阻塞 P0 ×${report?.counts.P0 ?? 0} / P1 ×${report?.counts.P1 ?? 0}`}` +
			(activeRun ? '；完成后用 /review-end 返回' : '（当前会话模式，无需返回）'),
		report?.verdict === 'clean' ? 'info' : 'warning',
	);
}

async function currentHash(file: string): Promise<string> {
	return hashText(await fs.readFile(file, 'utf-8'));
}

function dedupeRatings(ratings: DimensionRating[]): DimensionRating[] {
	const seen = new Map<string, DimensionRating>();
	for (const rating of ratings) {
		// 同一维度多块各自评级时保留最后一次（合成轮的评级更全局）
		seen.set(rating.dimension, rating);
	}
	return [...seen.values()];
}

// ═══════════════════════════════════════════════════════════════════════════
// 交互选择器
// ═══════════════════════════════════════════════════════════════════════════

async function selectItem(
	ctx: ExtensionContext,
	title: string,
	items: SelectItem[],
	/** 导航键（dim）；命令等价动作用 `opts.action` 单独给，别靠拆字符串猜 */
	nav = '↑↓ 选择 · Esc 返回上一步',
	context = '',
	initialIndex = 0,
	opts: { action?: string; note?: string } = {},
): Promise<string | null> {
	// 终端专用组件：判据必须是 mode==='tui'（ADR-0068 D8），RPC 下 custom 是空实现
	if (ctx.mode !== 'tui') {
		log.warn('selectItem called outside TUI mode (%s)', ctx.mode);
		// 原因 + 与面板 `?` 同源的文本帮助合成一条：两条 notify 会互相覆盖（ADR-0139 D6）
		ctx.ui.notify(
			`该选择器需要 TUI 交互模式（RPC 下无面板组件）\n\n${renderDocReviewHelpText()}`,
			'error',
		);
		return null;
	}
	// dialog-source: human 命令入口：/review doc 选择器组件提供者（ADR-0161 B 类）
	return ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		const container = new Container();
		container.addChild(
			new TitleBar(`doc-review · ${title}`, (text) => theme.fg('accent', theme.bold(text))),
		);
		if (context) container.addChild(new Text(theme.fg('muted', `  ${context}`)));
		// 能力提示（如「按标题分不可选」的原因）是说明，不是动作标记：用 dim 独占一行
		if (opts.note) container.addChild(new Text(theme.fg('dim', `  ${opts.note}`)));
		const list = new SelectList(items, Math.min(items.length, 10), {
			selectedPrefix: (text) => theme.fg('accent', text),
			selectedText: (text) => theme.fg('accent', text),
			description: (text) => theme.fg('muted', text),
			scrollInfo: (text) => theme.fg('dim', text),
			noMatch: (text) => theme.fg('warning', text),
		});
		list.onSelect = (item) => done(item.value);
		list.onCancel = () => done(null);
		if (initialIndex > 0 && initialIndex < items.length) list.setSelectedIndex(initialIndex);
		container.addChild(list);
		container.addChild(
			new Text(
				theme.fg('accent', opts.action ?? 'Enter 确认') + theme.fg('dim', ` · ${nav}`),
			),
		);
		container.addChild(new DynamicBorder((text) => theme.fg('accent', text)));
		return withPluginHelp(
			{
				render: (width: number) => container.render(width),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => {
					list.handleInput(data);
					tui.requestRender();
				},
			},
			{
				commands: docReviewCommands,
				title: 'doc-review',
				rows: () => tui.terminal.rows,
				refresh: () => tui.requestRender(),
				accent: (text: string) => theme.fg('accent', text),
				hintStyle: (text: string) => theme.fg('dim', text),
				ui: ctx.ui,
				close: () => done(null),
			},
		);
	});
}

type TypeChoice = DocType | 'settings' | null;

async function selectType(
	ctx: ExtensionContext,
	context = '',
	currentId?: string,
): Promise<TypeChoice> {
	const items: SelectItem[] = [
		...TYPES.map((type) => ({
			value: type.id,
			label: type.label,
			description: type.description,
		})),
		{ value: 'settings', label: '分块设置…', description: '(阈值 / 默认策略 / 块数上限)' },
	];
	const picked = await selectItem(
		ctx,
		'文稿评审类型',
		items,
		'Esc 取消命令',
		context,
		currentId ? TYPES.findIndex((type) => type.id === currentId) : 0,
	);
	if (!picked) return null;
	if (picked === 'settings') return 'settings';
	return TYPES.find((type) => type.id === picked) ?? null;
}

async function selectTarget(
	ctx: ExtensionCommandContext,
	sessionId: string,
	context: string,
	history: PathHistory,
	initialPath?: string,
): Promise<string | null> {
	// 第一级也要显示已确定状态：进本屏时可能已在类型屏选过东西（tui-interaction-patterns 3.2）
	const picked = await selectItem(
		ctx,
		'评审目标',
		[
			{ value: 'path', label: '输入文件路径…', description: '(带路径补全)' },
			{
				value: 'paste',
				label: '粘贴文稿内容…',
				description: '(落盘到 tmp/.doc-review 后按路径评审)',
			},
		],
		'Esc 返回上一步',
		context,
	);
	if (!picked) return null;

	if (picked === 'path') {
		const value = await promptPath(ctx, {
			title: '文稿路径',
			// 不垫 cwd：让组件按「本屏已有值 → 本会话记忆 → cwd」回落
			initial: initialPath,
			hint: '输入绝对路径，或相对 cwd 的路径（连按删除键可按段删）',
			context,
			history,
			historyKey: PATH_KEY_DOC,
		});
		if (!value) return null;
		return resolvePathInput(value, ctx.cwd);
	}

	// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
	const text = await ctx.ui.editor(
		'粘贴待评审文稿（Esc 取消；内容会写入 tmp/.doc-review/<session>/input*.md）',
		ctx.ui.getEditorText(),
	);
	if (!text?.trim()) return null;
	const dir = sessionDir(ctx.cwd, sessionId);
	// 与快照同一套目录初始化：粘贴稿可能早于 `runReview` 落盘，目录必须自带 `.gitignore: *`
	await ensureSessionDir(dir);
	const file = await nextPasteFile(dir);
	await fs.writeFile(file, `${text}\n`, 'utf-8');
	log.info('pasted doc materialized at %s (%d chars)', file, text.length);
	return file;
}

/**
 * 每一次粘贴落一个**新文件名**。
 *
 * 向导的 `readText` 按**路径**缓存（回退到同一路径不重读），而复用 `input.md` 会让
 * 「粘贴 A → 回退到目标屏 → 粘贴 B」这条路拿到 A 的正文：`chars` / `caps` / 能否切完
 * 全按 A 判，`runReview` 读到的却是 B（且第二次也绕过了读取前的尺寸闸门）。
 * 换名字是最小的确定性修法：新路径 = 缓存必然未命中。
 */
async function nextPasteFile(dir: string): Promise<string> {
	const taken = new Set(await fs.readdir(dir));
	for (let i = 1; ; i++) {
		const name = i === 1 ? 'input.md' : `input-${i}.md`;
		if (!taken.has(name)) return path.join(dir, name);
	}
}

/**
 * 会话内路径记忆（custom entry，不进 LLM 上下文）。
 *
 * 与 `splitThresholdChars` 一样「本会话有效」：`/reload` 后仍在（entry 落在会话里），
 * 退出 pi 即失。不同用途各一条键：文稿路径与参照源路径互不覆盖（digest 常是同目录两个文件）。
 */
export function createEntryPathHistory(pi: ExtensionAPI, ctx: ExtensionContext): PathHistory {
	let remembered: Record<string, string> = {};
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== 'custom' || entry.customType === undefined) continue;
		if (entry.customType !== PATHS_ENTRY) continue;
		remembered = { ...remembered, ...(entry.data as Record<string, string> | undefined) };
	}
	return {
		last: (key) => remembered[key],
		remember: (key, value) => {
			remembered[key] = value;
			pi.appendEntry(PATHS_ENTRY, { [key]: value });
		},
	};
}

const STRATEGY_ITEMS: Record<ChunkStrategy, SelectItem> = {
	headings: {
		value: 'headings',
		label: '按 markdown 标题分',
		description: '(代码切；单节超限再按行切)',
	},
	equal: { value: 'equal', label: '均分 N 段', description: '(你指定段数)' },
	agent: {
		value: 'agent',
		label: 'Agent 自主分',
		description: '(语义切分；多一次规划轮，速度略慢)',
	},
};

/**
 * 分块策略屏：选项**按文稿实际能力**渲染（`strategiesFor`），不是把三种全摆出来让用户试错。
 * 没有可用 markdown 标题的文稿（PDF 转来的文本、纯文本、日志）不提供「按标题分」——
 * 那个选项在它身上只会退化成按行硬切，用户却以为自己在按章节评审。
 */
async function askStrategy(
	ctx: ExtensionContext,
	defaultStrategy: ChunkStrategy,
	initial: ChunkStrategy | undefined,
	context: string,
	caps: DocCapabilities,
): Promise<ChunkStrategy | null> {
	const available = strategiesFor(caps);
	const items = available.map((strategy) => STRATEGY_ITEMS[strategy]);
	// 预高亮优先用**本屏自己的值**（回退到本屏时保留已确定的策略，tui-interaction-patterns 3.5），
	// 没有才用上次记住的默认值；两者都不在本次可选集里时保持原顺序。
	// 否则回退后直接回车会把已确定的策略静默换成配置默认值（上方 contextLine 却写着原选择）。
	const preferred = preferredStrategy(available, initial, defaultStrategy);
	if (items[0]?.value !== preferred) {
		items.sort((a, b) => (a.value === preferred ? -1 : b.value === preferred ? 1 : 0));
	}
	// 能力原因走 note（独占 dim 行），不再塞进 hint —— 否则会被当成动作标记染成 accent
	const picked = await selectItem(
		ctx,
		'分块策略',
		items,
		'↑↓ 选择 · Esc 返回上一步',
		context,
		0,
		{
			note: strategyNotice(caps) || undefined,
		},
	);
	if (!picked) return null;
	const strategy = picked as ChunkStrategy;
	if (strategy !== defaultStrategy)
		saveConfig({ ...loadConfig().config, defaultStrategy: strategy });
	return strategy;
}

/**
 * 问段数。`initial` 是回退到本屏时用于预填的当前值（见 wizard.ts 的 `clearAfterStep`）。
 *
 * 两处容易写错：
 *  1. **首轮不因初值可用就直接返回**：回退到本屏的用户就是来改段数的，直接返回会让
 *     `Esc` 看起来「原地打转」（退回上一屏又被自动确认、立刻前进）；
 *  2. **空回车 = 保留当前值**（AGENTS「编辑类输入必显当前值」），不是报错重问。
 *
 * `maxChunks` 传**本次运行实际可用的上限**（`Math.max(配置值, caps.minChunks)`）：
 * 调用点、`wizard.ts` 的 `--parts` 预验算、`runReview` 的 `buildPlan` 用同一份 limits。
 * 按配置值判会让大文稿在本屏「填 minChunks 超上限、填上限又说至少 minChunks 段」而无解。
 * 反过来只按默认 30 判也不行：用户调小上限后会在本屏拿到「可行」而到 `buildPlan` 才被中止。
 */
export async function askParts(
	ctx: ExtensionCommandContext,
	text: string,
	initial: number | undefined,
	context = '',
	maxChunks = DEFAULT_LIMITS.maxChunks,
): Promise<number | null> {
	const limits = { maxLines: HARD_MAX_LINES, maxBytes: HARD_MAX_BYTES, maxChunks };
	let candidate = initial;
	for (let attempt = 0; attempt < 3; attempt++) {
		const check = candidate === undefined ? null : checkEqualParts(text, candidate, limits);
		if (attempt > 0 && check?.ok) return candidate ?? null;

		const hint = check ? `（${check.errors[0]}）` : '';
		const minParts = checkEqualParts(text, 1, limits).minParts;
		// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
		const raw = await ctx.ui.input(
			`分为几段？当前 ${candidate ?? '未填'}，至少 ${minParts} 段${hint}${context ? `｜${context}` : ''}`,
		);
		// Esc = 返回上一屏（与所在屏的 Esc 同义）
		if (raw === undefined) return null;
		// 空回车 = 直接用当前值（编辑心智：保留，不是放弃）
		if (raw.trim() === '' && check?.ok) return candidate ?? null;
		const parsed = Number.parseInt(raw.trim(), 10);
		if (!Number.isFinite(parsed)) {
			ctx.ui.notify('请输入正整数', 'warning');
			continue;
		}
		candidate = parsed;
	}
	ctx.ui.notify('段数始终不可行，已返回上一屏', 'error');
	return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// 命令参数
// ═══════════════════════════════════════════════════════════════════════════

interface ParsedArgs {
	type?: string;
	path?: string;
	source?: string;
	strategy?: ChunkStrategy;
	parts?: number;
	loop?: boolean;
	error?: string;
}

export function parseArgs(args: string | undefined): ParsedArgs {
	if (!args?.trim()) return {};
	const tokens = args.trim().split(/\s+/);
	const parsed: ParsedArgs = {};

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		const takeValue = (): string | undefined => {
			const next = tokens[i + 1];
			if (!next || next.startsWith('--')) return undefined;
			i += 1;
			return next;
		};

		switch (token) {
			case '--loop':
				parsed.loop = true;
				break;
			case '--type': {
				const value = takeValue();
				if (!value) return { error: '--type 缺少取值' };
				parsed.type = value;
				break;
			}
			case '--path': {
				const value = takeValue();
				if (!value) return { error: '--path 缺少取值' };
				parsed.path = value;
				break;
			}
			case '--source': {
				const value = takeValue();
				if (!value) return { error: '--source 缺少取值' };
				parsed.source = value;
				break;
			}
			case '--strategy': {
				const value = takeValue();
				if (!value) return { error: '--strategy 缺少取值' };
				if (!(CHUNK_STRATEGIES as readonly string[]).includes(value)) {
					return { error: `--strategy 只能是 ${CHUNK_STRATEGIES.join(' | ')}` };
				}
				parsed.strategy = value as ChunkStrategy;
				break;
			}
			case '--parts': {
				const value = takeValue();
				if (!value) return { error: '--parts 缺少取值' };
				const parsedParts = Number.parseInt(value, 10);
				if (!Number.isFinite(parsedParts) || parsedParts < 1) {
					return { error: '--parts 必须是正整数' };
				}
				parsed.parts = parsedParts;
				break;
			}
			default:
				return { error: `未知参数：${token}` };
		}
	}

	if (parsed.parts !== undefined && parsed.strategy && parsed.strategy !== 'equal') {
		return { error: '--parts 只能与 --strategy equal 搭配' };
	}
	return parsed;
}

// ═══════════════════════════════════════════════════════════════════════════
// 命令注册
// ═══════════════════════════════════════════════════════════════════════════

/** 一屏 UI 的返回值：true = 用户按 Esc 返回上一屏 */
type StepResult = boolean;

/**
 * 类型屏（导出以便 headless 驱动：`test/vitest/extensions/doc-review-wizard-steps.test.ts`）。
 *
 * 「分块设置…」不是流程里的下一步，而是本屏内的子面板：进出设置页都回到本屏，
 * 不能让它把用户挤出向导。
 */
export async function askTypeStep(
	ctx: ExtensionCommandContext,
	current: WizardState,
	context: string,
): Promise<StepResult> {
	while (true) {
		const picked = await selectType(ctx, context, current.type?.id);
		if (picked === 'settings') {
			await openSettingsPanel(ctx);
			continue;
		}
		if (picked === null) return true;
		current.type = picked;
		return false;
	}
}

/**
 * 目标屏：先选「路径 / 粘贴」，再落到一个真实文件。
 *
 * 两处刻意为之：① 选到目录或不存在路径时**留在本屏重选**（不写回状态、不降级成"只审第一个文件"）；
 * ② 写回 `path` 时清掉 `chars`——换了文稿，上一份的字符数不能继续决定要不要问分块策略。
 */
export async function askTargetStep(
	ctx: ExtensionCommandContext,
	current: WizardState,
	context: string,
	history: PathHistory,
): Promise<StepResult> {
	while (true) {
		const picked = await selectTarget(
			ctx,
			ctx.sessionManager.getSessionId(),
			context,
			history,
			// PDF 场景 `path` 已被换成提取稿，回退时预填用户选的原文件
			current.originPath ?? current.path,
		);
		if (!picked) return true;
		const stat = await fs.stat(picked).catch((error: NodeJS.ErrnoException) => {
			// 边界：失败在这里转成「留在本屏重选」，但必须留下原因——ENOENT / EACCES / EISDIR
			// 对用户是不同的处置（改路径 vs 改权限 vs 换文件），不能统一成一句提示。
			log.warn('target stat failed: %s (%s)', picked, error.code ?? error.message);
			return null;
		});
		if (!stat?.isFile()) {
			ctx.ui.notify(`不是可读文件：${picked}（MVP 只支持单个文件）`, 'error');
			continue;
		}
		// PDF → 先提取文本，之后按**提取后的内容**判断与评审（提取失败留在本屏，原因原样呈现）
		let resolved: { path: string; extractedFrom?: string };
		try {
			resolved = await resolveDocFile(
				picked,
				sessionDir(ctx.cwd, ctx.sessionManager.getSessionId()),
			);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
			continue;
		}
		if (resolved.extractedFrom) {
			ctx.ui.notify(
				`已从 PDF 提取文本：${resolved.path}（后续按提取后的内容判断与评审）`,
				'info',
			);
		}
		current.path = resolved.path;
		current.originPath = resolved.extractedFrom;
		current.chars = undefined;
		return false;
	}
}

/**
 * 参照源屏：只有 `reference === 'optional'` 的类型会走到这里（见 wizard.ts 的 shouldVisitStep）。
 *
 * 「不提供原文」必须**显式清掉** `sourcePath`，否则回退重进时旧的原文会继续被当成已核对。
 *
 * `extractDeps` 与 `createDocReader` 同义：测试注入口（真实 PDF 需要宿主装 `pdftotext`）。
 */
export async function askSourceStep(
	ctx: ExtensionCommandContext,
	current: WizardState,
	context: string,
	history: PathHistory,
	extractDeps?: ExtractDeps,
): Promise<StepResult> {
	while (true) {
		const choice = await selectItem(
			ctx,
			`${current.type?.label ?? ''} · 参照源`,
			[
				{
					value: 'none',
					label: '不提供原文',
					description: '(只判内部一致，不校验忠实度)',
				},
				{ value: 'pick', label: '提供原文路径…', description: '(用于抽查忠实度)' },
			],
			'Esc 返回上一步',
			context,
		);
		if (choice === null) return true;
		if (choice === 'none') {
			current.sourcePath = undefined;
			return false;
		}
		const picked = await promptPath(ctx, {
			title: '原文路径',
			initial: current.sourcePath,
			hint: '输入绝对路径，或相对 cwd 的路径（连按删除键可按段删）',
			context,
			history,
			historyKey: PATH_KEY_SOURCE,
		});
		if (!picked) return true;
		const resolved = resolvePathInput(picked, ctx.cwd);
		const stat = await fs.stat(resolved).catch((error: NodeJS.ErrnoException) => {
			log.warn('source stat failed: %s (%s)', resolved, error.code ?? error.message);
			return null;
		});
		if (!stat?.isFile()) {
			ctx.ui.notify(`参照源不是可读文件：${resolved}`, 'error');
			continue;
		}
		// 与评审对象同口径：PDF 先提取成文本，之后 prompt / 报告里的 `sourcePath` 才是模型真能
		// grep 到行号的文本（用户 UAT 场景：把被提炼的那篇 PDF 选成原文）。提取失败留在本屏报错。
		let resolvedSource: ResolvedDoc;
		try {
			resolvedSource = await resolveDocFile(
				resolved,
				sessionDir(ctx.cwd, ctx.sessionManager.getSessionId()),
				extractDeps,
			);
		} catch (error) {
			// 边界：提取类失败（缺 pdftotext / 扫描件）自带可执行信息，原样呈现；不静默降级成「无源」
			ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
			continue;
		}
		// 其它二进制（图片 / 压缩包 / Office）同样不接受：接受一个模型读不了的「原文」，
		// 报告却会按「已核对忠实度」放行 P0（见 `allowP0` / `sourceChecked`）。
		if (looksBinary(await readSourceSample(resolvedSource.path))) {
			ctx.ui.notify(binaryRejection(resolved, '参照源'), 'error');
			continue;
		}
		if (resolvedSource.extractedFrom) {
			ctx.ui.notify(`参照源已从 PDF 提取文本：${resolvedSource.path}`, 'info');
		}
		current.sourcePath = resolvedSource.path;
		return false;
	}
}

/**
 * 模式屏：新分支 / 当前会话 / 循环修复。
 *
 * 导出以便 headless 驱动（`test/vitest/extensions/doc-review-wizard-steps.test.ts`）。
 *
 * PDF 的评审对象是会话内的**临时提取稿**（自忽略、随会话销毁、同源重复提取会覆盖）：
 * 「循环修复」改的是那份稿子，用户的原 PDF 一个字也不会变——报告里的「修订」会让人以为
 * 原稿已改好，所以 PDF 不提供这个选项。`--path xxx.pdf` 走命令行时目标屏与下文都无从得知
 * 它是不是 PDF，所以 `runReview` 里还有一道同口径的兜底（那里才知道 `extractedFrom`）。
 */
export async function askModeStep(
	ctx: ExtensionCommandContext,
	current: WizardState,
	context: string,
): Promise<StepResult> {
	const extractedFromPdf = current.originPath !== undefined;
	const choice = await selectItem(
		ctx,
		extractedFromPdf ? '评审模式（PDF 提取稿不能循环修复）' : '评审模式',
		[
			{
				value: 'fresh',
				label: '新分支（推荐）',
				description: '(评审轮在独立分支，上下文更干净)',
			},
			{
				value: 'current',
				label: '当前会话',
				description: '(不新开分支，上下文会累积)',
			},
			...(extractedFromPdf
				? []
				: [
						{
							value: 'loop',
							label: '循环修复（真改稿）',
							description: '(有阻塞项就改原文件，最多 10 轮)',
						},
					]),
		],
		'Esc 返回上一步',
		context,
	);
	if (choice === null) return true;
	current.loop = choice === 'loop';
	current.fresh = choice !== 'current';
	return false;
}

/**
 * 向导的文稿读取 + 尺寸闸门（导出以便单测驱动缓存行为）。
 *
 * 缓存键是 `path:size:mtimeMs`，不是光秃的路径：向导回退到目标屏后重新选中**同一个文件**时，
 * 只按路径命中会把旧正文交给「要不要问策略屏」「段数是否可行」的判断，而 `runReview` 读的是
 * 磁盘上的新正文（文稿被外部编辑是常态）——轻则少问/多问一屏，重则新正文超包络、评审在
 * `buildPlan` 被中止。`stat` 本来就跑在读取之前，带上两个字段不额外多一次 IO。
 */
export function createDocReader(
	/** 提取产物落点（会话目录） */
	dir: string,
	/** 测试注入口：替换 PDF 提取实现 */
	extractDeps?: ExtractDeps,
): (current: WizardState) => Promise<DocRead> {
	let cachedKey: string | undefined;
	let docText: string | undefined;
	return async (current) => {
		if (!current.path) return { error: '未指定文稿路径' };
		const path = current.path;
		try {
			// 先把「用户选的路径」解析成「评审对象」：PDF 会在这里被提取成文本，
			// 之后所有保护性判断（尺寸包络 / 能力探测 / 分块）都作用在**提取后的内容**上。
			// 反例：8.6MB 的 PDF 正文只有 13KB，按磁盘字节判会把它误拦。
			//
			// 缓存键必须**在提取之前**算：PDF 的提取是起子进程 + 整读产物，`resolveDocFile`
			// 每次调用都重跑一遍，缓存（向导一趟会读 2~3 次）就永远不命中。键用**源文件**的
			// `size`/`mtimeMs`——源文件被改写时提取稿也应重新生成。
			const sourceStat = await fs.stat(path);
			if (!sourceStat.isFile()) return { error: `不是可读文件：${path}` };
			const key = `${path}:${sourceStat.size}:${sourceStat.mtimeMs}`;
			if (cachedKey === key && docText !== undefined) return { text: docText };

			const resolved = await resolveDocFile(path, dir, extractDeps);
			const target = resolved.path;
			// 尺寸闸门必须在**读取之前**：读进来再判，几百 MB 的文本已经整篇进内存，
			// 正是 ADR-0077 的包络闸门要消除的风险（`inspectDoc` 还会各自 split 一次）。
			// 判的是**提取后**的大小（PDF：正文可能只有磁盘体积的百分之一）。
			const stat = target === path ? sourceStat : await fs.stat(target);
			if (!stat.isFile()) return { error: `不是可读文件：${path}` };
			// 只有内存硬上限在这里拦；「块数超默认包络」交给 runReview 的确认（不是拒绝）
			if (stat.size > READ_HARD_CAP_BYTES) {
				log.error('refused: %d bytes > read cap %d', stat.size, READ_HARD_CAP_BYTES);
				return { error: readCapRejection(stat.size) };
			}
			const text = await fs.readFile(target, 'utf-8');
			cachedKey = key;
			docText = text;
			return { text };
		} catch (error) {
			// 边界：读文件 / 提取失败要转成用户可理解的失败，但不能静默继续（不回退为空串）
			const message = error instanceof Error ? error.message : String(error);
			log.warn('failed to read %s: %s', path, message);
			cachedKey = undefined;
			docText = undefined;
			// 提取类失败自带可执行信息（缺 pdftotext / 扫描件），原样呈现更有用；
			// 按类型判，不按文案判——`REPORT.PDF` 的 EACCES 不能被当成提取错误原样吐出。
			return {
				error: error instanceof ExtractError ? error.message : `不是可读文件：${path}`,
			};
		}
	};
}

/**
 * 文稿评审交互流程（由 review 的「文稿评审」第一屏项与 `/review doc [...]` 按需调用）。
 * 本模块不注册命令（工单 04 命令面统一为 /review 与 /review-end）。
 */
export async function runDocReviewFlow(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	args: string | undefined,
): Promise<void> {
	if (ctx.mode !== 'tui') {
		ctx.ui.notify('/review doc 需要 TUI 交互模式（面板类组件在 RPC 下不可用）', 'error');
		return;
	}
	if (isDocReviewRunning()) {
		ctx.ui.notify('已在评审中，请等待当前评审结束', 'warning');
		return;
	}

	const parsed = parseArgs(args);
	if (parsed.error) {
		ctx.ui.notify(parsed.error, 'error');
		return;
	}

	const { config } = loadConfig();
	// 本会话确认过的路径（文稿 / 参照源各一条），让同目录多次选择不必每次从头敲
	const history = createEntryPathHistory(pi, ctx);
	const initialType = parsed.type ? TYPES.find((item) => item.id === parsed.type) : undefined;
	if (parsed.type && !initialType) {
		ctx.ui.notify(
			`未知类型 "${parsed.type}"（可选：${TYPES.map((item) => item.id).join(', ')}）`,
			'error',
		);
		return;
	}

	// 阈值与块数上限在本趟运行内**锁定**：向导用它们决定「要不要问策略屏」「这篇能不能切完」，
	// `runReview` / `buildPlan` 又用同一份快照。若中途允许设置页改动生效，两处判断会各用一份值，
	// 出现「没被问过策略却按策略切块」或「段数屏按旧上限判可行、buildPlan 按新上限中止」。
	// 改设置 → 下一趟生效。
	const constraints: WizardConstraints = {
		typeGiven: parsed.type !== undefined,
		pathGiven: parsed.path !== undefined,
		sourceGiven: parsed.source !== undefined,
		strategyGiven: parsed.strategy !== undefined,
		partsGiven: parsed.parts !== undefined,
		loopGiven: parsed.loop === true,
		messageCount: ctx.sessionManager
			.getEntries()
			.filter((entry) => (entry as { type?: string }).type === 'message').length,
		splitThresholdChars: config.splitThresholdChars,
		maxChunks: config.maxChunks,
	};

	// 文稿读取：按路径 + `size`/`mtimeMs` 缓存（同一路径被改写后必须重读，见 `createDocReader`）。
	// 会话目录同时是 PDF 提取产物的落点（`tmp/.doc-review/<session>/extracted/`）。
	const docDir = sessionDir(ctx.cwd, ctx.sessionManager.getSessionId());
	const readText = createDocReader(docDir);

	// 步骤机（ESC = 返回上一级）在 wizard.ts；这里只提供每一屏的 UI
	const finalState = await runWizard(
		{
			type: initialType,
			path: parsed.path ? resolvePathInput(parsed.path, ctx.cwd) : undefined,
			sourcePath: parsed.source ? resolvePathInput(parsed.source, ctx.cwd) : undefined,
			strategy: parsed.strategy,
			parts: parsed.parts,
			loop: parsed.loop === true ? true : undefined,
		},
		constraints,
		{
			readText,
			onRejected: (_current, message) => ctx.ui.notify(message, 'error'),
			onCancel: () => ctx.ui.notify('已取消', 'info'),
			ask: async (step, current, context) => {
				switch (step) {
					case 'type':
						return askTypeStep(ctx, current, context);
					case 'target':
						return askTargetStep(ctx, current, context, history);
					case 'source':
						return askSourceStep(ctx, current, context, history);
					case 'strategy': {
						const caps = current.caps;
						if (!caps) {
							throw new Error(
								'doc-review: 策略屏缺少能力探测结果（wizard 未设置 state.caps）',
							);
						}
						const chosen = await askStrategy(
							ctx,
							config.defaultStrategy,
							current.strategy,
							context,
							caps,
						);
						if (!chosen) return true;
						current.strategy = chosen;
						return false;
					}
					case 'parts': {
						const read = await readText(current);
						if ('error' in read) {
							ctx.ui.notify(read.error, 'error');
							return true;
						}
						const chosen = await askParts(
							ctx,
							read.text,
							current.parts,
							context,
							// 与 wizard / runReview 同一份口径：确认抬高后本次上限就是 caps.minChunks，
							// 按配置值判可行会让大文稿的段数屏「没有任何可行输入」（两份 limits 相互矛盾）。
							Math.max(constraints.maxChunks, current.caps?.minChunks ?? 0),
						);
						if (chosen === null) return true;
						current.parts = chosen;
						return false;
					}
					case 'mode':
						return askModeStep(ctx, current, context);
					default:
						throw new Error(`doc-review: 未知的向导步骤 ${String(step)}`);
				}
			},
		},
	);
	if (!finalState) return;

	const type = finalState.type;
	const docPath = finalState.path;
	if (!type || !docPath) {
		ctx.ui.notify('流程状态不完整，已取消', 'error');
		return;
	}

	// 「不接受参照源」的类型：命令行给了 --source 也要丢弃，否则 prompt / 报告口径会变成「已核对原文」
	let sourcePath = finalState.sourcePath;
	if (type.reference === 'none' && sourcePath) {
		ctx.ui.notify(`${type.label} 不接受参照源，已忽略 --source`, 'warning');
		sourcePath = undefined;
	}

	const loop = finalState.loop === true;
	const fresh = finalState.fresh ?? true;
	// 与 constraints 同一份快照：本次运行的所有策略参数取自向导开始时的配置
	const strategy = finalState.strategy ?? config.defaultStrategy;
	const originId = ctx.sessionManager.getLeafId() ?? undefined;
	const baseId = fresh ? (resolveBase(ctx) ?? originId) : originId;
	if (!baseId) {
		ctx.ui.notify('无法确定评审分支基点', 'error');
		return;
	}

	setDocReviewRunning(true);
	try {
		await runReview(pi, ctx, {
			type,
			path: docPath,
			// 交互流里 `path` 已是提取后的临时 txt；原始 PDF 只能从这里传给报告溯源
			originPath: finalState.originPath,
			sourcePath,
			strategy,
			parts: finalState.parts,
			// 判据是「本次实际选定的策略」，不是命令行标志：回退可能已把 --strategy 清掉，
			// 此时再按 config.defaultStrategy 强制分块，就是「没被问过策略却按策略切块」。
			forceStrategy: strategyWasChosen(finalState),
			loop,
			baseId,
			originId: fresh ? originId : undefined,
			splitThresholdChars: config.splitThresholdChars,
			// 与 constraints 同一份快照（向导中途改设置 → 下一趟生效）
			maxChunks: constraints.maxChunks,
		});
	} catch (error) {
		log.error('doc-review failed: %s', error instanceof Error ? error.message : String(error));
		ctx.ui.notify(
			`评审失败：${error instanceof Error ? error.message : String(error)}`,
			'error',
		);
	} finally {
		setDocReviewRunning(false);
		if (!getActiveDocRun()) {
			// 中止 / 失败时我们可能仍停在评审分支上（fresh 模式已经建了分支）：
			// 把返回点记下来，否则用户看着一棵陌生分支树，连 /review-end 都调不出来。
			const leaf = ctx.sessionManager.getLeafId();
			if (fresh && originId && leaf && !isOnOriginPath(ctx, originId, leaf)) {
				const activeRun = {
					originId,
					typeId: type.id,
					path: docPath,
					sourcePath,
					loop,
				};
				setActiveDocRun(activeRun);
				persistDocActive(pi, activeRun);
				ctx.ui.notify('评审已中止，但仍停在评审分支上：输入 /review-end 返回原处', 'info');
			}
		}
		// 唯一的状态栏收尾点：有活跃评审分支就留提示（用户才知道要 /review-end）
		setStatus(ctx, getActiveDocRun() ? BRANCH_STATUS : undefined);
	}
}

/** 结束文稿评审流程（供工单 04 的 `/review-end` 统一调用） */
export async function endDocReviewFlow(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
): Promise<void> {
	if (ctx.mode !== 'tui') {
		ctx.ui.notify('/review-end 需要 TUI 交互模式', 'error');
		return;
	}
	if (isDocReviewRunning()) {
		ctx.ui.notify('评审仍在进行中，请等待完成', 'warning');
		return;
	}
	const activeRun = getActiveDocRun();
	if (!activeRun?.originId) {
		ctx.ui.notify('当前不在评审分支（未使用新分支，或评审已结束）', 'info');
		return;
	}
	const choice = await selectPanel(ctx, 'doc-review · 结束评审', ['仅返回', '返回并总结']);
	if (!choice) {
		ctx.ui.notify('已取消', 'info');
		return;
	}
	const type = TYPES.find((item) => item.id === activeRun.typeId) ?? DEFAULT_TYPE;
	const originId = activeRun.originId;
	const result =
		choice === '返回并总结'
			? await navigateTo(ctx, originId, {
					summarize: true,
					customInstructions: type.prompts.get('summary') ?? '',
					replaceInstructions: true,
				})
			: await navigateTo(ctx, originId, { summarize: false });
	if (result.cancelled) {
		ctx.ui.notify('导航已取消，如需重试请再次输入 /review-end', 'info');
		return;
	}
	setActiveDocRun(null);
	persistDocActive(pi, null);
	setStatus(ctx, undefined);
	ctx.ui.notify('已返回原位置', 'info');
}
