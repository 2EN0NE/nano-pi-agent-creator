/**
 * Review Extension — profile 驱动的审查（ADR-0087）
 *
 * 合并原 review.ts 与 test-analysis.ts：两者主流程一致，仅提示词与
 * "判定结束条件"不同。差异抽成 **审查方案（profile）**，每个 profile 绑定：
 *   - prompt.md    — 提示词（rubric + 各 target prompt + summary/fix），按 `## <section>` 分节
 *   - verdict.json — 判定结束条件（结论词 / 发现章节标题 / 发现行识别规则），
 *                    **只有 `supportsLoopFixing` 的方案才有**（三个方案现都有，ADR-0153 D1）
 *
 * 现有方案：code-review（代码审查）/ test-analysis（测试覆盖分析）/ adr-review（ADR 评审）。
 *
 * `config.json` 是轻量 profile 注册表（id + label + verb + object，可选 snapshotObject /
 * description / guidelinesFile / supportsLoopFixing / default）。资源文件用 `import.meta.url` 定位
 * （随插件目录分发，pi-logger 同款模式）。
 *
 * 注册表顺序即选择器顺序（推荐顺序：先评审设计，再审查代码，最后看测试覆盖）；
 * `default: true` 单独指定「直接带目标时用哪个方案」（`/review staged` 这类无 UI 入口），
 * 与显示顺序解耦——否则调整菜单顺序会静默改变脚本化入口的默认方案。
 *
 * 命令：
 *   - `/review`       — 先选审查方案，再选目标（staged/uncommitted/commit/sinceCommit/baseBranch/PR/folder）
 *   - `/review staged` / `/review branch main` / `/review since <sha>` / ... — 直接带目标（用最近一次方案）
 *   - `/end-review`   — 完成审查并返回原位置（summary/fix 提示词随当前方案走）
 *
 * 项目级审查指南（可选）：声明了 `guidelinesFile` 的方案才加载——<cwd> 向上第一个含 .pi 的
 * 祖先目录下的该文件名（code-review: REVIEW_GUIDELINES.md；test-analysis:
 * TEST_ANALYSIS_GUIDELINES.md），内容追加到审查提示词。adr-review 不声明，约定来源由
 * 提示词内的分层探测承担。
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionCommandContext,
	SessionEntry,
	Theme,
} from '@earendil-works/pi-coding-agent';
import { appendFact, makeFact } from '@zenone/pi-journal';
import { createLogger } from '@zenone/pi-logger';
import { DynamicBorder, BorderedLoader } from '@earendil-works/pi-coding-agent';
import {
	f1HelpAvailable,
	TitleBar,
	withPluginHelp,
	type HelpWrappedComponent,
} from '@zenone/pi-tui-helpers';
import { renderReviewHelpText, reviewCommands } from './command-help.js';
import { selectPanel } from '@zenone/pi-tui-helpers';
import {
	appendLoopReport,
	registerLoopReportRenderer,
	type LoopOutcome,
	type LoopPassRecord,
} from './report.js';
import {
	DEFAULT_BLOCKING_LEVELS,
	blockingBreakdown,
	loopPolicyPaths,
	readLoopPolicy,
	setBlockingLevels,
	setMaxPasses,
	tallyBlocking,
} from './config.js';
import {
	DEFAULT_LOOP_FIXING_MODE,
	OPEN_SETTINGS_VALUE,
	REVIEW_COMMANDS,
	configSourceLabel,
	nextBlockingLevels,
	nextLoopMode,
	nextMaxPasses,
	parseSettingArgs,
} from './settings.js';
import {
	Container,
	fuzzyFilter,
	Input,
	Key,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from '@earendil-works/pi-tui';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const log = createLogger('review');

/** 弱依赖桥：pi-rewind 未安装时返回 no-op，让 review 的树导航不触发 rewind 的文件回滚。 */
function suppressRewindTreeRestore(ctx: {
	sessionManager: { getSessionId(): string };
}): () => void {
	const bridge = (
		globalThis as {
			__piRewind?: {
				suppressTreeRestore(sessionId: string): void;
				clearSuppressTreeRestore(sessionId: string): void;
			};
		}
	).__piRewind;
	if (!bridge) return () => {};
	const sessionId = ctx.sessionManager.getSessionId();
	bridge.suppressTreeRestore(sessionId);
	return () => bridge.clearSuppressTreeRestore(sessionId);
}

/**
 * 免模型返回主线：`navigateTree(origin, { summarize: false })`。
 *
 * 「仅返回」、「总结失败降级」、循环收尾的自动返回三处共用这一条路径——它们的差别只在
 * 之后说什么，而不是怎么导航；各写一份必然漂移（已经漂移过一次）。
 * `cancelled`（用户/宿主取消导航）与其它失败分开报，调用方要给出不同的出路。
 */
async function navigateBackWithoutModel(
	ctx: ExtensionCommandContext,
	originId: string,
): Promise<{ ok: true } | { ok: false; cancelled: boolean; reason: string }> {
	const clearSuppress = suppressRewindTreeRestore(ctx);
	try {
		const result = await ctx.navigateTree(originId, { summarize: false });
		return result.cancelled
			? { ok: false, cancelled: true, reason: '导航已取消' }
			: { ok: true };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		log.error('return to origin %s failed: %s', originId, reason);
		return { ok: false, cancelled: false, reason };
	} finally {
		clearSuppress();
	}
}

/** 循环收尾时「为何没自动返回」的四种真实原因（提示文案必须对应其一） */
export type NotReturnedReason = 'draft' | 'busy' | 'no-origin' | 'nav-cancelled' | 'nav-failed';

/** `decideLoopLanding()` 的输入：两个探针只在需要导航时才会被调用 */
export interface LoopLandingInput {
	outcome: LoopOutcome;
	originId: string | undefined;
	/** 编辑器里是否有未提交的草稿（`ctx.hasUI && ctx.ui.getEditorText().trim()`） */
	hasDraft: () => boolean;
	/** 会话是否空闲（`ctx.isIdle()`） */
	isIdle: () => boolean;
}

export interface LoopLandingDecision {
	/** 是否应该自动返回主线（收敛与基础设施故障为真，ADR-0147 D1） */
	shouldReturn: boolean;
	/** 本该返回却不能返回的真实原因；为空 = 可以直接导航 */
	notReturnedBecause?: NotReturnedReason;
}

/**
 * 循环收尾的落点决策（ADR-0147 D1/D2）。
 *
 * 抽成纯函数的理由：这是「要不要把用户从旁支挪到主线」的唯一门，其中「有草稿」一条
 * 关乎丢掉用户正在写的内容——只有纯函数形式才能不启动真实会话就把它钉住。
 *
 * 探针是函数而不是布尔值：结局为「留人」的路径（中止 / 未收敛）确实不需要读编辑器，
 * 而读编辑器是有时序要求的（轮次未收尾时读到的东西没有意义）。
 */
export function decideLoopLanding(input: LoopLandingInput): LoopLandingDecision {
	const shouldReturn = input.outcome === 'converged' || input.outcome === 'infra-error';
	if (!shouldReturn) return { shouldReturn: false };
	if (!input.originId) return { shouldReturn: true, notReturnedBecause: 'no-origin' };
	if (input.hasDraft()) return { shouldReturn: true, notReturnedBecause: 'draft' };
	if (!input.isIdle()) return { shouldReturn: true, notReturnedBecause: 'busy' };
	return { shouldReturn: true };
}

/**
 * 循环收尾的「人在哪」提示：原因必须是真的那个（草稿 / 忙 / 缺起点 / 导航取消 / 导航失败）。
 *
 * 判据是**审查状态是否还在**（`onReviewBranch`），不是修复模式：每轮审查都另起旁支
 * （`executeReview` 的 `navigateTree(firstUserMessage)`），所以 `main` 模式中止时人也在旁支上；
 * 反之 `main` 模式的修复轮失败时状态已被交接清掉，`/end-review` 只会答「当前没有活跃的
 * 审查会话」——给这条命令等于给一条空转路径（ADR-0147 D1）。
 */
export interface ReturnedHintInput {
	returned: boolean;
	/** 审查状态是否仍在（有 active origin = 人在旁支且 `/end-review` 真的可用） */
	onReviewBranch: boolean;
	shouldReturn: boolean;
	notReturnedBecause?: NotReturnedReason;
}

export function returnedHint(input: ReturnedHintInput): string {
	if (input.returned) return '已返回主分支。';
	if (input.notReturnedBecause === 'no-origin') {
		// 不能说「未自动返回」：`main` 模式的交接已经把导航做完了，人就在主线，
		// 只是起点已随状态清空、无从再导（ADR-0147 D1 修订注记第 2 条）。
		return '审查状态已清空，未做导航；要回到某条旧的会话分支时用 /tree。';
	}
	if (!input.shouldReturn) {
		// 未要求返回（中止 / 未收敛）：只有在状态仍 active 时旁支里才有可用出路。
		return input.onReviewBranch
			? '你仍在分支上，输入 /end-review（选「仅返回」）可返回主分支。'
			: '';
	}
	const why = {
		draft: '检测到输入草稿',
		busy: '会话仍在收尾（未空闲）',
		'nav-cancelled': '导航被取消',
		'nav-failed': '导航失败，详见日志',
	}[input.notReturnedBecause ?? 'nav-failed'];
	return `未自动返回（${why}）；输入 /end-review 选「仅返回」可回主分支。`;
}

/** `/end-review` 的三个选项（`END_REVIEW_OPTIONS` 的机器名） */
export type EndReviewAction = 'returnOnly' | 'returnAndFix' | 'returnAndSummarize';

export interface SummaryFailurePlan {
	/** 是否还要安排那一轮修复（`returnAndFix` 为真） */
	scheduleFix: boolean;
	/** 给用户的降级说明：必须点明发生了什么，不能静默换个落点 */
	notice: string;
}

/**
 * 总结失败后的降级计划（ADR-0147 D3 修订）。
 *
 * 降级只约束**落点**（导航不走总结），不丢该选项的第二个动作：`returnAndFix` 的修复任务
 * 不依赖总结，仍要安排——否则「返回并修复」被静默降成「仅返回」，用户点的那个动作没发生
 * 却没人告诉他。`returnAndSummarize` 反过来：总结已经失败，再排一轮总结没有意义。
 *
 * 抽成纯函数以便钉住这一条：这条分支的真实失败模式是「动作被静默丢掉」，
 * 只有断言「有第二个动作 + 通知里说清未生成总结」才能拦住。
 */
export function summaryFailurePlan(action: EndReviewAction, error: string): SummaryFailurePlan {
	if (action === 'returnAndFix') {
		return {
			scheduleFix: true,
			notice: `总结失败（${error}），已返回主分支并安排了后续修复任务（未生成总结）`,
		};
	}
	return { scheduleFix: false, notice: `总结失败（${error}），已返回主分支但未生成总结` };
}

/** 自定义审查指令的编辑器结果该落成什么（三态，见 `planInstructionsEdit()`） */
export type InstructionsEditPlan =
	{ kind: 'save'; text: string } | { kind: 'remove' } | { kind: 'noop' };

/**
 * `Enter` 打开的编辑器返回后要做什么。
 *
 * 三态必须分开，混成 `text?.trim()` 就会让「清空后确认」静默保留旧值：
 * `undefined` = 取消（不改）；空串 = 用户清空了内容（**移除**，与 `Space` 同一动作）；
 * 非空 = 保存。抽成纯函数以便不启动真实编辑器就把「清空 = 移除」钉住。
 */
export function planInstructionsEdit(
	before: string | undefined,
	text: string | undefined,
): InstructionsEditPlan {
	if (text === undefined) return { kind: 'noop' };
	if (text.trim()) return { kind: 'save', text };
	return before ? { kind: 'remove' } : { kind: 'noop' };
}

// ═══════════════════════════════════════════════════════════════════════════
// Profile 加载（资源文件随插件目录分发）
// ═══════════════════════════════════════════════════════════════════════════

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

interface VerdictRule {
	safeValues: string[];
	blockingValues: string[];
	headings: string[];
	stopHeadings: string[];
}

interface FindingsRule {
	headings: string[];
	boundaryHeadings: string[];
}

interface FindingLineRule {
	priorityTag: string;
	excludeDefinitionPatterns: string[];
	excludePlaceholderPatterns: string[];
}

interface ProfileConfig {
	id: string;
	label: string;
	verb: string;
	object: string;
	/**
	 * 快照目标（`folder`）用的名词。
	 *
	 * `object` 是**差异**名词（如「代码变更」），拼进「审查文件夹/文件的…」会与「快照模式看全量、
	 * 无 diff」自相矛盾，故快照档单独取词（缺省回落 `object`）。
	 */
	snapshotObject?: string;
	/** 选择器里的一行说明（缺省 = 无说明） */
	description?: string;
	/** 项目级审查指南文件名；缺省 = 该方案不加载项目指南文件 */
	guidelinesFile?: string;
	/**
	 * 是否提供循环修复（缺省 true）。
	 *
	 * false 的语义是「不允许扩展驱动模型自动改写被审工件」——因此既不提供循环入口，
	 * 也就不需要判定结束条件（`verdict.json` 不读、不存在）。
	 */
	supportsLoopFixing?: boolean;
	/** 直接带目标的入口（`/review staged` 等）缺省使用哪个方案；全表至多一个 */
	default?: boolean;
}

export interface ReviewProfile {
	id: string;
	label: string;
	verb: string;
	object: string;
	snapshotObject: string;
	description: string;
	isDefault: boolean;
	guidelinesFile?: string;
	supportsLoopFixing: boolean;
	prompts: Map<string, string>;
	verdict?: VerdictRule;
	findings?: FindingsRule;
	findingLine?: FindingLineRule;
}

/** prompt.md 的 section 白名单（`## <section>` 分节，正文内 `## ` 标题不属于分节符） */
const PROMPT_SECTIONS = [
	'rubric',
	'staged',
	'uncommitted',
	'localChanges',
	'baseBranch',
	'baseBranchFallback',
	'commit',
	'commitWithTitle',
	'sinceCommit',
	'sinceCommitWithTitle',
	'pullRequest',
	'pullRequestFallback',
	'folder',
	'summary',
	'fix',
] as const;

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把 profile 词表里的一个词转成正则片段。
 * - 空格 → \s*（宽容连续/零空格）
 * - 以英文字母开头的词 → 追加 \b（避免 "protected" 误匹配 "unprotected" 等）
 */
function wordToRegexFragment(word: string): string {
	const frag = escapeRegExp(word).replace(/ /g, '\\s*');
	return /^[A-Za-z]/.test(word) ? frag + '\\b' : frag;
}

/** 把词表拼成一个带 `^` 锚定的 alternation 正则（i 标志） */
function wordsToRegex(words: string[], anchor = '^'): RegExp {
	const body = words.map(wordToRegexFragment).join('|');
	return new RegExp(`${anchor}(?:${body})`, 'i');
}

/** 词是否命中（英文词用 \b 边界，词内空格转 \s+） */
function wordMatches(text: string, word: string): boolean {
	const escaped = escapeRegExp(word).replace(/ /g, '\\s+');
	const hasAscii = /[A-Za-z]/.test(word);
	const boundary = hasAscii ? '\\b' : '';
	return new RegExp(`${boundary}${escaped}${boundary}`, 'i').test(text);
}

/** 是否 "not <word>" 的否定形式 */
function isNegated(text: string, word: string): boolean {
	const escaped = escapeRegExp(word).replace(/ /g, '\\s+');
	return new RegExp(`\\bnot\\s+${escaped}\\b`, 'i').test(text);
}

/** 解析 prompt.md：按 `## <section>` 分节，section 名需在 PROMPT_SECTIONS 白名单内 */
function parsePromptSections(md: string): Map<string, string> {
	const sections = new Map<string, string>();
	const lines = md.split('\n');
	let current: string | null = null;
	let buf: string[] = [];

	for (const line of lines) {
		const m = line.match(/^##\s+(.+?)\s*$/);
		const name = m ? m[1].trim() : null;
		if (m && name && (PROMPT_SECTIONS as readonly string[]).includes(name)) {
			if (current) sections.set(current, buf.join('\n').trim());
			current = name;
			buf = [];
		} else if (current) {
			buf.push(line);
		}
	}
	if (current) sections.set(current, buf.join('\n').trim());
	return sections;
}

/**
 * 校验 verdict.json 的三块规则齐全。
 *
 * `JSON.parse(...) as T` 只做类型断言、不做键校验：少一个键的后果**不是**加载失败，而是
 * `hasBlockingFindings` 静默返回 false —— 循环修复第一轮就宣告「无阻塞问题」收尾。
 * 因此声明支持循环修复的方案必须在加载期 fail-fast。
 */
export function assertLoopRules(
	profileId: string,
	parsed: { verdict?: VerdictRule; findings?: FindingsRule; findingLine?: FindingLineRule },
): void {
	const missing = (['verdict', 'findings', 'findingLine'] as const).filter((key) => {
		const rule = parsed[key];
		return !rule || typeof rule !== 'object';
	});
	if (missing.length > 0) {
		throw new Error(
			`profile "${profileId}" 提供循环修复，但 verdict.json 缺少规则: ${missing.join(', ')}`,
		);
	}
}

/** 加载单个 profile 的全部资源 */
function loadProfile(config: ProfileConfig): ReviewProfile {
	const dir = join(PLUGIN_DIR, 'profiles', config.id);
	const promptMd = readFileSync(join(dir, 'prompt.md'), 'utf-8');
	const supportsLoopFixing = config.supportsLoopFixing !== false;

	// 判定结束条件（verdict.json）只在提供循环修复时有意义：它是「是否继续下一轮」的规则。
	// 声明 supportsLoopFixing: false 的方案不应持有该文件，缺省即「没有结束条件」。
	let verdict: { verdict?: VerdictRule; findings?: FindingsRule; findingLine?: FindingLineRule } =
		{};
	if (supportsLoopFixing) {
		const verdictPath = join(dir, 'verdict.json');
		let verdictRaw: string;
		try {
			verdictRaw = readFileSync(verdictPath, 'utf-8');
		} catch {
			throw new Error(
				`profile "${config.id}" 提供循环修复，但缺少 verdict.json: ${verdictPath}`,
			);
		}
		try {
			verdict = JSON.parse(verdictRaw) as {
				verdict?: VerdictRule;
				findings?: FindingsRule;
				findingLine?: FindingLineRule;
			};
		} catch (error) {
			throw new Error(
				`profile "${config.id}" 的 verdict.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		assertLoopRules(config.id, verdict);
	}
	const prompts = parsePromptSections(promptMd);
	for (const sec of PROMPT_SECTIONS) {
		if (!prompts.has(sec)) {
			throw new Error(`profile "${config.id}" 缺少 prompt section: ${sec}`);
		}
	}

	return {
		id: config.id,
		label: config.label,
		verb: config.verb,
		object: config.object,
		snapshotObject: config.snapshotObject ?? config.object,
		description: config.description ?? '',
		isDefault: config.default === true,
		guidelinesFile: config.guidelinesFile,
		supportsLoopFixing,
		prompts,
		verdict: verdict.verdict,
		findings: verdict.findings,
		findingLine: verdict.findingLine,
	};
}

/** 加载全部 profile（config.json 注册表顺序即选择器顺序） */
export function loadProfiles(): ReviewProfile[] {
	const configRaw = readFileSync(join(PLUGIN_DIR, 'config.json'), 'utf-8');
	let config: { profiles: ProfileConfig[] };
	try {
		config = JSON.parse(configRaw) as { profiles: ProfileConfig[] };
	} catch (error) {
		throw new Error(
			`config.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return config.profiles.map(loadProfile);
}

const PROFILES = loadProfiles();
const DEFAULT_PROFILE = PROFILES.find((p) => p.isDefault) ?? PROFILES[0];
if (!DEFAULT_PROFILE) throw new Error('review: config.json 未声明任何 profile');
const explicitDefaults = PROFILES.filter((p) => p.isDefault);
if (explicitDefaults.length > 1) {
	throw new Error(
		`review: config.json 有多个 default profile (${explicitDefaults.map((p) => p.id).join(', ')})，至多允许一个`,
	);
}

function getProfile(id: string | undefined): ReviewProfile {
	if (!id) return DEFAULT_PROFILE;
	return PROFILES.find((p) => p.id === id) ?? DEFAULT_PROFILE;
}

/**
 * 方案选择器的初始光标：**上次用过的方案**；从未记录，或该 id 已不存在（改名 / 删档）时回落默认方案。
 *
 * 兜底必须与 `getProfile()` 同一口径：否则同一份过期状态在选择器里落到第 0 项、
 * 在 `/review staged` 里落到默认方案，「未知 profile id」就有了两种解释。
 * 抽成导出的纯函数是为了可被单测直接钉住（`showProfileSelector()` 在 `ctx.ui.custom` 内部）。
 */
export function resolveInitialProfileIndex(lastUsedId: string | undefined): number {
	const found = PROFILES.findIndex((p) => p.id === lastUsedId);
	return found >= 0 ? found : PROFILES.indexOf(DEFAULT_PROFILE);
}

// ═══════════════════════════════════════════════════════════════════════════
// 状态（模块级：一次只允许一个活跃审查会话；设置按 profile 隔离）
// ═══════════════════════════════════════════════════════════════════════════

let reviewOriginId: string | undefined = undefined;
let endReviewInProgress = false;
let reviewLoopInProgress = false;
let activeProfileId: string | undefined = undefined;
/** 最近一次使用的 profile id（直接带 target 的 /review 调用时复用） */
let lastProfileId: string = DEFAULT_PROFILE.id;
/**
 * 循环修复模式（三选，ADR-0136）：
 *
 *   - `off`    — 不开循环：单次审查，返回后由用户自己安排修复；
 *   - `main`   — 审在旁支、**修在主分支**：主分支是工作台账（每轮的报告与修复对话都留痕），
 *                代价是每轮修复的工具输出（读文件/跑测试）都进主线上下文；
 *   - `branch` — 审在旁支、**修也留在同一条旁支**：主分支只在收尾收到一次总结，上下文更干净，
 *                代价是修复过程在主分支上不可见（要看过程得去 `/tree` 翻旁支）。
 *
 * 两种模式的**审查**行为完全相同（都从会话第一条 user 消息之前冷读），差别只在修复落在哪条分支，
 * 这样才能把「落点」这一个变量单独拿出来比较。
 */
export type LoopFixingMode = 'off' | 'main' | 'branch';

/** 三档模式的**唯一**声明在 `settings.ts`（命令解析共用），此处再导出供既有调用方 */
export { DEFAULT_LOOP_FIXING_MODE, LOOP_FIXING_MODES } from './settings.js';

/** 选择器里的一行文案（值 → 中文名） */
export const LOOP_FIXING_MODE_LABELS: Record<LoopFixingMode, string> = {
	off: '不开',
	main: '主线修复',
	branch: '分支修复',
};

/** 每个模式的一行说明：差异只讲「修复落在哪条分支」，因为审查行为三种模式完全一致 */
export const LOOP_FIXING_MODE_HINTS: Record<LoopFixingMode, string> = {
	off: '(单次审查，返回后自行安排修复)',
	main: '(审在旁支，修在主分支：主分支留全过程)',
	branch: '(审与修都在旁支：主分支只留收尾总结)',
};

/** 旧持久化字段 `loopFixingEnabled: boolean` → 三态模式（true 等价于主线修复） */
export function migrateLoopFixingMode(s: {
	loopFixingMode?: unknown;
	loopFixingEnabled?: unknown;
}): LoopFixingMode {
	const mode = s.loopFixingMode;
	if (mode === 'off' || mode === 'main' || mode === 'branch') return mode;
	if (s.loopFixingEnabled === true) return 'main';
	// 显式关过（`loopFixingEnabled: false`）保持关；旧字段是任何非布尔值（条目损坏）也 fail-safe，
	// 不能落到下面的默认值上——那等于「条目坏了反而把循环打开」
	if (s.loopFixingEnabled !== undefined) return 'off';
	// `loopFixingMode` 有值但认不出（版本回退 / 条目损坏）→ fail-safe 到 off，不猜成任何一条分支
	if (mode !== undefined) return 'off';
	// **什么都没记录**才是新用户，取默认值（ADR-0153 D4：默认分支修复）
	return DEFAULT_LOOP_FIXING_MODE;
}

/** 按 profile 隔离的设置 */
const profileSettings = new Map<
	string,
	{ loopFixingMode: LoopFixingMode; customInstructions?: string }
>();

/**
 * 用户**显式选过**循环模式的方案（会话级）。
 *
 * 默认值不算用户的选择：`getProfileSettings()` 对未记录过的方案一律给
 * `DEFAULT_LOOP_FIXING_MODE`，若把默认值当选择看，「审查某个提交」这一档在开箱状态就被拦死
 * （循环不适用于单条提交）。两者的处置不同：显式开着 → 拦并给恢复路径；只是默认值 → 本次按
 * 不循环审查，设置原样保留（ADR-0153 D4 修订）。
 */
const explicitLoopModes = new Set<string>();

/** 该方案的循环模式是否由用户显式选择（`/review setting mode` 或面板 `Space`） */
export function isLoopModeExplicit(profileId: string): boolean {
	return explicitLoopModes.has(profileId);
}

function getProfileSettings(profileId: string): {
	loopFixingMode: LoopFixingMode;
	customInstructions?: string;
} {
	return (
		profileSettings.get(profileId) ?? {
			loopFixingMode: DEFAULT_LOOP_FIXING_MODE,
			customInstructions: undefined,
		}
	);
}

/** 上次已持久化的设置快照（JSON），用于跳过无变化的重复写入 */
let lastPersistedSettingsJson: string | undefined;

function buildSettingsPayload(): {
	lastProfileId: string;
	profiles: Record<
		string,
		{
			loopFixingMode?: LoopFixingMode;
			loopFixingModeExplicit?: boolean;
			customInstructions?: string;
		}
	>;
} {
	const profiles: Record<
		string,
		{
			loopFixingMode?: LoopFixingMode;
			loopFixingModeExplicit?: boolean;
			customInstructions?: string;
		}
	> = {};
	for (const [id, s] of profileSettings.entries()) {
		profiles[id] = {
			loopFixingMode: s.loopFixingMode,
			// 只是默认值时写 undefined（JSON 里不出现该键），否则重放会把默认值当成用户的选择
			loopFixingModeExplicit: explicitLoopModes.has(id) || undefined,
			customInstructions: s.customInstructions,
		};
	}
	return { lastProfileId, profiles };
}

function persistReviewSettings(pi: ExtensionAPI) {
	const payload = buildSettingsPayload();
	const json = JSON.stringify(payload);
	if (json === lastPersistedSettingsJson) return;
	lastPersistedSettingsJson = json;
	pi.appendEntry(REVIEW_SETTINGS_TYPE, payload);
}

function setProfileLoopFixingMode(pi: ExtensionAPI, profileId: string, mode: LoopFixingMode) {
	const cur = getProfileSettings(profileId);
	profileSettings.set(profileId, { ...cur, loopFixingMode: mode });
	explicitLoopModes.add(profileId);
	persistReviewSettings(pi);
}

function setProfileCustomInstructions(
	pi: ExtensionAPI,
	profileId: string,
	instructions: string | undefined,
) {
	const cur = getProfileSettings(profileId);
	profileSettings.set(profileId, {
		...cur,
		customInstructions: instructions?.trim() || undefined,
	});
	persistReviewSettings(pi);
}

const REVIEW_STATE_TYPE = 'review-session';
const REVIEW_ANCHOR_TYPE = 'review-anchor';
const REVIEW_SETTINGS_TYPE = 'review-settings';

// 合并前 test-analysis 扩展遗留的状态类型（ADR-0087）。仅用于识别并引导迁移，
// 不再新写入：新状态一律用 REVIEW_STATE_TYPE / REVIEW_SETTINGS_TYPE。
const LEGACY_ANALYSIS_STATE_TYPE = 'test-analysis-session';
const LEGACY_ANALYSIS_SETTINGS_TYPE = 'test-analysis-settings';
const REVIEW_LOOP_START_TIMEOUT_MS = 15000;
const REVIEW_LOOP_START_POLL_MS = 50;

type ReviewSessionState = {
	active: boolean;
	originId?: string;
	profileId?: string;
};

type ReviewSettingsState = {
	lastProfileId?: string;
	profiles?: Record<
		string,
		{
			loopFixingMode?: LoopFixingMode;
			/**
			 * 该条目的模式是否由用户显式选择（缺省 / 缺失 = 只是默认值）。
			 *
			 * 「审查某个提交」这档在循环开启时会阻塞（修复不改历史，循环不收敛）。这条区别决定
			 * 阻塞还是降级：默认值不算用户的选择，按不循环审查即可（ADR-0153 D4 修订）。
			 */
			loopFixingModeExplicit?: boolean;
			/** 旧字段：读取时经 `migrateLoopFixingMode` 迁移，不再写入（ADR-0136 D6） */
			loopFixingEnabled?: boolean;
			customInstructions?: string;
		}
	>;
};

/**
 * 状态栏的宽度预算：状态栏与其它扩展共享，插件读不到真实列宽，取一个保守值。
 * 中档还要再让出 `STATUS_BAR_OTHER_ITEMS_RESERVE` 列给它们。
 */
const STATUS_BAR_WIDTH_BUDGET = 60;
const STATUS_BAR_OTHER_ITEMS_RESERVE = 16;

/**
 * 状态栏项的 key（与 widget key `review` **故意不同名**）。
 *
 * widget-wrangler 面板按 key 列项并分别记录开关：两者同名时面板里会出现两行同名项，
 * 且读者无法判断哪一行管的是状态栏。状态栏文案仍以 `review:` 开头（给人看的前缀）——
 * key 只用于注册，两者不必一致。
 */
const REVIEW_STATUS_KEY = 'review-loop';

/**
 * 循环进度的状态栏文案（ADR-0146 D9）。
 *
 * 语义降级：先丢方案与计数，再丢轮次——「卡住了还是在跑第 4 轮」只有阶段与轮次能回答。
 * 纯函数以便直接钉住「窄了先丢什么」，不依赖渲染器。
 *
 * 计数按 `blockingLevels` 求和：等级可配（D10）后写死 P0/P1 会让「上轮阻塞 0」与
 * 「循环还在跑」自相矛盾。
 *
 * 靠 verdict 词阻塞的那一轮没有 `[Pn]` 计数（`basis=verdict` 且求和为 0）：此时报「上轮阻塞 0」
 * 同样自相矛盾，故改成写出判定依据。
 *
 * 中档**丢掉等级明细、只留计数**：明细按生效等级全列，四个等级就有 50+ 列，会撑破中档预算，
 * 于是 D10 特意做成可见的计数反而整段消失（落回最窄档）。降级顺序仍是「先丢明细，再丢计数」。
 */
export function loopStatusText(
	profileId: string,
	state: {
		pass: number;
		maxPasses: number;
		stage: '审查' | '修复';
		counts?: PriorityCounts;
		/** 生效等级；缺省按默认 P0/P1（与循环实际使用的口径一致） */
		blockingLevels?: readonly string[];
		/** 上一轮的判定依据；`verdict` 且计数为 0 时说明阻塞来自结论词而非标签行 */
		basis?: BlockingBasis;
	},
	width = STATUS_BAR_WIDTH_BUDGET,
): string {
	const rounds = `${state.pass}/${state.maxPasses} · ${state.stage}`;
	const levels = state.blockingLevels ?? DEFAULT_BLOCKING_LEVELS;
	const tally = state.counts ? tallyBlocking(state.counts, levels, state.basis) : undefined;
	let counts = '';
	let countsCompact = '';
	if (tally) {
		if (tally.verdictOnly) {
			// 靠 verdict 词阻塞的那一轮没有生效等级的标签行，计数恒为 0——「0」在那里含义不同，改说依据。
			counts = ' · 上轮阻塞：verdict 判定';
			countsCompact = counts;
		} else {
			counts = ` · 上轮阻塞 ${tally.blocked}（${tally.breakdown}）`;
			// 中档只留计数、不留等级明细（明细全列会把中档撑破，反而丢掉计数）。
			countsCompact = ` · 上轮阻塞 ${tally.blocked}`;
		}
	}
	const full = `| review:${rounds}${counts} · ${profileId}`;
	const medium = `| review:${rounds}${countsCompact}`;
	const minimal = `| review:${rounds}`;
	if (visibleWidth(full) <= width) return full;
	// 中档要给状态栏里的其他项留位置；「20」是再窄就不值得为计数牺牲可读性的下限。
	const mediumBudget = Math.max(20, width - STATUS_BAR_OTHER_ITEMS_RESERVE);
	if (visibleWidth(medium) <= mediumBudget) return medium;
	return minimal;
}

/** 把循环进度写进状态栏（key 用插件名，避免与其他扩展冲突） */
function setLoopStatus(
	ctx: ExtensionContext,
	profile: ReviewProfile,
	state: {
		pass: number;
		maxPasses: number;
		stage: '审查' | '修复';
		counts?: PriorityCounts;
		blockingLevels: readonly string[];
		basis?: BlockingBasis;
	},
): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus(REVIEW_STATUS_KEY, loopStatusText(profile.id, state, STATUS_BAR_WIDTH_BUDGET));
}

function setReviewWidget(ctx: ExtensionContext, active: boolean, profile: ReviewProfile) {
	if (!ctx.hasUI) return;
	if (!active) {
		ctx.ui.setWidget('review', undefined);
		return;
	}

	const verb = profile.verb;
	ctx.ui.setWidget('review', (_tui, theme) => {
		const mode = getProfileSettings(profile.id).loopFixingMode;
		const modeLabel = mode === 'branch' ? '分支修复' : mode === 'main' ? '主线修复' : '';
		const message = reviewLoopInProgress
			? `${verb}会话进行中（循环修复运行中：${modeLabel || '未开启'}）`
			: mode !== 'off'
				? `${verb}会话进行中（循环修复已启用：${modeLabel}）`
				: `${verb}会话进行中`;
		const text = new Text(theme.fg('warning', message), 0, 0);
		return {
			render(width: number) {
				return text.render(width);
			},
			invalidate() {
				text.invalidate();
			},
		};
	});
}

function getReviewState(ctx: ExtensionContext): ReviewSessionState | undefined {
	let state: ReviewSessionState | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === 'custom' && entry.customType === REVIEW_STATE_TYPE) {
			state = entry.data as ReviewSessionState | undefined;
		}
	}
	if (state) return state;

	// 迁移引导：合并前 test-analysis 的活跃会话（无 profileId），映射为 test-analysis 方案。
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === 'custom' && entry.customType === LEGACY_ANALYSIS_STATE_TYPE) {
			const legacy = entry.data as { active?: boolean; originId?: string } | undefined;
			if (legacy?.active && legacy.originId) {
				log.warn(
					'Detected legacy test-analysis-session state, migrating to test-analysis profile',
				);
				return { active: true, originId: legacy.originId, profileId: 'test-analysis' };
			}
		}
	}
	return undefined;
}

function applyReviewState(ctx: ExtensionContext) {
	const state = getReviewState(ctx);

	if (state?.active && state.originId) {
		reviewOriginId = state.originId;
		if (state.profileId) {
			activeProfileId = state.profileId;
			lastProfileId = state.profileId;
		}
		setReviewWidget(ctx, true, getProfile(state.profileId));
		return;
	}

	reviewOriginId = undefined;
	activeProfileId = undefined;
	setReviewWidget(ctx, false, DEFAULT_PROFILE);
}

/** 反向遍历取最新的 review-settings 条目（与 session-manager 的 getSessionName 同款先例） */
export function getLatestReviewSettings(
	entries: readonly SessionEntry[],
): ReviewSettingsState | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === 'custom' && entry.customType === REVIEW_SETTINGS_TYPE) {
			return entry.data as ReviewSettingsState | undefined;
		}
	}
	return undefined;
}

function getReviewSettingsState(ctx: ExtensionContext): ReviewSettingsState | undefined {
	return getLatestReviewSettings(ctx.sessionManager.getEntries());
}

function applyReviewSettings(ctx: ExtensionContext) {
	profileSettings.clear();
	explicitLoopModes.clear();
	const state = getReviewSettingsState(ctx);
	if (state?.lastProfileId) {
		lastProfileId = state.lastProfileId;
	}
	if (state?.profiles) {
		for (const [id, s] of Object.entries(state.profiles)) {
			// 旧字段 loopFixingEnabled 就地迁移（true → 'main'），不写回历史条目。
			// 写过它的会话视为「用户当时选过」（旧版每次写设置都会带这个字段，宁可当显式）；
			// 但只认布尔值——损坏的条目不该换来「显式」这个更强的语义（会硬拦单条提交档）。
			if (s.loopFixingModeExplicit === true || typeof s.loopFixingEnabled === 'boolean') {
				explicitLoopModes.add(id);
			}
			profileSettings.set(id, {
				loopFixingMode: migrateLoopFixingMode(s),
				customInstructions: s.customInstructions?.trim() || undefined,
			});
		}
		lastPersistedSettingsJson = JSON.stringify(buildSettingsPayload());
		return;
	}

	// 迁移引导：合并前 test-analysis 的顶层设置（非 profiles 结构），映射到 test-analysis 方案下。
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === 'custom' && entry.customType === LEGACY_ANALYSIS_SETTINGS_TYPE) {
			const legacy = entry.data as
				{ loopFixingEnabled?: boolean; customInstructions?: string } | undefined;
			if (legacy) {
				log.warn(
					'Detected legacy test-analysis-settings state, migrating to test-analysis profile',
				);
				// 那个旧字段只会在用户动过开关时才有值（旧版每次都写），按显式处理
				if (typeof legacy.loopFixingEnabled === 'boolean') {
					explicitLoopModes.add('test-analysis');
				}
				profileSettings.set('test-analysis', {
					loopFixingMode: migrateLoopFixingMode(legacy),
					customInstructions: legacy.customInstructions?.trim() || undefined,
				});
			}
			lastPersistedSettingsJson = JSON.stringify(buildSettingsPayload());
			return;
		}
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// 判定结束条件（参数化——骨架统一，词表来自 profile.verdict / findings / findingLine）
// ═══════════════════════════════════════════════════════════════════════════

function parseMarkdownHeading(line: string): { level: number; title: string } | null {
	const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*$/);
	if (!headingMatch) return null;
	const rawTitle = headingMatch[2].replace(/\s+#+\s*$/, '').trim();
	return { level: headingMatch[1].length, title: rawTitle };
}

function getFindingsSectionBounds(
	lines: string[],
	findingsRule: FindingsRule,
): { start: number; end: number } | null {
	const headingTitleRe = wordsToRegex(findingsRule.headings, '^');
	const boundaryRe = wordsToRegex(findingsRule.boundaryHeadings, '^');

	let start = -1;
	let findingsHeadingLevel: number | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const heading = parseMarkdownHeading(line);
		if (heading && headingTitleRe.test(heading.title)) {
			start = i + 1;
			findingsHeadingLevel = heading.level;
			break;
		}
		// 纯文本行匹配："findings" 或 "发现列表" 单独成行（可带冒号）
		const trimmed = line.trim();
		if (
			findingsRule.headings.some((h) =>
				new RegExp(`^${escapeRegExp(h)}\\s*[:：]?\\s*$`, 'i').test(trimmed),
			)
		) {
			start = i + 1;
			break;
		}
	}

	if (start < 0) return null;

	let end = lines.length;
	for (let i = start; i < lines.length; i++) {
		const line = lines[i];
		const heading = parseMarkdownHeading(line);
		if (heading) {
			const normalizedTitle = heading.title.replace(/[*_`]/g, '').trim();
			if (boundaryRe.test(normalizedTitle)) {
				end = i;
				break;
			}
			if (/\[P[0-3]\]/i.test(heading.title)) continue;
			// 兄弟级发现章节不结束扫描：一个方案可以有**多个**并列的发现章节
			// （adr-review 的「逐条」与「集合发现」同级，后者装 S1–S7 集合发现，
			// 其中 S1 矛盾是 P0——把它排除在计数外会让报告计数与结论互相否定；见 ADR-0153 D2）。
			if (headingTitleRe.test(normalizedTitle)) continue;
			if (findingsHeadingLevel !== null && heading.level <= findingsHeadingLevel) {
				end = i;
				break;
			}
		}
		if (boundaryRe.test(line.trim())) {
			end = i;
			break;
		}
	}

	return { start, end };
}

function isLikelyFindingLine(line: string, findingLineRule: FindingLineRule): boolean {
	const tag = findingLineRule.priorityTag;
	if (!new RegExp(tag, 'i').test(line)) {
		return false;
	}

	// 排除 "priority tag" 说明行（rubric 里的元说明，非真发现）
	if (/^\s*(?:[-*+]|(?:\d+)[.)]|#{1,6})\s+priority\s+tag\b/i.test(line)) {
		return false;
	}

	// 排除"优先级定义行"（rubric 里解释 P0/P1/P2/P3 含义的那几行）
	const defWords = findingLineRule.excludeDefinitionPatterns;
	if (defWords.length > 0) {
		const defRe = new RegExp(
			`^\\s*(?:[-*+]|(?:\\d+)[.)]|#{1,6})\\s+(?:\\*\\*|__)?${tag}(?:\\*\\*|__)?\\s*-\\s*(?:${defWords
				.map(escapeRegExp)
				.join('|')})`,
			'i',
		);
		if (defRe.test(line)) return false;
	}

	// 排除"rubric 示例回显"占位符
	if (findingLineRule.excludePlaceholderPatterns.length > 0) {
		const phRe = new RegExp(findingLineRule.excludePlaceholderPatterns.join('|'));
		if (phRe.test(line)) return false;
	}

	const allPriorityTags = line.match(/\[P[0-3]\]/gi) ?? [];
	if (allPriorityTags.length > 1) return false;

	if (/^\s*(?:[-*+]|(?:\d+)[.)])\s+/.test(line)) return true;
	if (/^\s*#{1,6}\s+/.test(line)) return true;
	if (/^\s*(?:\*\*|__)?\[P[0-3]\](?:\*\*|__)?(?=\s|:|-)/i.test(line)) return true;

	return false;
}

function normalizeVerdictValue(value: string): string {
	return value
		.trim()
		.replace(/^[-*+]\s*/, '')
		.replace(/^['"`]+|['"`]+$/g, '')
		.toLowerCase();
}

/** 行是否像"多选回显"（含枚举分隔符：or / 或 / 斜杠 / 顿号） */
function hasEnumerationMarker(text: string): boolean {
	return /\bor\b|或|\/|、/.test(text);
}

/**
 * 判定单个结论值是否"阻塞"（需要继续循环修复）。
 * 统一算法覆盖二态（correct/needs attention）与三态（protected/gaps found/unprotected）：
 *   1. 枚举拒绝：safe + blocking 词命中数 > 1 且行含枚举分隔符 → 是 rubric 的多选回显，拒绝
 *      （仅拒绝枚举回显，避免 "needs attention — 结构整体 correct" 这类
 *        附带解释的结论被误判为非阻塞）
 *   2. blocking 词命中（且非 "not X"）→ 阻塞
 *   3. 否则非阻塞
 */
function isBlockingVerdictValue(value: string, verdictRule: VerdictRule): boolean {
	const normalized = normalizeVerdictValue(value);
	const allValues = [...verdictRule.safeValues, ...verdictRule.blockingValues];
	const hits = allValues.filter((w) => wordMatches(normalized, w));
	if (hits.length > 1 && hasEnumerationMarker(normalized)) return false;

	for (const w of verdictRule.blockingValues) {
		if (wordMatches(normalized, w) && !isNegated(normalized, w)) return true;
	}
	return false;
}

function hasBlockingVerdict(messageText: string, verdictRule: VerdictRule): boolean {
	const lines = messageText.split(/\r?\n/);
	const headingTitleRe = wordsToRegex(verdictRule.headings, '^');
	const stopRe = wordsToRegex(verdictRule.stopHeadings, '^');
	const inlineRe = new RegExp(
		`^\\s*(?:[*-+]\\s*)?(?:${verdictRule.headings.map(wordToRegexFragment).join('|')})\\s*[:：]\\s*(.+)$`,
		'i',
	);

	for (const line of lines) {
		const inlineMatch = line.match(inlineRe);
		if (inlineMatch && isBlockingVerdictValue(inlineMatch[1], verdictRule)) {
			return true;
		}
	}

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const heading = parseMarkdownHeading(line);

		let verdictLevel: number | null = null;
		if (heading) {
			const normalizedHeading = heading.title.replace(/[*_`]/g, '').trim();
			if (!headingTitleRe.test(normalizedHeading)) continue;
			verdictLevel = heading.level;
		} else if (
			!verdictRule.headings.some((h) =>
				new RegExp(`^\\s*${escapeRegExp(h)}\\s*[:：]?\\s*$`, 'i').test(line),
			)
		) {
			continue;
		}

		for (let j = i + 1; j < lines.length; j++) {
			const verdictLine = lines[j];
			const nextHeading = parseMarkdownHeading(verdictLine);
			if (nextHeading) {
				const normalizedNextHeading = nextHeading.title.replace(/[*_`]/g, '').trim();
				if (verdictLevel === null || nextHeading.level <= verdictLevel) break;
				if (stopRe.test(normalizedNextHeading)) break;
			}

			const trimmed = verdictLine.trim();
			if (!trimmed) continue;

			if (isBlockingVerdictValue(trimmed, verdictRule)) return true;

			if (
				verdictRule.safeValues.some((s) => wordMatches(normalizeVerdictValue(trimmed), s))
			) {
				break;
			}
		}
	}

	return false;
}

/**
 * 一次判定用的依据：`tag` = 由 `[Pn]` 标签行决定；`verdict` = 回落结论词；`none` = 该方案不循环。
 * 阻塞等级**默认值的唯一定义处**是 `config.ts` 的 `DEFAULT_BLOCKING_LEVELS`（ADR-0146 D10）。
 */
export type BlockingBasis = 'tag' | 'verdict' | 'none';

export type PriorityCounts = { P0: number; P1: number; P2: number; P3: number };

/**
 * 一次判定所需的全部事实：是否阻塞、依据是什么、各级计数、以及造成阻塞的条目原文行。
 *
 * 数字与判定必须出自同一次解析（ADR-0146 D2）——否则报告会说「P1 ×2」而循环按
 * 「P1 ×1」收尾，读者无从判断哪个是真的。
 */
export interface BlockingAnalysis {
	blocking: boolean;
	/** `tag` = 由生效等级的标签行决定；`verdict` = 回落结论词；`none` = 该方案不循环 */
	basis: BlockingBasis;
	counts: PriorityCounts;
	/** 造成阻塞的条目行原文（生效等级，逐字、未改写） */
	blockingLines: string[];
	/** findings 段内识别到的全部带标签行原文（含未生效等级的 P2/P3，口径同 `blockingLevels`） */
	taggedLines: string[];
}

/**
 * 未修复条目的逐字引用（ADR-0146 D2 的 `remaining`）。
 *
 * 优先生效等级的标签行原文；靠 verdict 词阻塞时没有这类行可引用，退回其余带标签行原文——
 * 否则报告会一边说「未收敛」一边说「剩余 0 条」。两者都没有（纯 verdict）时为空数组，
 * 由调用方的文案说明「结论仍为阻塞」。
 */
function remainingLines(analysis: BlockingAnalysis): string[] {
	if (!analysis.blocking) return [];
	if (analysis.blockingLines.length > 0) return analysis.blockingLines;
	return analysis.taggedLines;
}

function emptyAnalysis(basis: BlockingBasis): BlockingAnalysis {
	return {
		blocking: false,
		basis,
		counts: { P0: 0, P1: 0, P2: 0, P3: 0 },
		blockingLines: [],
		taggedLines: [],
	};
}

/**
 * 解析一次审查报告，回答「是否还有阻塞发现项」。
 *
 * 规则（ADR-0146 D3，其「P0/P1」自 D10 起只是**默认值**）：
 *   1. findings 段内出现**生效等级**的标签行（默认 `[P0]`/`[P1]`，可经 `loopFixing.blockingLevels`
 *      调整）→ 阻塞，basis=`tag`；
 *   2. 生效等级内没有标签行（其余等级的标签行，或完全没有标签行）→ 回落 verdict 词，
 *      basis=`verdict`。**不得**因为「存在标签行」就压掉 verdict——那会让「只写了 P2 的发现 +
 *      结论 needs attention」被读成无阻塞。
 *
 *      ⚠️ 回落**与生效等级无关**（ADR-0146 D10 修订注记）：所以 `blockingLevels: ["P0"]` 时，
 *      「只有 `[P1]` 行 + 结论 `needs attention`」仍会阻塞（basis=`verdict`）。等级只决定
 *      **标签行**的拦截口径，不是「关掉 verdict 回落」的开关——后者会推翻本条规则 2。
 *   3. 不提供循环修复的方案 → 永不阻塞，basis=`none`。
 */
export function analyzeBlocking(
	messageText: string,
	profile: ReviewProfile,
	options?: { blockingLevels?: readonly string[] },
): BlockingAnalysis {
	const blockingLevels = options?.blockingLevels ?? DEFAULT_BLOCKING_LEVELS;
	// 只有提供循环修复的方案才有判定结束条件（不循环的方案 → 永不阻塞）。
	if (!profile.supportsLoopFixing) return emptyAnalysis('none');
	// 循环方案的规则由 loadProfile 的 assertLoopRules 在加载期校验，此处缺规则属内部错误：
	// 宁可炸掉，也不能静默返回 false 让循环「第一轮就宣告无阻塞问题」。
	const { verdict: verdictRule, findings, findingLine } = profile;
	if (!verdictRule || !findings || !findingLine) {
		throw new Error(`profile "${profile.id}" 提供循环修复，但判定规则未加载`);
	}

	const lines = messageText.split(/\r?\n/);
	const bounds = getFindingsSectionBounds(lines, findings);
	const candidateLines = bounds ? lines.slice(bounds.start, bounds.end) : lines;

	const counts: PriorityCounts = { P0: 0, P1: 0, P2: 0, P3: 0 };
	const blockingLines: string[] = [];
	const taggedLines: string[] = [];

	let inCodeFence = false;
	for (const line of candidateLines) {
		if (/^\s*```/.test(line)) {
			inCodeFence = !inCodeFence;
			continue;
		}
		if (inCodeFence) continue;
		if (!isLikelyFindingLine(line, findingLine)) continue;

		const tag = line.match(/\[(P[0-3])\]/i)?.[1]?.toUpperCase();
		if (tag !== 'P0' && tag !== 'P1' && tag !== 'P2' && tag !== 'P3') continue;

		counts[tag] += 1;
		const text = line.trim();
		taggedLines.push(text);
		if (blockingLevels.includes(tag)) blockingLines.push(text);
	}

	if (blockingLines.length > 0) {
		return { blocking: true, basis: 'tag', counts, blockingLines, taggedLines };
	}

	// 生效等级内没有标签行 → 结论词说了算。**等级不参与这一步**（D10 修订注记）：
	// 把 `["P0"]` 读成「忽略 verdict」会让 D3 规则 2 的判据失效。
	return {
		blocking: hasBlockingVerdict(messageText, verdictRule),
		basis: 'verdict',
		counts,
		blockingLines,
		taggedLines,
	};
}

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
const SINGLE_COMMIT_LOOP_WHY = '单条提交不能循环修复（修复不会改变已提交的历史）';
/** 恢复路径必须给出：循环模式仍然开着，用户不说清楚就只能靠试错去找设置项 */
const SINGLE_COMMIT_LOOP_HINT = '请在「设置」里关闭循环修复，或改选「某提交之后」';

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

async function loadProjectReviewGuidelines(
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
// git 辅助（与合并前完全一致）
// ═══════════════════════════════════════════════════════════════════════════

async function getMergeBase(pi: ExtensionAPI, branch: string): Promise<string | null> {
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

async function getLocalBranches(pi: ExtensionAPI): Promise<string[]> {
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
function formatCommitTime(iso: string): string {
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
const COMMIT_FIELD_SEP = '\x1f';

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

async function hasUncommittedChanges(pi: ExtensionAPI): Promise<boolean> {
	const { stdout, code } = await pi.exec('git', ['status', '--porcelain']);
	return code === 0 && stdout.trim().length > 0;
}

async function hasPendingChanges(pi: ExtensionAPI): Promise<boolean> {
	const { stdout, code } = await pi.exec('git', ['status', '--porcelain']);
	if (code !== 0) return false;
	const lines = stdout
		.trim()
		.split('\n')
		.filter((line) => line.trim());
	const trackedChanges = lines.filter((line) => !line.startsWith('??'));
	return trackedChanges.length > 0;
}

function parsePrReference(ref: string): number | null {
	const trimmed = ref.trim();
	const num = parseInt(trimmed, 10);
	if (!isNaN(num) && num > 0) return num;
	const urlMatch = trimmed.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/);
	if (urlMatch) return parseInt(urlMatch[1], 10);
	return null;
}

async function getPrInfo(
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

async function checkoutPr(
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

async function getCurrentBranch(pi: ExtensionAPI): Promise<string | null> {
	const { stdout, code } = await pi.exec('git', ['branch', '--show-current']);
	if (code === 0 && stdout.trim()) return stdout.trim();
	return null;
}

async function getDefaultBranch(pi: ExtensionAPI): Promise<string> {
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
export function composeFullPrompt(profile: ReviewProfile, targetPrompt: string): string {
	return `${profile.prompts.get('rubric')}\n\n---\n\n请${profile.verb}以下范围内的${profile.object}：\n\n${targetPrompt}`;
}

export async function buildReviewPrompt(
	pi: ExtensionAPI,
	profile: ReviewProfile,
	target: ReviewTarget,
	options?: { includeLocalChanges?: boolean },
): Promise<string> {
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
function getUserFacingHint(_profile: ReviewProfile, target: ReviewTarget): string {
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

type AssistantSnapshot = {
	id: string;
	text: string;
	stopReason?: string;
	/** provider 报错时的原始说明（用于报告与通知里的「精简原因」） */
	errorMessage?: string;
};

/** 把失败原因压成一行：通知与报告都不适合承载原始的堆栈/长句 */
function clipReason(text: string | undefined, max = 80): string | undefined {
	const normalized = text?.replace(/\s+/g, ' ').trim();
	if (!normalized) return undefined;
	return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function extractAssistantTextContent(content: unknown): string {
	if (typeof content === 'string') return content.trim();
	if (!Array.isArray(content)) return '';
	const textParts = content
		.filter((part): part is { type: 'text'; text: string } =>
			Boolean(
				part &&
				typeof part === 'object' &&
				'type' in part &&
				part.type === 'text' &&
				'text' in part,
			),
		)
		.map((part) => part.text);
	return textParts.join('\n').trim();
}

function getLastAssistantSnapshot(ctx: ExtensionContext): AssistantSnapshot | null {
	const entries = ctx.sessionManager.getBranch();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
		const assistantMessage = entry.message as {
			content?: unknown;
			stopReason?: string;
			errorMessage?: string;
		};
		return {
			id: entry.id,
			text: extractAssistantTextContent(assistantMessage.content),
			stopReason: assistantMessage.stopReason,
			errorMessage: assistantMessage.errorMessage,
		};
	}
	return null;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLoopTurnToStart(
	ctx: ExtensionContext,
	previousAssistantId?: string,
): Promise<boolean> {
	const deadline = Date.now() + REVIEW_LOOP_START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const lastAssistantId = getLastAssistantSnapshot(ctx)?.id;
		if (
			!ctx.isIdle() ||
			ctx.hasPendingMessages() ||
			(lastAssistantId && lastAssistantId !== previousAssistantId)
		) {
			return true;
		}
		await sleep(REVIEW_LOOP_START_POLL_MS);
	}
	return false;
}

/**
 * 从 `entries` 里找出**本次审查提示词**落盘后的 user 消息条目 id（ADR-0179 D1）。
 *
 * 判据必须是「新增的 user 消息」，不能只看 `leaf !== 分叉点`：`appendFact` 等扩展写入的
 * `custom` 条目也会推进 leaf（`sessionManager.appendCustomEntry`），而 pi 的 `/tree` 默认
 * 视图把 `custom` 这类 bookkeeping 条目隐藏——那样标签会打在一个看不见的节点上。
 */
export function findNewUserMessageId(
	entries: ReadonlyArray<{ id: string; type: string; message?: { role?: string } }>,
	seenIds: ReadonlySet<string>,
): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (
			entry &&
			entry.type === 'message' &&
			entry.message?.role === 'user' &&
			!seenIds.has(entry.id)
		) {
			return entry.id;
		}
	}
	return undefined;
}

/** `labelReviewBranch` 的结果：区分成功、超时、写入失败（日志口径不同，ADR-0179 D3）。 */
export type LabelReviewBranchOutcome = 'labeled' | 'timeout' | 'set-label-failed';

/** `labelReviewBranch` 的入参（DI 以便单测：真实调用由 executeReview 注入 ctx/pi）。 */
export interface LabelReviewBranchInput {
	label: string;
	/** 审查提示词节点 id；尚未落盘时返回 `undefined` */
	getPromptNodeId: () => string | undefined;
	setLabel: (entryId: string, label: string) => void;
	timeoutMs?: number;
	pollMs?: number;
}

/**
 * 等审查提示词落盘（旁支长出 user 消息节点），把标签打在**该节点**上（ADR-0179 D1）。
 *
 * 不打在分叉点上：分叉点（会话第一条 user 消息）是所有分支的共享祖先，主线也会显示它，
 * 于是状态行常驻一条几百轮前的 `code-review pN`。返回 `'labeled'` 表示已打上；
 * 等待超时返回 `'timeout'`，`setLabel` 抛错返回 `'set-label-failed'`（不抛——标签失败
 * 不得中断审查，ADR-0179 D3）。
 */
export async function labelReviewBranch(
	input: LabelReviewBranchInput,
): Promise<LabelReviewBranchOutcome> {
	const deadline = Date.now() + (input.timeoutMs ?? REVIEW_LOOP_START_TIMEOUT_MS);
	const pollMs = input.pollMs ?? REVIEW_LOOP_START_POLL_MS;
	for (;;) {
		const nodeId = input.getPromptNodeId();
		if (nodeId) {
			try {
				input.setLabel(nodeId, input.label);
				return 'labeled';
			} catch (error) {
				// 边界：标签失败不得中断审查（ADR-0179 D3），但原因必须落地可查。
				log.warn('Review branch label failed: %s', String(error));
				return 'set-label-failed';
			}
		}
		if (Date.now() >= deadline) return 'timeout';
		await sleep(pollMs);
	}
}

/**
 * 从分叉点的 label 里摘掉旧布局的 review 标签（ADR-0179 D2）。
 *
 * 旧布局把 `<profileId>` / `<profileId> p<N>` 整串写在分叉点上（`navigateTree` 的 label 是
 * **替换**，通常只剩这一串；但用户/规则可能后来又叠了别的片段）。只摘匹配的片段、保留其余
 * （用户标签、`#` 规则标签等）；没有任何片段被摘掉时**原样返回**（不触发多余的 label 写入）。
 */
export function stripLegacyReviewLabels(
	existing: string | undefined,
	profileId: string,
): string | undefined {
	if (!existing) return existing;
	const escaped = profileId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const legacy = new RegExp(`^${escaped}(?: p\\d+)?$`);
	// 保留未匹配片段的原样文本（含原有 `, ` 间隔），只摘匹配的整段。
	let removed = false;
	const kept: string[] = [];
	for (const part of existing.split(',')) {
		const trimmed = part.trim();
		if (legacy.test(trimmed)) {
			removed = true;
			continue;
		}
		if (trimmed !== '') kept.push(part);
	}
	if (!removed) return existing;
	const joined = kept.join(',').trim();
	return joined === '' ? undefined : joined;
}

// ═══════════════════════════════════════════════════════════════════════════
// 选择器
// ═══════════════════════════════════════════════════════════════════════════

/** 设置入口：在目标列表里只占一行，进入后是同面板内的二级视图（ADR-0146 D5） */
/** 目标档位（**不带顺序语义**：展示顺序只由 `targetPresetItems()` 决定） */
type TargetPresetValue =
	| 'staged'
	| 'uncommitted'
	| 'commit'
	| 'sinceCommit'
	| 'baseBranch'
	| 'pullRequest'
	| 'folder'
	| typeof OPEN_SETTINGS_VALUE;

/**
 * 目标档位 = 四组，组内与组间都按「审查范围递增」排：
 *
 *   工作区（已暂存 ⊂ 全部）→ 历史锚点（单条提交 ⊂ 锚点之后）→ 分支对比（基分支 ≈ PR）→ 快照（无 diff）。
 *
 * `commit` / `sinceCommit` 必须紧邻且在此顺序（`review-since-commit.test.ts` 钉住这条），
 * 因为两者是同一个 git 概念族的两个粒度，被别的档位插开就变成「先看大范围再看小范围」。
 */
function targetPresetItems(profile: ReviewProfile): SelectItem[] {
	const { verb, object, snapshotObject } = profile;
	const items: SelectItem[] = [
		{ value: 'staged', label: `仅${verb}已暂存的${object}`, description: '(暂存区 vs HEAD)' },
		{
			value: 'uncommitted',
			label: `${verb}工作区的全部${object}`,
			description: '(已暂存 + 未暂存 + 未跟踪)',
		},
		{ value: 'commit', label: `${verb}某个提交的${object}`, description: '(单条提交)' },
	];
	// 「某提交之后」的价值在循环收敛（审 → 修 → 再审）；不提供循环修复的方案不列它
	// （该方案的同名提示词段只是占位文案，ADR-0121 D6）。
	if (profile.supportsLoopFixing) {
		items.push({
			value: 'sinceCommit',
			label: `${verb}某提交之后的${object}`,
			description: '(锚点提交 → 工作区)',
		});
	}
	items.push({
		value: 'baseBranch',
		label: `对比基分支${verb}${object}`,
		description: '(本地分支：合并基 → 工作区)',
	});
	items.push({
		value: 'pullRequest',
		label: `${verb} PR 的${object}`,
		// 实现是 `gh pr checkout`：会切分支且要求工作区干净，和「只读看远端 diff」不是一回事。
		description: '(会检出 PR 分支，需工作区干净)',
	});
	items.push({
		value: 'folder',
		label: `${verb}文件夹/文件的${snapshotObject}`,
		description: '(快照模式，直接读文件，不看差异)',
	});
	return items;
}

/**
 * 设置页的快照（每次渲染重取，切换后立刻反映）。
 *
 * `supportsLoopFixing` 决定「循环修复 / 轮次上限 / 收敛判定等级」三行是否出现：不提供循环修复的方案
 * 只保留自定义审查指令——它仍然要能改，把整页对这类方案藏起来会让这个既往可用的开关变得不可达。
 * （三个现有方案都提供循环修复，见 ADR-0153 D1；这条分支留给将来新增的不循环方案。）
 */
export interface SelectorSettingsSnapshot {
	supportsLoopFixing: boolean;
	loopFixingMode: LoopFixingMode;
	customInstructions?: string;
	maxPasses: number;
	/** 上限的生效层（default / user / project） */
	maxPassesSource: string;
	/** 阻止收敛的优先级（默认 P0/P1，可经策略层放宽） */
	blockingLevels: readonly string[];
	blockingLevelsSource: string;
}

/**
 * 设置入口那一行的文案：**当前策略写在行内**，不必进入二级页就能读到（ADR-0153 D5）。
 *
 * label 是「一眼可见」的那一列（`SelectList` 主列宽 30 列，`DEFAULT_PRIMARY_COLUMN_WIDTH 32` 减
 * `PRIMARY_COLUMN_GAP 2`），所以只放模式；上限与判定等级进说明列——宽度不足 47 列时
 * `SelectList` 会丢掉说明列（`width > 40` 且剩余列 `> MIN_DESCRIPTION_WIDTH 10`），
 * 但那时也读不下三四个字段，优先保模式。
 */
export function describeSettingsEntry(snapshot: {
	supportsLoopFixing: boolean;
	loopFixingMode: LoopFixingMode;
	maxPasses: number;
	blockingLevels: readonly string[];
}): { label: string; description: string } {
	if (!snapshot.supportsLoopFixing) {
		// 不提供循环修复的方案：这一行只有自定义审查指令可改，不显示循环状态
		return { label: '设置 · 自定义审查指令', description: '(Enter 进入；Esc 逐级返回)' };
	}
	return {
		label: `设置 · 循环修复：${LOOP_FIXING_MODE_LABELS[snapshot.loopFixingMode]}`,
		description: `(上限 ${snapshot.maxPasses} 轮 · 判定 ${snapshot.blockingLevels.join('/')} · Enter 进入)`,
	};
}

/**
 * 目标选择器的完整条目（目标 + 设置入口）。
 *
 * 设置不再是两行独立开关，而是一行入口——进入后是**同一面板内的二级视图**（ADR-0146 D5）。
 * 理由不只是「少两行」：开关散在目标列表里时，用户会把它读成又一个审查目标。
 *
 * 入口文案是**中性文案**（不带状态）：状态由组件 `rebuild()` 里的 `refreshSettingsEntry()`
 * 用实时快照就地覆盖，构造期与之后每一帧都读到真值，不必在这里接受第二份可选快照
 * （两条文案路径只会让人分不清哪份是真的）。
 *
 * `supportsLoopFixing: false` 的方案仍保留这个入口——自定义审查指令对它可用；
 * 只是入口文案不再提循环，二级页也不会出现循环那三行。
 */
export function buildSelectorItems(profile: ReviewProfile): SelectItem[] {
	const items = targetPresetItems(profile);
	items.push({
		value: OPEN_SETTINGS_VALUE,
		label: profile.supportsLoopFixing ? '设置 · 循环修复' : '设置 · 自定义审查指令',
		description: '(Enter 进入；Esc 逐级返回)',
	});
	return items;
}

/** 选择器 footer：动作标记 accent + 显式文字，导航键排在其后（ADR-0139 D2/D6）。 */
function selectorHint(theme: Pick<Theme, 'fg'>, extra?: string): string {
	const action = theme.fg('accent', 'Enter 确认');
	const nav = theme.fg('dim', ` · ↑↓ 选择 · Esc 返回${extra ? ` · ${extra}` : ''}`);
	return action + nav;
}

/** 给面板挂 `?` 帮助：命令表同源，Enter 只回填不执行（导出供 headless 测试复用同一套接线）。 */
export function withReviewHelp<T>(
	panel: Parameters<typeof withPluginHelp>[0],
	opts: {
		ui: ExtensionContext['ui'];
		theme: Pick<Theme, 'fg'>;
		done: (value: T | null) => void;
		refresh: () => void;
		rows: () => number;
	},
): HelpWrappedComponent {
	return withPluginHelp(panel, {
		commands: reviewCommands,
		title: 'review',
		rows: opts.rows,
		refresh: opts.refresh,
		accent: (text: string) => opts.theme.fg('accent', text),
		hintStyle: (text: string) => opts.theme.fg('dim', text),
		ui: opts.ui,
		close: () => opts.done(null),
	});
}

async function showProfileSelector(ctx: ExtensionContext): Promise<ReviewProfile | null> {
	const items: SelectItem[] = PROFILES.map((p) => ({
		value: p.id,
		label: p.label,
		description: p.description,
	}));
	// 列表顺序表达「推荐顺序」（先评审设计）；光标停在**上次用过的方案**，回车就是上次那个。
	// 两者是两件事：不改顺序会让代码审查永远占第一行，不加光标位置则每次都要重新挪一格。
	const initialIndex = resolveInitialProfileIndex(lastProfileId);

	// dialog-source: human 命令入口：/review 选择器组件提供者，仅人类主动调用（ADR-0161 B 类）
	const result = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		const container = new Container();
		container.addChild(
			new TitleBar('review · 审查方案', (str) => theme.fg('accent', theme.bold(str))),
		);

		const selectList = new SelectList(items, Math.min(items.length, 10), {
			selectedPrefix: (text) => theme.fg('accent', text),
			selectedText: (text) => theme.fg('accent', text),
			description: (text) => theme.fg('muted', text),
			scrollInfo: (text) => theme.fg('dim', text),
			noMatch: (text) => theme.fg('warning', text),
		});
		selectList.setSelectedIndex(initialIndex);

		selectList.onSelect = (item) => done(item.value);
		selectList.onCancel = () => done(null);

		container.addChild(selectList);
		// `Text` 默认上下各一空行（paddingY=1），而 `footerAboveBottomBorder` 取 `length-2`
		// ⇒ 尾部空行会被当成 footer 行，`? 帮助 ·` 被拼到空行上、自成一行。hint 必须紧贴底框。
		container.addChild(new Text(selectorHint(theme), 0, 0));
		container.addChild(new DynamicBorder((str) => theme.fg('accent', str)));

		return withReviewHelp<string>(
			{
				render(width: number) {
					return container.render(width);
				},
				invalidate() {
					container.invalidate();
				},
				handleInput(data: string) {
					selectList.handleInput(data);
					tui.requestRender();
				},
			},
			{
				ui: ctx.ui,
				theme,
				done,
				refresh: () => tui.requestRender(),
				rows: () => tui.terminal.rows,
			},
		);
	});

	if (!result) return null;
	return PROFILES.find((p) => p.id === result) ?? null;
}

/** 目标选择器的视图状态：只记光标位置。存下标而非条目值，重开时才能原样回到同一行。 */
export type TargetSelectorView = { selected: number };

/**
 * 把上一次的选中项夹紧到当前条目范围内（`docs/ui/template-ui/tui-interaction-patterns.md` §3.7）。
 *
 * 说明：**同一次 `showTargetSelector()` 调用内条目数是恒定的**——`buildSelectorItems()` 只受
 * `profile.supportsLoopFixing` 影响（决定有没有「某提交之后」那一档），两个开关只改 label。
 * 夹紧是防御性代码：视图可能来自另一份条目集（换方案、档位增减、将来加入可隐藏项），
 * 越界会渲染成空列表而不是报错。它不是「开关会改变条数」的补偿。
 */
export function normalizeTargetSelectorView(
	view: TargetSelectorView | undefined,
	itemCount: number,
): TargetSelectorView {
	if (itemCount <= 0) return { selected: 0 };
	const selected = view?.selected ?? 0;
	return { selected: Math.max(0, Math.min(selected, itemCount - 1)) };
}

/**
 * 目标选择器组件——导出以便 headless 断言视图状态（§3.7 的回归保护）。
 *
 * 「执行动作 → 重开面板」的循环由 `showTargetSelector()` 持有，它负责在循环外保存
 * `getView()` 并在下次构造时传回 `initial`；组件只保证「构造时落在 initial 上、离开时能报出
 * 当前位置、越界被夹紧」。
 */
export interface SettingsViewCallbacks {
	get: () => SelectorSettingsSnapshot;
	/** 循环切换修复模式（Space） */
	cycleMode: () => void;
	/** 循环切换上限预设（Space），写到生效的那一层 */
	cycleMaxPasses: () => void;
	/** 循环切换阻塞等级预设（Space），写到生效的那一层 */
	cycleBlockingLevels: () => void;
	/** 状态变更（Space）：已设置则清除；未设置则什么都不做——打开编辑器归 `Enter`（§3.6） */
	toggleInstructions: () => void;
}

export interface TargetSelectorPanelState {
	mode: 'list' | 'settings' | 'help';
	selected: number;
	settingsIndex: number;
}

/**
 * 目标选择器组件——导出以便 headless 断言视图状态（§3.7 的回归保护）。
 *
 * 三个视图（目标列表 / 设置 / 帮助）都在**同一个面板**内切换：不新开第二层 `ui.custom`，
 * 这是本仓交互语言对「详情」的硬要求（浏览型内容一律内嵌二级视图）。
 */
export function createTargetSelectorComponent(opts: {
	items: SelectItem[];
	title: string;
	initial?: TargetSelectorView;
	theme: SelectorTheme;
	settings?: SettingsViewCallbacks;
	onSelect: (value: string) => void;
	onCancel: () => void;
	/** 面板内帮助（来源：settings.REVIEW_COMMANDS） */
	helpLines?: () => string[];
}): {
	render(width: number): string[];
	invalidate(): void;
	handleInput(data: string): void;
	getView(): TargetSelectorView;
	getPanelState(): TargetSelectorPanelState;
	/** 消费一次「请打开自定义指令编辑器」的请求（外层异步实现） */
	takePendingEdit(): boolean;
	/** 重建当前视图（行文案是烘进子组件的，异步改完设置后必须重建才能看到新值） */
	refresh(): void;
} {
	const { items, title, theme, onSelect, onCancel, settings } = opts;
	let view = normalizeTargetSelectorView(opts.initial, items.length);
	let mode: TargetSelectorPanelState['mode'] = 'list';
	let settingsIndex = 0;
	let pendingEdit = false;

	const container = new Container();
	const selectList = new SelectList(items, Math.min(items.length, 10), {
		selectedPrefix: (text) => theme.fg('accent', text),
		selectedText: (text) => theme.fg('accent', text),
		description: (text) => theme.fg('muted', text),
		scrollInfo: (text) => theme.fg('dim', text),
		noMatch: (text) => theme.fg('warning', text),
	});
	selectList.setSelectedIndex(view.selected);
	selectList.onSelectionChange = (item) => {
		const index = items.indexOf(item as SelectItem);
		if (index >= 0) view = { selected: index };
	};
	selectList.onSelect = (item) => {
		if (item.value === OPEN_SETTINGS_VALUE) {
			// 设置入口**永不**走 `onSelect`/`done()`：那个值不在 `showTargetSelector` 的
			// switch 里，漏出去只会被 `default: return null` 读成「用户取消了审查」。
			// 没有设置回调时留在列表里（无事可做，但也不把人踢出去）。
			if (!settings) return;
			mode = 'settings';
			settingsIndex = 0;
			rebuild();
			return;
		}
		onSelect(item.value);
	};
	selectList.onCancel = () => onCancel();

	/** 设置行的身份：按 kind 分派动作，不让「第几行」成为隐式契约 */
	type SettingsRowKind = 'mode' | 'maxPasses' | 'blockingLevels' | 'instructions';

	/**
	 * 设置页的行。**每行都带自己的作用域**（ADR-0146 D5）：循环修复与自定义指令按方案、
	 * 仅本会话，轮次上限与收敛判定等级跨方案、走配置层。仅支持循环的方案才出循环那三行
	 * （模式 / 上限 / 等级）。
	 */
	function settingsRows(): { kind: SettingsRowKind; label: string; description: string }[] {
		if (!settings) return [];
		const snapshot = settings.get();
		const rows: { kind: SettingsRowKind; label: string; description: string }[] = [];
		if (snapshot.supportsLoopFixing) {
			rows.push({
				kind: 'mode',
				label: `循环修复：${LOOP_FIXING_MODE_LABELS[snapshot.loopFixingMode]}`,
				description: `(按方案，仅本会话) ${LOOP_FIXING_MODE_HINTS[snapshot.loopFixingMode]}`,
			});
			rows.push({
				kind: 'maxPasses',
				label: `轮次上限：${snapshot.maxPasses}`,
				description: `(跨方案；来源 ${configSourceLabel(snapshot.maxPassesSource)}；Space 切换预设)`,
			});
			rows.push({
				kind: 'blockingLevels',
				label: `收敛判定等级：${snapshot.blockingLevels.join('/')}`,
				description: `(跨方案；来源 ${configSourceLabel(snapshot.blockingLevelsSource)}；Space 切换预设)`,
			});
		}
		rows.push({
			kind: 'instructions',
			label: `自定义审查指令：${snapshot.customInstructions ? '已设置' : '未设置'}`,
			description: snapshot.customInstructions
				? '(按方案，仅本会话；Space 移除、Enter 编辑)'
				: '(按方案，仅本会话；Enter 输入)',
		});
		return rows;
	}

	/**
	 * 设置入口那一行的实时文案（ADR-0153 D5）。
	 *
	 * `SelectList` 每帧按 `items` 里的对象引用渲染，所以**就地改 label** 就够：不必重建列表
	 * （重建会丢掉筛选文本与光标），也不必让每次按键都多读一遍配置——只有回到列表视图时才刷新。
	 */
	function refreshSettingsEntry(): void {
		if (!settings) return;
		const item = items.find((candidate) => candidate.value === OPEN_SETTINGS_VALUE);
		if (!item) return;
		Object.assign(item, describeSettingsEntry(settings.get()));
	}

	function rebuild(): void {
		container.clear();
		// 顶框带插件名（ADR-0139 D2）：一眼能看出这是哪个插件的面板
		const heading =
			mode === 'settings'
				? 'review · 设置'
				: mode === 'help'
					? 'review · 帮助'
					: `review · ${title}`;
		container.addChild(new TitleBar(heading, (str) => theme.fg('accent', theme.bold(str))));

		if (mode === 'list') {
			// 状态写在入口行里：改完设置在 `rebuild()` 时就地刷新，不必关掉重开（ADR-0153 D5）
			refreshSettingsEntry();
			container.addChild(selectList);
			// 动作标记 accent 且排在导航键之前（ADR-0139 D2/D6）
			container.addChild(new Text(selectorHint(theme), 0, 0));
		} else if (mode === 'settings') {
			const rows = settingsRows();
			for (let i = 0; i < rows.length; i++) {
				const selected = i === settingsIndex;
				const prefix = selected ? '> ' : '  ';
				const label = `${prefix}${rows[i].label}`;
				container.addChild(new Text(selected ? theme.fg('accent', label) : label));
				if (selected) {
					container.addChild(new Text(theme.fg('muted', `    ${rows[i].description}`)));
				}
			}
			// 不含 `? 帮助`：它由 withPluginHelp 注入到本行行首，写在这里会出现两次
			container.addChild(
				new Text(theme.fg('dim', '↑↓ 选择 · Space 切换 · Enter 编辑 · Esc 返回'), 0, 0),
			);
		} else {
			const lines = opts.helpLines?.() ?? [];
			for (const line of lines) container.addChild(new Text(theme.fg('text', line)));
			container.addChild(new Text(theme.fg('dim', 'Esc 返回设置')));
		}

		container.addChild(new DynamicBorder((str) => theme.fg('accent', str)));
	}

	rebuild();

	return {
		render(width: number) {
			// 每行兜底截断（docs/ui/template-ui/AGENTS.md：render() 的每一行都要 truncateToWidth）。
			return container.render(width).map((line) => truncateToWidth(line, width));
		},
		invalidate() {
			container.invalidate();
		},
		handleInput(data: string) {
			if (mode === 'list') {
				selectList.handleInput(data);
				return;
			}
			if (mode === 'help') {
				if (matchesKey(data, Key.escape) || data === '?' || matchesKey(data, Key.enter)) {
					mode = 'settings';
					rebuild();
				}
				return;
			}
			// settings 视图
			if (matchesKey(data, Key.escape)) {
				mode = 'list';
				rebuild();
				return;
			}
			if (data === '?') {
				mode = 'help';
				rebuild();
				return;
			}
			if (matchesKey(data, Key.up)) {
				settingsIndex = Math.max(0, settingsIndex - 1);
				rebuild();
				return;
			}
			if (matchesKey(data, Key.down)) {
				settingsIndex = Math.min(Math.max(0, settingsRows().length - 1), settingsIndex + 1);
				rebuild();
				return;
			}
			if (matchesKey(data, Key.space)) {
				const kind = settingsRows()[settingsIndex]?.kind;
				if (kind === 'mode') settings?.cycleMode();
				else if (kind === 'maxPasses') settings?.cycleMaxPasses();
				else if (kind === 'blockingLevels') settings?.cycleBlockingLevels();
				// 「自定义审查指令」的切换 = 移除已设置的内容，属**状态变更**，归 `Space`；
				// `Enter` 只负责打开编辑器（预填当前内容）——两类动作分到两个键
				// （docs/ui/template-ui/tui-interaction-patterns.md §3.6【强制】）。
				else if (kind === 'instructions') settings?.toggleInstructions();
				rebuild();
				return;
			}
			if (matchesKey(data, Key.enter)) {
				if (settingsRows()[settingsIndex]?.kind !== 'instructions' || !settings) return;
				// Enter = 进入编辑：无论是否已设置都打开编辑器（外层预填当前内容）。
				pendingEdit = true;
			}
		},
		getView() {
			return view;
		},
		getPanelState() {
			return { mode, selected: view.selected, settingsIndex };
		},
		takePendingEdit() {
			if (!pendingEdit) return false;
			pendingEdit = false;
			return true;
		},
		refresh() {
			rebuild();
		},
	};
}

/**
 * 目标选择面板的**循环入口**：打开 → 用户选择/切开关 → 需要时重开，直到选中目标或取消。
 *
 * 导出是为了让 vitest 用伪 `ui.custom` 覆盖「循环外携带视图状态」这一层（§3.7 A）：
 * 组件级测试删掉 `if (panel) view = panel.getView()` 仍会全绿。
 */
export async function showTargetSelector(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	profile: ReviewProfile,
): Promise<ReviewTarget | null> {
	const smartDefault = await getSmartDefault(pi, profile);
	const smartDefaultIndex = targetPresetItems(profile).findIndex(
		(item) => item.value === smartDefault,
	);
	// 视图状态在循环**外**持有：改设置后重开面板必须回到原位置（§3.7 A）。
	let view: TargetSelectorView | undefined =
		smartDefaultIndex >= 0 ? { selected: smartDefaultIndex } : undefined;

	while (true) {
		const items = buildSelectorItems(profile);
		// 该方案不提供循环修复时，残留的循环模式一律按无效处理（不静默）。
		// **现读**而不是本轮开头拍快照：设置页在同一个面板里就地改状态（D5），
		// 拍下来的旧值会让「刚关掉循环」的人仍被告知去关，反之则漏掉拦截。
		const loopRequested = (): boolean =>
			getProfileSettings(profile.id).loopFixingMode !== 'off' && profile.supportsLoopFixing;

		/**
		 * 设置视图的实时快照：面板内切换后立刻生效，不必关掉重开。
		 *
		 * `readLoopPolicy()` 会读两层配置文件（不缓存），而本函数在**每次 `rebuild()`**
		 * （每次按键）都会被调到——所以这里只取一次、别在循环里重复调。
		 */
		const snapshot = (): SelectorSettingsSnapshot => {
			const policy = readLoopPolicy();
			const current = getProfileSettings(profile.id);
			return {
				supportsLoopFixing: profile.supportsLoopFixing,
				loopFixingMode: profile.supportsLoopFixing ? current.loopFixingMode : 'off',
				customInstructions: current.customInstructions,
				maxPasses: policy.maxPasses,
				maxPassesSource: policy.maxPassesSource,
				blockingLevels: policy.blockingLevels,
				blockingLevelsSource: policy.blockingLevelsSource,
			};
		};

		let panel: ReturnType<typeof createTargetSelectorComponent> | undefined;
		const result = await ctx.ui.custom<TargetPresetValue | null>((tui, theme, _kb, done) => {
			const component = createTargetSelectorComponent({
				items,
				title: `${profile.verb}目标`,
				initial: view,
				theme,
				// 设置页对**所有**方案提供：不支持循环的方案也要能改自定义审查指令。
				// 循环那三行由快照的 `supportsLoopFixing` 决定是否渲染。
				settings: {
					get: snapshot,
					cycleMode: () => {
						if (!profile.supportsLoopFixing) return;
						const next = nextLoopMode(getProfileSettings(profile.id).loopFixingMode);
						setProfileLoopFixingMode(pi, profile.id, next);
						ctx.ui.notify(`循环修复：${LOOP_FIXING_MODE_LABELS[next]}`, 'info');
					},
					cycleMaxPasses: () => {
						const policy = readLoopPolicy();
						const next = nextMaxPasses(policy.maxPasses);
						// 写盘目标是「该键被写在哪一层」，不是「生效值来自哪一层」：上层写了非法值时
						// 生效来源是 default，写用户级就会落在被遮挡的下层，改了却不变。
						if (!setMaxPasses(next, policy.maxPassesScope ?? 'user')) {
							ctx.ui.notify('轮次上限未更改（写入失败）', 'error');
						}
					},
					cycleBlockingLevels: () => {
						const policy = readLoopPolicy();
						const next = nextBlockingLevels(policy.blockingLevels);
						if (!setBlockingLevels(next, policy.blockingLevelsScope ?? 'user')) {
							ctx.ui.notify('收敛判定等级未更改（写入失败）', 'error');
						}
					},
					toggleInstructions: () => {
						if (getProfileSettings(profile.id).customInstructions) {
							setProfileCustomInstructions(pi, profile.id, undefined);
							ctx.ui.notify('自定义审查指令已移除', 'info');
						}
					},
				},
				helpLines: () =>
					REVIEW_COMMANDS.map((decl) =>
						decl.args
							? `${decl.name} ${decl.args} · ${decl.description}`
							: `${decl.name} · ${decl.description}`,
					),
				onSelect: (value) => done(value as TargetPresetValue),
				onCancel: () => done(null),
			});
			panel = component;
			return withReviewHelp<TargetPresetValue>(
				{
					render(width: number) {
						return component.render(width);
					},
					invalidate() {
						component.invalidate();
					},
					handleInput(data: string) {
						component.handleInput(data);
						tui.requestRender();
						// 编辑器是异步的：面板不能 await，故组件只置标记，外层补完后再刷新
						if (component.takePendingEdit()) {
							void (async () => {
								const before = getProfileSettings(profile.id).customInstructions;
								// `Enter` = 编辑：预填当前指令（否则「已设置」就只能删了重打，没路可改）。
								// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
								const text = await ctx.ui.editor(
									'输入自定义审查指令（适用于所有审查模式）：',
									before ?? '',
								);
								const plan = planInstructionsEdit(before, text);
								if (plan.kind === 'save') {
									setProfileCustomInstructions(pi, profile.id, plan.text);
									ctx.ui.notify('自定义审查指令已保存', 'info');
								} else if (plan.kind === 'remove') {
									// 编辑器里清空后确认 = 移除（与 `Space` 同一动作），不静默保留旧值
									setProfileCustomInstructions(pi, profile.id, undefined);
									ctx.ui.notify('自定义审查指令已移除', 'info');
								} else {
									ctx.ui.notify('自定义审查指令未更改', 'info');
								}
								// 行文案在 rebuild() 时烘进子组件：不重建就仍显示旧值
								component.refresh();
								tui.requestRender();
							})();
						}
					},
				},
				{
					ui: ctx.ui,
					theme,
					done,
					refresh: () => tui.requestRender(),
					rows: () => tui.terminal.rows,
				},
			);
		});

		// 无论这次是取消还是改设置，都先把光标位置收回，下一轮用它初始化。
		if (panel) view = panel.getView();

		if (!result) return null;

		switch (result) {
			case 'staged':
				return { type: 'staged' };
			case 'uncommitted':
				return { type: 'uncommitted' };
			case 'baseBranch': {
				const target = await showBranchSelector(pi, ctx);
				if (target) return target;
				break;
			}
			case 'commit': {
				// 只有**用户显式**开着循环才拦（他要的是循环，不能默默不循环）；只是默认值时放行，
				// 由外层统一降级为不循环并告知——否则开箱状态下这一档直接变成死胡同（ADR-0153 D4 修订）。
				if (loopRequested() && isLoopModeExplicit(profile.id)) {
					// 文案与命令入口同源（SINGLE_COMMIT_LOOP_*）：两处说同一句话，不各写一份
					ctx.ui.notify(`${SINGLE_COMMIT_LOOP_WHY}：${SINGLE_COMMIT_LOOP_HINT}`, 'error');
					break;
				}
				const target = await showCommitSelector(pi, ctx);
				if (target) return target;
				break;
			}
			case 'sinceCommit': {
				const target = await showCommitSelector(pi, ctx, 'since');
				if (target) return target;
				break;
			}
			case 'folder': {
				const target = await showFolderInput(pi, ctx);
				if (target) return target;
				break;
			}
			case 'pullRequest': {
				const target = await showPrInput(pi, ctx);
				if (target) return target;
				break;
			}
			default:
				return null;
		}
	}
}

async function getSmartDefault(
	pi: ExtensionAPI,
	_profile: ReviewProfile,
): Promise<'uncommitted' | 'baseBranch' | 'commit'> {
	if (await hasUncommittedChanges(pi)) return 'uncommitted';
	const currentBranch = await getCurrentBranch(pi);
	const defaultBranch = await getDefaultBranch(pi);
	if (currentBranch && currentBranch !== defaultBranch) return 'baseBranch';
	return 'commit';
}

async function showBranchSelector(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<ReviewTarget | null> {
	const branches = await getLocalBranches(pi);
	const currentBranch = await getCurrentBranch(pi);
	const defaultBranch = await getDefaultBranch(pi);

	const candidateBranches = currentBranch
		? branches.filter((b) => b !== currentBranch)
		: branches;

	if (candidateBranches.length === 0) {
		ctx.ui.notify(
			currentBranch ? `未找到其他分支（当前分支：${currentBranch}）` : '未找到分支',
			'error',
		);
		return null;
	}

	const sortedBranches = candidateBranches.sort((a, b) => {
		if (a === defaultBranch) return -1;
		if (b === defaultBranch) return 1;
		return a.localeCompare(b);
	});

	const items: SelectItem[] = sortedBranches.map((branch) => ({
		value: branch,
		label: branch,
		description: branch === defaultBranch ? '(default)' : '',
	}));

	// dialog-source: human 命令入口：/review 选择器组件提供者，仅人类主动调用（ADR-0161 B 类）
	const result = await ctx.ui.custom<string | null>((tui, theme, keybindings, done) => {
		const container = new Container();
		container.addChild(
			new TitleBar('review · 基准分支', (str) => theme.fg('accent', theme.bold(str))),
		);

		const searchInput = new Input();
		container.addChild(searchInput);
		container.addChild(new Spacer(1));

		const listContainer = new Container();
		container.addChild(listContainer);
		container.addChild(new Text(selectorHint(theme, '直接输入过滤'), 0, 0));
		container.addChild(new DynamicBorder((str) => theme.fg('accent', str)));

		let filteredItems = items;
		let selectList: SelectList | null = null;

		const updateList = () => {
			listContainer.clear();
			if (filteredItems.length === 0) {
				listContainer.addChild(new Text(theme.fg('warning', '  没有匹配的分支')));
				selectList = null;
				return;
			}
			selectList = new SelectList(filteredItems, Math.min(filteredItems.length, 10), {
				selectedPrefix: (text) => theme.fg('accent', text),
				selectedText: (text) => theme.fg('accent', text),
				description: (text) => theme.fg('muted', text),
				scrollInfo: (text) => theme.fg('dim', text),
				noMatch: (text) => theme.fg('warning', text),
			});
			selectList.onSelect = (item) => done(item.value);
			selectList.onCancel = () => done(null);
			listContainer.addChild(selectList);
		};

		const applyFilter = () => {
			const query = searchInput.getValue();
			filteredItems = query
				? fuzzyFilter(
						items,
						query,
						(item) => `${item.label} ${item.value} ${item.description ?? ''}`,
					)
				: items;
			updateList();
		};

		applyFilter();

		return withPluginHelp(
			{
				render(width: number) {
					return container.render(width);
				},
				invalidate() {
					container.invalidate();
				},
				handleInput(data: string) {
					if (
						keybindings.matches(data, 'tui.select.up') ||
						keybindings.matches(data, 'tui.select.down') ||
						keybindings.matches(data, 'tui.select.confirm') ||
						keybindings.matches(data, 'tui.select.cancel')
					) {
						if (selectList) {
							selectList.handleInput(data);
						} else if (keybindings.matches(data, 'tui.select.cancel')) {
							done(null);
						}
						tui.requestRender();
						return;
					}
					searchInput.handleInput(data);
					applyFilter();
					tui.requestRender();
				},
			},
			{
				commands: reviewCommands,
				title: 'review',
				input: true,
				inputHelpAvailable: f1HelpAvailable(keybindings),
				rows: () => tui.terminal.rows,
				refresh: () => tui.requestRender(),
				accent: (text: string) => theme.fg('accent', text),
				hintStyle: (text: string) => theme.fg('dim', text),
				ui: ctx.ui,
				close: () => done(null),
			},
		);
	});

	if (!result) return null;
	return { type: 'baseBranch', branch: result };
}

export type CommitItem = {
	sha: string;
	title: string;
	/** `MM-DD HH:mm`（本地时区，非当年带 `YYYY-`）。缺失时行内不显示时间（测试夹具、异常日期）。 */
	time?: string;
};

/** 提交选择器列表项：额外携带提交本体，供 `truncatePrimary` 重排版用。 */
type CommitSelectItem = SelectItem & { commit: CommitItem };

/**
 * 提交行排版：`<sha7> <备注>` 在左、时间 **贴行尾右对齐**，宽度不够只压缩备注。
 *
 * 时间必须留在行尾：备注一长就被挤掉的话，「这是哪条提交」的判断依据就没了，
 * 所以优先级是「时间 > 备注」，压缩对象只能是备注。
 *
 * `maxWidth` 是 `SelectList` 给出的可用列数（已扣掉选中前缀与安全边距）。
 */
export function formatCommitLabel(commit: CommitItem, maxWidth: number): string {
	const head = `${commit.sha.slice(0, 7)} `;
	const time = commit.time ?? '';
	if (!time) return truncateToWidth(`${head}${commit.title}`, maxWidth, '…');
	// 用实际宽度而非固定 11 列：`time` 是导出类型上的自由字段，非当年还带年份。
	// 按常量算 gap 会超出 `maxWidth`，随后被 `SelectList` 从**尾部**截掉——正是时间被吃掉的形态。
	const timeWidth = visibleWidth(time);
	const titleWidth = maxWidth - visibleWidth(head) - timeWidth - 1;
	// 极窄：宁可丢掉备注也不让时间被截断（优先级：时间 > 备注）。
	if (titleWidth < 1) return truncateToWidth(`${head}${time}`, maxWidth, '…');
	const title = truncateToWidth(commit.title, titleWidth, '…');
	const gap = ' '.repeat(
		Math.max(1, maxWidth - visibleWidth(head) - visibleWidth(title) - timeWidth),
	);
	return `${head}${title}${gap}${time}`;
}

/** 提交选择器的入口模式：选一条提交（`commit`）/ 选一个锚点提交（`sinceCommit`）。 */
export type CommitSelectorMode = 'single' | 'since';

/** 组件只依赖主题的这两个方法（便于 headless 测试注入假主题）。 */
type SelectorTheme = {
	fg(color: string, text: string): string;
	bold(text: string): string;
};

type SelectorKeybindings = {
	matches(data: string, action: string): boolean;
};

/** 每批加载的提交条数（触底加载用）。 */
export const COMMIT_SELECTOR_PAGE_SIZE = 20;

/**
 * 列表总条数上限。
 *
 * 不是 `git log` 的延迟限制（实测 601 条 0.01s），而是 `SelectList.render()` 的成本：
 * 它每帧对**全部**条目做一次 `getPrimaryColumnWidth()`（`reduce` + `visibleWidth`），
 * 实测 601 条 2.35ms / 2k 7.6ms / 10k 37ms / 50k 187ms。1000 条约 3–4ms/帧。
 *
 * @see docs/adr/0121-review-since-commit-target.md D5
 */
export const COMMIT_SELECTOR_MAX_ITEMS = 1000;

/**
 * 面板固定行数（铁律①）。
 *
 * 组成：标题 1 + 输入 1 + 空行 1 + 列表 10 + 滚动信息 1 + 说明 3 + 键位 3 + 底边框 1。
 * 两个 `Text` 各占 3 行是因为 pi-tui 的 `Text` 默认 `paddingY = 1`（上下各一空行）。
 * `SelectList` 的滚动信息行是**条件渲染**的（无滚动时少一行），空态更少——都在这里补齐，
 * 避免主视图高度在滚动/筛选时拖动。
 */
export const COMMIT_SELECTOR_ROWS = 21;

/** 本页说明行：行数恒定（铁律①），只有文案随入口模式变。 */
export function commitSelectorHint(mode: CommitSelectorMode): string {
	return mode === 'since' ? '审查此提交之后的全部变更（含未跟踪文件）' : '审查这一条提交的变更';
}

/**
 * 键位提示行：永远一行，到顶/到底/失败时换成**可执行指引**而不是加新行。
 *
 * 「更早的提交用对比基分支」是真实的兜底路径；这里不写「用输入框筛选」——筛选只作用于
 * 已加载的集合，说那句话是假的。
 *
 * `maxWidth`（可用列数，不含 `Text` 左右 padding）用来防折行：窄终端下先退回短句，
 * 再不够就截断加省略号。**不允许**交给 `Text` 自动折行——折出来的第二行会把固定行数
 * 预算顶破，而「行数恒定」的正因是怕面板高度拖动（铁律①）。
 */
export function commitSelectorKeyHint(
	state: 'more' | 'capped' | 'exhausted' | 'failed',
	opts: { maxItems?: number; maxWidth?: number } = {},
): string {
	const maxItems = opts.maxItems ?? COMMIT_SELECTOR_MAX_ITEMS;
	let full: string;
	let short: string;
	switch (state) {
		case 'capped':
			full = `Enter 选中 · Esc 取消 · 已到 ${maxItems} 条，更早请用「对比基分支」`;
			short = `已到 ${maxItems} 条 · 用「对比基分支」`;
			break;
		case 'exhausted':
			full = 'Enter 选中 · Esc 取消 · 已到最早的提交';
			short = '已到最早的提交';
			break;
		case 'failed':
			full = 'Enter 选中 · Esc 取消 · 读取更早提交失败，按 ↓ 重试';
			short = '读取失败 · 按 ↓ 重试';
			break;
		default:
			full = 'Enter 选中 • Esc 取消 · 输入筛选';
			short = 'Enter 选中 • Esc 取消';
	}
	const maxWidth = opts.maxWidth;
	if (maxWidth === undefined || visibleWidth(full) <= maxWidth) return full;
	if (visibleWidth(short) <= maxWidth) return short;
	return truncateToWidth(short, maxWidth, '…');
}

/**
 * 提交选择器组件——从 `ctx.ui.custom` 工厂闭包里抽出来，使「入口模式」与触底加载
 * 可以被 headless 测试直接构造并渲染（ADR-0121 D5）。
 *
 * 契约：
 *   - 键位一律走 `keybindings.matches`，不比较原始字节；
 *   - `PgUp` / `PgDn` 保持 pi-tui 的页内移动语义，不挪作加载用；
 *   - 触底（已加载末项 + 按 ↓ + 筛选框为空）自动加载下一批；
 *   - 行数恒定：到顶/到底只换提示文案，不新增行。
 */
export function createCommitSelectorComponent(opts: {
	commits: CommitItem[];
	mode: CommitSelectorMode;
	theme: SelectorTheme;
	keybindings: SelectorKeybindings;
	onSelect: (item: CommitItem) => void;
	onCancel: () => void;
	/**
	 * 取更早的一批提交：空数组 = 已到最早的提交；`null` = **读取失败**（可重试）。
	 *
	 * 二者不可合并：把失败当「到底」会让一次 git 失败变成假结论并永久禁掉重试。
	 */
	loadMore?: () => Promise<CommitItem[] | null>;
	/**
	 * 重绘请求。组件有异步状态（`loadNext`），必须在拿到结果后自己请求一帧——
	 * 外层 `handleInput` 的那次 `requestRender()` 在 Promise 落地前就执行完了，
	 * 不补这一下，新加载的提交与提示行都不会出现在屏幕上（pi-tui 只在 requestRender
	 * 时渲染，没有周期性重绘）。约定同 `permission-gate/confirm-tree.ts`。
	 */
	requestRender?: () => void;
}): {
	render(width: number): string[];
	invalidate(): void;
	handleInput(data: string): void;
	/** 已加载的提交条数（测试与日志用）。 */
	loadedCount(): number;
} {
	const { mode, theme, keybindings, onSelect, onCancel, loadMore, requestRender } = opts;

	let allCommits: CommitItem[] = [...opts.commits];
	let exhausted = allCommits.length === 0;
	/** 最近一次触底加载失败（可重试，不改变已加载集合）。 */
	let loadFailed = false;
	let loading = false;

	const toItems = (commits: CommitItem[]): CommitSelectItem[] =>
		commits.map((commit) => ({
			value: commit.sha,
			// label 只用于筛选与 SelectList 的列宽估算；时间**不进** label——
			// `fuzzyFilter` 是逐字符子序列匹配，把 `11-23 14:05` 拼进来会让纯数字查询
			// 命中几乎所有行（`123` 在时间串里按序存在）。时间只由 truncatePrimary 渲染。
			label: `${commit.sha.slice(0, 7)} ${commit.title}`,
			description: '',
			commit,
		}));

	let items = toItems(allCommits);

	const container = new Container();
	container.addChild(
		new TitleBar(`review · ${mode === 'since' ? '锚点提交' : '选择提交'}`, (str) =>
			theme.fg('accent', theme.bold(str)),
		),
	);

	const searchInput = new Input();
	container.addChild(searchInput);
	container.addChild(new Spacer(1));

	const listContainer = new Container();
	container.addChild(listContainer);
	const modeHint = new Text(theme.fg('dim', commitSelectorHint(mode)));
	container.addChild(modeHint);
	const keyHint = new Text(theme.fg('dim', commitSelectorKeyHint('more')));
	container.addChild(keyHint);
	container.addChild(new DynamicBorder((str) => theme.fg('accent', str)));

	let filteredItems = items;
	let selectList: SelectList | null = null;
	let selectedIndex = 0;

	const hintState = (): 'more' | 'capped' | 'exhausted' | 'failed' => {
		if (exhausted) return 'exhausted';
		if (loadFailed) return 'failed';
		if (allCommits.length >= COMMIT_SELECTOR_MAX_ITEMS) return 'capped';
		return 'more';
	};

	/** 上一次渲染用的宽度；−1 = 还没渲染过。`Text` 折行后无法回退，只能提前按宽度选文案。 */
	let renderedWidth = -1;
	/** 已告警过的宽度。告警去重是必需的：渲染只发生在按键时，逐帧写会把日志刷成噪声。 */
	let warnedWidth = -1;

	/**
	 * 把两行固定文案按当前宽度重算成**单行**。
	 *
	 * 不可省：`Text` 会自动折行，宽终端上刚好一行的文案在窄终端会变成两行，
	 * 把固定行数预算顶破；而超预算时整行丢弃会静默吃掉折行后的尾段（包括
	 * 「请用对比基分支」这种唯一可执行指引）。
	 */
	const syncTexts = (width: number) => {
		// `Text` 默认 paddingX = 1（左右各一格）。
		const usable = Math.max(1, width - 2);
		modeHint.setText(theme.fg('dim', truncateToWidth(commitSelectorHint(mode), usable, '…')));
		keyHint.setText(theme.fg('dim', commitSelectorKeyHint(hintState(), { maxWidth: usable })));
	};

	const refreshKeyHint = () => {
		if (renderedWidth > 0) syncTexts(renderedWidth);
	};

	const updateList = (nextIndex?: number) => {
		listContainer.clear();
		selectedIndex = nextIndex ?? Math.max(0, Math.min(selectedIndex, filteredItems.length - 1));
		if (filteredItems.length === 0) {
			listContainer.addChild(new Text(theme.fg('warning', '  没有匹配的提交')));
			selectList = null;
			return;
		}
		selectList = new SelectList(
			filteredItems,
			Math.min(filteredItems.length, 10),
			{
				selectedPrefix: (text) => theme.fg('accent', text),
				selectedText: (text) => theme.fg('accent', text),
				description: (text) => theme.fg('muted', text),
				scrollInfo: (text) => theme.fg('dim', text),
				noMatch: (text) => theme.fg('warning', text),
			},
			{
				// 行内排版自己接管：`SelectList` 的默认截断是「从头截到尾」，
				// 会把贴行尾的时间一起吃掉；这里只压缩备注、时间右对齐。
				truncatePrimary: (ctx) =>
					formatCommitLabel((ctx.item as CommitSelectItem).commit, ctx.maxWidth),
			},
		);
		selectList.setSelectedIndex(selectedIndex);
		selectList.onSelectionChange = (item) => {
			const index = filteredItems.indexOf(item as CommitSelectItem);
			if (index >= 0) selectedIndex = index;
		};
		selectList.onSelect = (item) => {
			const commit = allCommits.find((c) => c.sha === item.value);
			if (commit) onSelect(commit);
		};
		selectList.onCancel = () => onCancel();
		listContainer.addChild(selectList);
	};

	const applyFilter = (nextIndex?: number) => {
		const query = searchInput.getValue();
		filteredItems = query
			? fuzzyFilter(
					items,
					query,
					(item) => `${item.label} ${item.value} ${item.description ?? ''}`,
				)
			: items;
		updateList(nextIndex);
	};

	/** 触底条件：无筛选（筛选只作用于已加载集合）、有可选列表、光标落在末项。 */
	const atLoadedEnd = (): boolean =>
		selectList !== null &&
		searchInput.getValue().length === 0 &&
		selectedIndex === filteredItems.length - 1;

	const canLoadMore = (): boolean =>
		Boolean(loadMore) &&
		!loading &&
		!exhausted &&
		allCommits.length < COMMIT_SELECTOR_MAX_ITEMS;

	const loadNext = async (): Promise<void> => {
		if (!canLoadMore() || !loadMore) return;
		loading = true;
		try {
			const more = await loadMore();
			if (more === null) {
				// 读取失败：**不**置 exhausted，保留可重试状态（提示行给出重试指引）。
				loadFailed = true;
			} else if (more.length === 0) {
				loadFailed = false;
				exhausted = true;
			} else {
				loadFailed = false;
				allCommits = [...allCommits, ...more];
				items = toItems(allCommits);
				// 用户按的是 ↓：加载完把光标前移一位，手感上是「继续往下走」。
				applyFilter(selectedIndex + 1);
			}
			refreshKeyHint();
		} finally {
			loading = false;
			// 异步落地后必须自己请求一帧，否则新列表/新提示行停在屏幕外。
			requestRender?.();
		}
	};

	refreshKeyHint();
	applyFilter(0);

	return {
		render(width: number) {
			if (width !== renderedWidth) {
				renderedWidth = width;
				// 必须先按新宽度把固定文案调成单行：`Text` 的折行不可逆，折出来就顶破行数预算。
				syncTexts(width);
			}
			// 复制后再改：pi-tui 1.6.0 起 render() 返回只读数组，Container 还会复用同一实例。
			const lines = [...container.render(width)];
			// 补在底边框之前，使固定行数与「边框贴底」同时成立。
			while (lines.length < COMMIT_SELECTOR_ROWS) lines.splice(lines.length - 1, 0, '');
			if (lines.length > COMMIT_SELECTOR_ROWS) {
				// 只回收空行（补位用的），**不动内容行**：整行丢弃会静默吃掉折行后的尾段，
				// 而尾段往往正是唯一的可执行指引（如「更早请用『对比基分支』」）。
				for (let i = lines.length - 2; i > 2 && lines.length > COMMIT_SELECTOR_ROWS; i--) {
					if (lines[i] === '') lines.splice(i, 1);
				}
				// 空行回收完仍超预算 = 某段固定文案在极窄宽度下折行了。留痕，不静默裁内容。
				// 同一宽度只报一次：布局回归是一次性的信号，不能按按键频率重复写入。
				if (lines.length > COMMIT_SELECTOR_ROWS && width !== warnedWidth) {
					warnedWidth = width;
					log.warn(
						'commit selector: 行数 %d 超出预算 %d（宽度 %d），文案未能压成单行',
						lines.length,
						COMMIT_SELECTOR_ROWS,
						width,
					);
				}
			}
			// 逐行兜底截断：子组件自己会截，但补位/回收空行后行宽不受控，
			// 超宽会触发 `Rendered line exceeds terminal width`（docs/ui/template-ui/AGENTS.md §4.3）。
			return lines.map((line) => truncateToWidth(line, width));
		},
		invalidate() {
			container.invalidate();
		},
		loadedCount() {
			return allCommits.length;
		},
		handleInput(data: string) {
			// 拦截条件只看「是否在已加载末项」+「有加载器」，`loading` 只用来决定**是否吞掉**
			// 这次按键：若把它算进可加载性，加载在途时再按 ↓ 会被委托给 SelectList，
			// 它在末项 wrap 回首项（D5 记录的既有语义）——快速连按两次 ↓ 就会把光标弹到顶部。
			if (
				keybindings.matches(data, 'tui.select.down') &&
				atLoadedEnd() &&
				Boolean(loadMore) &&
				(loading || canLoadMore())
			) {
				void loadNext().catch((err: unknown) => {
					log.warn(
						'commit selector: 加载更早的提交失败: %s',
						err instanceof Error ? err.message : String(err),
					);
					loadFailed = true;
					refreshKeyHint();
					requestRender?.();
				});
				return;
			}
			if (
				keybindings.matches(data, 'tui.select.up') ||
				keybindings.matches(data, 'tui.select.down') ||
				// 页内翻页必须转发：不转发会被下面的 `searchInput.handleInput` 当成文本吞掉，
				// 而 ADR-0121 D5 明确承诺 PgUp/PgDn 保持 pi-tui 的页内移动语义。
				keybindings.matches(data, 'tui.select.pageUp') ||
				keybindings.matches(data, 'tui.select.pageDown') ||
				keybindings.matches(data, 'tui.select.confirm') ||
				keybindings.matches(data, 'tui.select.cancel')
			) {
				if (selectList) {
					selectList.handleInput(data);
				} else if (keybindings.matches(data, 'tui.select.cancel')) {
					onCancel();
				}
				return;
			}
			searchInput.handleInput(data);
			applyFilter();
		},
	};
}

async function showCommitSelector(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	mode: CommitSelectorMode = 'single',
): Promise<ReviewTarget | null> {
	const commits = await getRecentCommits(pi, COMMIT_SELECTOR_PAGE_SIZE);
	if (commits === null) {
		// 读取失败与「仓库没有提交」是两件事，不能都报「未找到提交」。
		ctx.ui.notify('读取提交历史失败（git log 非零退出），请检查仓库状态后重试', 'error');
		return null;
	}
	if (commits.length === 0) {
		ctx.ui.notify('未找到提交', 'error');
		return null;
	}

	let loaded = commits.length;
	// dialog-source: human 命令入口：/review 选择器组件提供者，仅人类主动调用（ADR-0161 B 类）
	const result = await ctx.ui.custom<CommitItem | null>((tui, theme, keybindings, done) => {
		const component = createCommitSelectorComponent({
			commits,
			mode,
			theme,
			keybindings,
			onSelect: (item) => done(item),
			onCancel: () => done(null),
			requestRender: () => tui.requestRender(),
			// 触底加载：已加载条数即 `--skip`。
			// 上限由组件唯一持有（`canLoadMore()` 判 `allCommits.length < 上限`），这里不重复判——
			// 重复判的返回值得靠 `[]`/`null` 编造，而这两个值在组件里分别意味着「到底」与「失败」，
			// 用错就是确定性假结论。读取失败原样上传，由组件保留可重试状态。
			loadMore: async () => {
				const more = await getRecentCommits(pi, COMMIT_SELECTOR_PAGE_SIZE, loaded);
				if (more === null) return null;
				loaded += more.length;
				return more;
			},
		});
		return withPluginHelp(
			{
				render(width: number) {
					return component.render(width);
				},
				invalidate() {
					component.invalidate();
				},
				handleInput(data: string) {
					component.handleInput(data);
					tui.requestRender();
				},
			},
			{
				commands: reviewCommands,
				title: 'review',
				// 搜索框常驻：`?` 是过滤文字，帮助走 F1
				input: true,
				inputHelpAvailable: f1HelpAvailable(keybindings),
				rows: () => tui.terminal.rows,
				refresh: () => tui.requestRender(),
				accent: (text: string) => theme.fg('accent', text),
				hintStyle: (text: string) => theme.fg('dim', text),
				ui: ctx.ui,
				close: () => done(null),
			},
		);
	});

	if (!result) return null;
	return mode === 'since'
		? { type: 'sinceCommit', sha: result.sha, title: result.title }
		: { type: 'commit', sha: result.sha, title: result.title };
}
function parseReviewPaths(value: string): string[] {
	return value
		.split(/\s+/)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
}

async function showFolderInput(
	_pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<ReviewTarget | null> {
	// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
	const result = await ctx.ui.editor(
		'输入要审查的文件夹/文件路径（快照审查：直接读文件，不看差异；空格或换行分隔）：',
		'.',
	);
	if (!result?.trim()) return null;
	const paths = parseReviewPaths(result);
	if (paths.length === 0) return null;
	return { type: 'folder', paths };
}

async function showPrInput(pi: ExtensionAPI, ctx: ExtensionContext): Promise<ReviewTarget | null> {
	if (await hasPendingChanges(pi)) {
		ctx.ui.notify('无法检出 PR：你有未提交的变更，请先提交或暂存', 'error');
		return null;
	}

	// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
	const prRef = await ctx.ui.editor(
		'输入 PR 编号或 URL（会检出该 PR 分支，要求工作区干净；如 123 或 https://github.com/owner/repo/pull/123）：',
		'',
	);
	if (!prRef?.trim()) return null;

	const prNumber = parsePrReference(prRef);
	if (!prNumber) {
		ctx.ui.notify('无效的 PR 引用，请输入编号或 GitHub PR URL', 'error');
		return null;
	}

	ctx.ui.notify(`正在获取 PR #${prNumber} 信息...`, 'info');
	const prInfo = await getPrInfo(pi, prNumber);
	if (!prInfo) {
		ctx.ui.notify(`未找到 PR #${prNumber}，请确认 gh 已认证且 PR 存在`, 'error');
		return null;
	}

	if (await hasPendingChanges(pi)) {
		ctx.ui.notify('无法检出 PR：你有未提交的变更，请先提交或暂存', 'error');
		return null;
	}

	ctx.ui.notify(`正在检出 PR #${prNumber}...`, 'info');
	const checkoutResult = await checkoutPr(pi, prNumber);
	if (!checkoutResult.success) {
		ctx.ui.notify(`检出 PR 失败：${checkoutResult.error}`, 'error');
		return null;
	}

	ctx.ui.notify(`已检出 PR #${prNumber}（${prInfo.headBranch}）`, 'info');

	return {
		type: 'pullRequest',
		prNumber,
		baseBranch: prInfo.baseBranch,
		title: prInfo.title,
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 扩展入口
// ═══════════════════════════════════════════════════════════════════════════

export default function reviewExtension(pi: ExtensionAPI) {
	// 循环报告作为会话内 custom entry 渲染（不参与 LLM 上下文，ADR-0146 D1）
	registerLoopReportRenderer(pi);

	function applyAllState(ctx: ExtensionContext) {
		applyReviewSettings(ctx);
		applyReviewState(ctx);
	}

	pi.on('session_start', (_event, ctx) => applyAllState(ctx));
	pi.on('session_tree', (_event, ctx) => applyAllState(ctx));

	/**
	 * 一次审查启动的结果。三类必须分开：只有 `cancelled` 是用户意图（ADR-0147 D1「留人」），
	 * 抛异常 / 起点未定 / 状态残留都属基础设施故障，调用方要按 `infra-error` 处理
	 * （自动回主线并清状态），不能把它们记成用户中止。
	 */
	type ReviewStartResult = 'ok' | 'cancelled' | 'error';

	/** 打标任务序号：每次 executeReview 递增，旧的后台任务据此作废。 */
	let branchLabelTaskSeq = 0;

	/** 摘掉旧布局打在分叉点上的自身标签（ADR-0179 D2）；失败只告警不中断。 */
	function clearLegacyReviewLabel(
		ctx: ExtensionContext,
		entryId: string,
		profileId: string,
	): void {
		const existing = ctx.sessionManager.getLabel(entryId);
		const cleaned = stripLegacyReviewLabels(existing, profileId);
		if (cleaned === existing) return;
		try {
			pi.setLabel(entryId, cleaned);
			log.info(
				'Cleared legacy review label on fork point: label=%s kept=%s',
				String(existing),
				String(cleaned ?? '-'),
			);
		} catch (error) {
			log.warn('Clearing legacy review label failed: %s', String(error));
		}
	}

	/** 打标结果的日志口径（ADR-0179 D3：成功/超时/写入失败三种文案分开）。 */
	function logBranchLabelOutcome(outcome: LabelReviewBranchOutcome, label: string): void {
		if (outcome === 'labeled') log.info('Review branch labeled: label=%s', label);
		else if (outcome === 'timeout')
			log.warn('Review branch label skipped: branch did not grow in time (label=%s)', label);
		// 'set-label-failed' 的具体原因已由 labelReviewBranch 记录 warn，这里不重复。
	}

	/** 会话仍在 streaming 时的后台打标：不阻塞命令（ADR-0179 D1）。 */
	function scheduleBranchLabel(
		ctx: ExtensionContext,
		anchorId: string,
		profileId: string,
		label: string,
		getPromptNodeId: () => string | undefined,
	): void {
		const seq = branchLabelTaskSeq;
		log.info('Review branch label deferred: session busy (label=%s)', label);
		void (async () => {
			const outcome = await labelReviewBranch({
				label,
				// 作废判定必须放在取节点这一步：labelReviewBranch 一拿到 id 就立刻写标签，
				// 写在 await 之后的 seq 检查拦不住已经落盘的标签（旧标签会打到别的 user 消息上）。
				getPromptNodeId: () => (seq === branchLabelTaskSeq ? getPromptNodeId() : undefined),
				setLabel: (entryId, value) => pi.setLabel(entryId, value),
			});
			// 被新一轮 executeReview 取代则作废（陈旧任务此时已按超时返回，直接静默退出）。
			if (seq !== branchLabelTaskSeq) return;
			logBranchLabelOutcome(outcome, label);
			if (outcome === 'labeled') clearLegacyReviewLabel(ctx, anchorId, profileId);
		})();
	}

	async function executeReview(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		target: ReviewTarget,
		useFreshSession: boolean,
		options?: {
			includeLocalChanges?: boolean;
			extraInstruction?: string;
			/**
			 * 显式指定「返回目标」（循环修复专供，ADR-0136 D3）。
			 *
			 * 缺省 = 取当前 leaf（`main` 模式：修复推进主线，返回目标跟着走）。
			 * `branch` 模式主线叶子在循环期间不动，必须传循环起点，否则返回目标会变成旁支末端。
			 */
			originOverride?: string;
			/**
			 * 审查分支在 /tree 里的标签；缺省用 profile id（循环传入带轮次的标签）。
			 *
			 * 落点是**审查旁支的第一个节点**，不是分叉点（ADR-0179 D1）。
			 */
			label?: string;
		},
	): Promise<ReviewStartResult> {
		// originOverride 存在 = 循环自己在管返回目标，此时残留的 reviewOriginId 不是「另一轮审查」。
		if (reviewOriginId && !options?.originOverride) {
			log.warn('executeReview blocked: review already in progress');
			ctx.ui.notify('已在审查中，请先使用 /end-review 结束', 'warning');
			return 'error';
		}

		log.info(
			'Starting review: profile=%s, target=%s, freshSession=%s, options=%j',
			profile.id,
			target.type,
			useFreshSession,
			options,
		);
		log.debug('Review target details: %j', target);

		let reviewBranchAnchorId: string | undefined;
		if (useFreshSession) {
			let originId = options?.originOverride ?? ctx.sessionManager.getLeafId() ?? undefined;
			if (!originId) {
				pi.appendEntry(REVIEW_ANCHOR_TYPE, { createdAt: new Date().toISOString() });
				originId = ctx.sessionManager.getLeafId() ?? undefined;
			}
			if (!originId) {
				ctx.ui.notify('失败：无法确定审查起点', 'error');
				return 'error';
			}
			reviewOriginId = originId;
			activeProfileId = profile.id;

			const lockedOriginId = originId;

			const entries = ctx.sessionManager.getEntries();
			const firstUserMessage = entries.find(
				(e) => e.type === 'message' && e.message.role === 'user',
			);

			if (firstUserMessage) {
				const clearSuppress = suppressRewindTreeRestore(ctx);
				try {
					const result = await ctx.navigateTree(firstUserMessage.id, {
						summarize: false,
					});
					if (result.cancelled) {
						reviewOriginId = undefined;
						return 'cancelled';
					}
					// 分叉点上可能留着旧布局（ADR-0179 之前）写的自身标签，摘除放到下方新标签落位
					// 之后（D2）；超时/写入失败时不摘，旧标签原样保留（ADR-0179 后果）。
					reviewBranchAnchorId = firstUserMessage.id;
				} catch (error) {
					reviewOriginId = undefined;
					ctx.ui.notify(
						`启动评审失败：${error instanceof Error ? error.message : String(error)}`,
						'error',
					);
					return 'error';
				} finally {
					clearSuppress();
				}
				ctx.ui.setEditorText('');
			}

			reviewOriginId = lockedOriginId;
			setReviewWidget(ctx, true, profile);
			pi.appendEntry(REVIEW_STATE_TYPE, {
				active: true,
				originId: lockedOriginId,
				profileId: profile.id,
			});
		} else {
			reviewOriginId = undefined;
			activeProfileId = undefined;
		}

		const prompt = await buildReviewPrompt(pi, profile, target, {
			includeLocalChanges: options?.includeLocalChanges === true,
		});
		const hint = getUserFacingHint(profile, target);
		const projectGuidelines = profile.guidelinesFile
			? await loadProjectReviewGuidelines(ctx.cwd, profile.guidelinesFile)
			: null;

		let fullPrompt = composeFullPrompt(profile, prompt);

		const settings = getProfileSettings(profile.id);
		if (settings.customInstructions) {
			fullPrompt += `\n\nShared custom review instructions (applies to all reviews):\n\n${settings.customInstructions}`;
		}

		if (options?.extraInstruction?.trim()) {
			fullPrompt += `\n\nAdditional user-provided review instruction:\n\n${options.extraInstruction.trim()}`;
		}

		if (projectGuidelines) {
			fullPrompt += `\n\nThis project has additional instructions for code reviews:\n\n${projectGuidelines}`;
		}

		const modeHint = useFreshSession ? '（新分支）' : '';
		ctx.ui.notify(`开始${profile.verb}：${hint}${modeHint}`, 'info');
		log.info(
			'Review prompt sent: profile=%s, hint=%s, prompt_len=%d, guidelines=%s',
			profile.id,
			hint,
			fullPrompt.length,
			projectGuidelines ? 'yes' : 'no',
		);

		// executeReview 里有多处 await（读 git diff / 项目规范文件）。若期间用户又发起了
		// 一轮对话，这里就处于 streaming；不带 deliverAs 会 throw（见 AGENTS.md #6）。
		// 空闲时 followUp 与不传等价，故恒带 followUp。
		// 提示词节点判据：只看**新增的 user 消息**（appendFact 的 custom 条目也会推进 leaf，
		// 但它在 /tree 默认视图里是隐藏的，不能当标签落点，ADR-0179 D1）。
		const seenEntryIds = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));
		const getPromptNodeId = () =>
			findNewUserMessageId(ctx.sessionManager.getEntries(), seenEntryIds);
		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'review',
				channel: 'command',
				mode: ctx.mode,
				// 只放锚点，不复制提示全文（ADR-0107：detail 不复制正文）
				detail: { route: 'review-prompt', target: target.type, profile: profile.id },
			}),
		);
		pi.sendUserMessage(fullPrompt, { deliverAs: 'followUp' });
		if (reviewBranchAnchorId) {
			const label = options?.label ?? profile.id;
			branchLabelTaskSeq += 1;
			if (ctx.isIdle()) {
				// 空闲时提示词落盘是毫秒级，同步等（打完即返回）。
				const outcome = await labelReviewBranch({
					label,
					getPromptNodeId,
					setLabel: (entryId, value) => pi.setLabel(entryId, value),
				});
				logBranchLabelOutcome(outcome, label);
				if (outcome === 'labeled') {
					// 新标签落位后才摘旧布局留在分叉点的自身标签（ADR-0179 D2）。
					clearLegacyReviewLabel(ctx, reviewBranchAnchorId, profile.id);
				}
			} else {
				// streaming 时 followUp 消息排队不落盘，不能阻塞命令（ADR-0179 D1）。
				scheduleBranchLabel(ctx, reviewBranchAnchorId, profile.id, label, getPromptNodeId);
			}
		}
		return 'ok';
	}

	type ParsedReviewArgs = {
		target: ReviewTarget | { type: 'pr'; ref: string } | null;
		extraInstruction?: string;
		error?: string;
	};

	function tokenizeArgs(value: string): string[] {
		const tokens: string[] = [];
		let current = '';
		let quote: '"' | "'" | null = null;

		for (let i = 0; i < value.length; i++) {
			const char = value[i];
			if (quote) {
				if (char === '\\' && i + 1 < value.length) {
					current += value[i + 1];
					i += 1;
					continue;
				}
				if (char === quote) {
					quote = null;
					continue;
				}
				current += char;
				continue;
			}
			if (char === '"' || char === "'") {
				quote = char;
				continue;
			}
			if (/\s/.test(char)) {
				if (current.length > 0) {
					tokens.push(current);
					current = '';
				}
				continue;
			}
			current += char;
		}
		if (current.length > 0) tokens.push(current);
		return tokens;
	}

	function parseArgs(args: string | undefined): ParsedReviewArgs {
		if (!args?.trim()) return { target: null };

		const rawParts = tokenizeArgs(args.trim());
		const parts: string[] = [];
		let extraInstruction: string | undefined;

		for (let i = 0; i < rawParts.length; i++) {
			const part = rawParts[i];
			if (part === '--extra') {
				const next = rawParts[i + 1];
				if (!next) return { target: null, error: 'Missing value for --extra' };
				extraInstruction = next;
				i += 1;
				continue;
			}
			if (part.startsWith('--extra=')) {
				extraInstruction = part.slice('--extra='.length);
				continue;
			}
			parts.push(part);
		}

		if (parts.length === 0) return { target: null, extraInstruction };

		const subcommand = parts[0]?.toLowerCase();
		switch (subcommand) {
			case 'staged':
				return { target: { type: 'staged' }, extraInstruction };
			case 'uncommitted':
				return { target: { type: 'uncommitted' }, extraInstruction };
			case 'branch': {
				const branch = parts[1];
				if (!branch) return { target: null, extraInstruction };
				return { target: { type: 'baseBranch', branch }, extraInstruction };
			}
			case 'commit': {
				const sha = parts[1];
				if (!sha) return { target: null, extraInstruction };
				const title = parts.slice(2).join(' ') || undefined;
				return { target: { type: 'commit', sha, title }, extraInstruction };
			}
			case 'since': {
				const sha = parts[1];
				if (!sha) return { target: null, extraInstruction };
				const title = parts.slice(2).join(' ') || undefined;
				return { target: { type: 'sinceCommit', sha, title }, extraInstruction };
			}
			case 'folder': {
				const paths = parseReviewPaths(parts.slice(1).join(' '));
				if (paths.length === 0) return { target: null, extraInstruction };
				return { target: { type: 'folder', paths }, extraInstruction };
			}
			case 'pr': {
				const ref = parts[1];
				if (!ref) return { target: null, extraInstruction };
				return { target: { type: 'pr', ref }, extraInstruction };
			}
			default:
				return { target: null, extraInstruction };
		}
	}

	async function handlePrCheckout(
		ctx: ExtensionContext,
		ref: string,
	): Promise<ReviewTarget | null> {
		if (await hasPendingChanges(pi)) {
			ctx.ui.notify('无法检出 PR：你有未提交的变更，请先提交或暂存', 'error');
			return null;
		}
		const prNumber = parsePrReference(ref);
		if (!prNumber) {
			ctx.ui.notify('无效的 PR 引用，请输入编号或 GitHub PR URL', 'error');
			return null;
		}
		ctx.ui.notify(`正在获取 PR #${prNumber} 信息...`, 'info');
		const prInfo = await getPrInfo(pi, prNumber);
		if (!prInfo) {
			ctx.ui.notify(`未找到 PR #${prNumber}，请确认 gh 已认证且 PR 存在`, 'error');
			return null;
		}
		ctx.ui.notify(`正在检出 PR #${prNumber}...`, 'info');
		const checkoutResult = await checkoutPr(pi, prNumber);
		if (!checkoutResult.success) {
			ctx.ui.notify(`检出 PR 失败：${checkoutResult.error}`, 'error');
			return null;
		}
		ctx.ui.notify(`已检出 PR #${prNumber}（${prInfo.headBranch}）`, 'info');
		return {
			type: 'pullRequest',
			prNumber,
			baseBranch: prInfo.baseBranch,
			title: prInfo.title,
		};
	}

	async function runLoopFixingReview(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		target: ReviewTarget,
		mode: LoopFixingMode,
		extraInstruction?: string,
	): Promise<void> {
		if (reviewLoopInProgress) {
			log.warn('runLoopFixingReview blocked: already running');
			ctx.ui.notify('循环修复正在进行中', 'warning');
			return;
		}

		// `branch` 模式的返回目标在循环开始时定死：修复全过程都关在旁支里，主线叶子一直没动，
		// 若每轮重新取 leaf（`main` 模式的做法）就会把「返回目标」记成旁支末端，`/end-review`
		// 会把人送回旁支而不是主线。
		const loopOriginId =
			mode === 'branch' ? (ctx.sessionManager.getLeafId() ?? undefined) : undefined;
		// 取不到起点就没法把返回目标钉死；不能让它静默退化成 `main` 语义（那会让「分支修复」
		// 这个标签与实际落点相反），故 fail fast（ADR-0136 D3）。
		if (mode === 'branch' && !loopOriginId) {
			log.error('Loop fixing (branch mode) cannot start: session leaf is unknown');
			ctx.ui.notify('分支修复无法开始：无法确定会话起点', 'error');
			return;
		}

		// 轮次上限是策略层配置（项目级 > 用户级 > 默认，ADR-0146 D4），不是常量。
		const policy = readLoopPolicy();
		const maxPasses = policy.maxPasses;
		const blockingLevels = policy.blockingLevels;
		log.info(
			'Starting loop-fixing review: profile=%s, target=%s, mode=%s, max_iterations=%d (source=%s), blocking_levels=%s (source=%s)',
			profile.id,
			target.type,
			mode,
			maxPasses,
			policy.maxPassesSource,
			blockingLevels.join('/'),
			policy.blockingLevelsSource,
		);
		if (extraInstruction) log.debug('Extra instruction: %s', extraInstruction);

		// 循环的事实全部在这里累积，报告只读这里（ADR-0146 D2：数字不采信模型自述）。
		const passes: LoopPassRecord[] = [];
		const targetDegrades: string[] = [];
		const branchLabels: string[] = [];
		let remaining: string[] = [];
		let outcome: LoopOutcome | undefined;
		let failureDetail: string | undefined;
		let passNo = 0;
		let stage: '审查' | '修复' = '审查';

		/** 记录停止原因：第一次调用决定结局，后续不再覆盖 */
		const stop = (next: LoopOutcome, detail?: string): void => {
			if (outcome) return;
			outcome = next;
			failureDetail = detail;
		};

		reviewLoopInProgress = true;
		setReviewWidget(ctx, Boolean(reviewOriginId), profile);
		try {
			ctx.ui.notify(
				`循环${profile.verb}已启用（${LOOP_FIXING_MODE_LABELS[mode]}）：直至无阻塞发现项（生效等级 ${blockingLevels.join('/')}；上限 ${maxPasses} 轮）。`,
				'info',
			);

			for (let pass = 1; pass <= maxPasses; pass++) {
				passNo = pass;
				stage = '审查';
				setLoopStatus(ctx, profile, { pass, maxPasses, stage, blockingLevels });
				const reviewBaselineAssistantId = getLastAssistantSnapshot(ctx)?.id;
				// 有效目标可能因不可收敛而漂移（ADR-0106 D2/D4）：每轮都记一条，便于事后核对。
				const effectiveTarget = degradeLoopTarget(target, pass);
				if (effectiveTarget.type !== target.type) {
					targetDegrades.push(`pass ${pass}: ${target.type} → ${effectiveTarget.type}`);
				}
				log.info(
					'Loop pass %d effective target: %s (original=%s)',
					pass,
					effectiveTarget.type,
					target.type,
				);
				const branchLabel = `${profile.id} p${pass}`;
				branchLabels.push(branchLabel);
				const started = await executeReview(ctx, profile, effectiveTarget, true, {
					includeLocalChanges: true,
					extraInstruction,
					originOverride: loopOriginId,
					label: branchLabel,
				});
				if (started !== 'ok') {
					// 只有「导航被取消」是用户意图（ADR-0147 D1 留人）；其余（抛异常 / 起点未定 /
					// 状态残留）都是基础设施故障，必须回主线并清状态。
					if (started === 'cancelled') stop('aborted', '审查未能启动（导航已取消）');
					else stop('infra-error', '审查未能启动');
					return;
				}

				const reviewTurnStarted = await waitForLoopTurnToStart(
					ctx,
					reviewBaselineAssistantId,
				);
				if (!reviewTurnStarted) {
					stop('infra-error', '审查轮次未在超时时间内启动');
					return;
				}

				await ctx.waitForIdle();

				const reviewSnapshot = getLastAssistantSnapshot(ctx);
				if (!reviewSnapshot || reviewSnapshot.id === reviewBaselineAssistantId) {
					stop('infra-error', '读不到本轮审查结果');
					return;
				}

				if (reviewSnapshot.stopReason === 'aborted') {
					stop('aborted', '审查被中止');
					return;
				}
				if (reviewSnapshot.stopReason === 'error') {
					const reason = clipReason(reviewSnapshot.errorMessage);
					stop(
						'infra-error',
						reason ? `审查时模型服务报错：${reason}` : '审查时模型服务报错',
					);
					return;
				}
				if (reviewSnapshot.stopReason === 'length') {
					stop('infra-error', '审查输出被截断（length）');
					return;
				}

				const analysis = analyzeBlocking(reviewSnapshot.text, profile, { blockingLevels });
				passes.push({
					pass,
					blocking: analysis.blocking,
					counts: analysis.counts,
					basis: analysis.basis,
					blockingLines: analysis.blockingLines,
				});
				// 「剩余条目」优先引用 P0/P1 原文；靠 verdict 词阻塞时退回 P2/P3 行原文，
				// 否则报告会一边说「未收敛」一边说「剩余 0 条」（见 remainingLines）。
				remaining = remainingLines(analysis);

				if (!analysis.blocking) {
					stop('converged');
					log.info(
						'Loop fixing complete: no blocking findings remain after %d passes (basis=%s)',
						pass,
						analysis.basis,
					);
					return;
				}

				log.info(
					'Loop fixing pass %d: blocking findings found (%s, basis=%s), fix iteration starting',
					pass,
					blockingBreakdown(analysis.counts, blockingLevels),
					analysis.basis,
				);
				// 靠 verdict 词阻塞的那一轮没有 `[Pn]` 标签行，计数为 0——报「共 0 条」会与
				// 「发现阻塞项」自相矛盾，故改说判定依据；「生效等级无可引用条目」而不是
				// 「无可引用条目」：等级调窄时报告里可能有 P2/P3 行，只是它们不拦收敛，
				// 说成「模型没打标签」会把排查引到错方向（D10）。
				const tally = tallyBlocking(analysis.counts, blockingLevels, analysis.basis);
				ctx.ui.notify(
					tally.verdictOnly
						? `第 ${pass} 轮审查判定为阻塞（依据 verdict，生效等级无可引用的 [Pn] 条目），开始修复…`
						: `第 ${pass} 轮审查发现阻塞项（共 ${tally.blocked} 条：${tally.breakdown}），开始修复…`,
					'info',
				);

				stage = '修复';
				setLoopStatus(ctx, profile, {
					pass,
					maxPasses,
					stage,
					counts: analysis.counts,
					blockingLevels,
					basis: analysis.basis,
				});
				const fixBaselineAssistantId = getLastAssistantSnapshot(ctx)?.id;
				const originId = getActiveReviewOrigin(ctx);
				if (!originId) {
					stop('infra-error', '审查起点丢失，无法返回修复');
					return;
				}
				const handedOff = await handoffFindingsToFixPass(
					ctx,
					profile,
					originId,
					reviewSnapshot.text,
					mode,
				);
				if (handedOff === 'cancelled') {
					stop('aborted', '返回修复的导航被取消');
					return;
				}
				if (handedOff !== 'ok') {
					stop('infra-error', '返回修复失败');
					return;
				}

				const fixTurnStarted = await waitForLoopTurnToStart(ctx, fixBaselineAssistantId);
				if (!fixTurnStarted) {
					stop('infra-error', '修复轮次未在超时时间内启动');
					return;
				}

				await ctx.waitForIdle();

				const fixSnapshot = getLastAssistantSnapshot(ctx);
				if (!fixSnapshot || fixSnapshot.id === fixBaselineAssistantId) {
					stop('infra-error', '读不到本轮修复结果');
					return;
				}
				if (fixSnapshot.stopReason === 'aborted') {
					stop('aborted', '修复被中止');
					return;
				}
				if (fixSnapshot.stopReason === 'error') {
					const reason = clipReason(fixSnapshot.errorMessage);
					stop(
						'infra-error',
						reason ? `修复时模型服务报错：${reason}` : '修复时模型服务报错',
					);
					return;
				}
				if (fixSnapshot.stopReason === 'length') {
					stop('infra-error', '修复输出被截断（length）');
					return;
				}
			}

			// 跑到上限仍未收敛：第三态（ADR-0146 D7）。
			stop('not-converged');
			log.warn('Loop fixing hit safety limit: %d passes', maxPasses);
		} catch (error) {
			// 未预期异常（`executeReview` / `navigateTree` 抛出）只能在这里归类：
			// 不能与「用户中止」共用 outcome，否则一次崩溃在审计里被写成用户意图。
			// 记完就重新抛出——本层不是能安全恢复的边界。
			const reason = clipReason(error instanceof Error ? error.message : String(error));
			log.error('Loop fixing crashed: %s', reason ?? String(error));
			stop('infra-error', reason ? `循环内部异常：${reason}` : '循环内部异常');
			throw error;
		} finally {
			// 所有 return 路径都已 `stop(...)`；此处仍可能为空（异常从 `stop` 之前的
			// 极早期抛出），按基础设施故障记，**不得**回落到 `aborted`。
			const finalOutcome: LoopOutcome = outcome ?? 'infra-error';
			log.info(
				'Loop fixing review ended: profile=%s, target=%s, mode=%s, outcome=%s, passes=%d',
				profile.id,
				target.type,
				mode,
				finalOutcome,
				passes.length,
			);

			// 收敛与基础设施故障都把人送回主线（ADR-0147 D1）；中止与未收敛留人。
			// D2 的前置条件：**空闲且没有正在编辑的内容**才自动导航，否则降级为提示——
			// 用户正在输入时把他挪走会丢草稿，而 try 块内抛错时轮次也可能还没收尾。
			const originId = getActiveReviewOrigin(ctx);
			const landing = decideLoopLanding({
				outcome: finalOutcome,
				originId,
				hasDraft: () => ctx.hasUI && Boolean(ctx.ui.getEditorText().trim()),
				isIdle: () => ctx.isIdle(),
			});
			const shouldReturn = landing.shouldReturn;
			let notReturnedBecause = landing.notReturnedBecause;

			let returned = false;
			if (shouldReturn && originId && !notReturnedBecause) {
				const nav = await navigateBackWithoutModel(ctx, originId);
				returned = nav.ok;
				if (!nav.ok) notReturnedBecause = nav.cancelled ? 'nav-cancelled' : 'nav-failed';
			}
			if (shouldReturn && returned) clearReviewState(ctx);

			// 报告在所有退出路径产出（ADR-0146 D7）。放在导航之后：分支模式下它必须落在主线上。
			appendLoopReport(pi, {
				profileId: profile.id,
				mode,
				outcome: finalOutcome,
				passesUsed: passes.length,
				maxPasses,
				passes,
				remaining,
				targetDegrades,
				branchLabels,
				blockingLevels: [...blockingLevels],
				failureDetail,
			});

			ctx.ui.setStatus(REVIEW_STATUS_KEY, undefined);
			reviewLoopInProgress = false;
			setReviewWidget(ctx, Boolean(reviewOriginId), profile);

			// 出路提示必须覆盖「本该自动返回却没返回」的情况（有草稿 / 忙 / 导航失败），
			// 且要说出**真实原因**：把导航失败说成「检测到输入草稿」会把人引向错误的排查方向。
			// `onReviewBranch` 用导航前的 originId：它就是「审查状态当时还在不在」。
			const branchHint = returnedHint({
				returned,
				onReviewBranch: Boolean(originId),
				shouldReturn,
				notReturnedBecause,
			});
			const reportHint = '报告已记入会话（不进入上下文）。';

			switch (finalOutcome) {
				case 'converged':
					ctx.ui.notify(
						`循环修复完成：无阻塞问题（${passes.length}/${maxPasses} 轮）。${branchHint}${reportHint}`,
						'info',
					);
					break;
				case 'not-converged': {
					// 靠 verdict 词阻塞的那一轮没有标签行可引用——不能说「仍有 0 条」，
					// 那会让「未收敛」读成「没问题」；反之也不能把 P2/P3 原文叫「阻塞项」
					// （它们按 D3/D10 的定义恰好不阻塞），故统一说「未修复条目」。
					const rest =
						remaining.length > 0
							? `仍有 ${remaining.length} 条未修复条目`
							: '结论仍为阻塞（最后一轮没给出可引用的 [Pn] 条目）';
					ctx.ui.notify(
						`循环修复未收敛：跑满 ${maxPasses} 轮后${rest}。${branchHint}${reportHint}重跑 /review 可再来一轮。`,
						'warning',
					);
					break;
				}
				case 'infra-error':
					ctx.ui.notify(
						`循环修复失败（第 ${passNo} 轮${stage}）：${failureDetail ?? '未知原因'}。工作区改动已保留。${branchHint}${reportHint}`,
						'error',
					);
					break;
				case 'aborted':
					ctx.ui.notify(
						`循环修复已中止（第 ${passNo} 轮${stage}）。${branchHint}${reportHint}`,
						'warning',
					);
					break;
			}
		}
	}

	/**
	 * 「仅返回」必须自己声明不需要模型：模型服务挂着时，另外两个选项都会失败一次，
	 * 而用户此刻最需要的是**确定能出去**的那一条（ADR-0147 D3）。
	 */
	const END_REVIEW_LABELS = {
		returnOnly: '仅返回（不需要模型）',
		fix: '返回并修复发现项',
		summarize: '返回并总结',
	} as const;
	const END_REVIEW_OPTIONS = [
		END_REVIEW_LABELS.returnOnly,
		END_REVIEW_LABELS.fix,
		END_REVIEW_LABELS.summarize,
	] as const;
	type EndReviewActionResult = 'ok' | 'cancelled' | 'error';
	type EndReviewActionOptions = {
		showSummaryLoader?: boolean;
		notifySuccess?: boolean;
	};

	function getActiveReviewOrigin(ctx: ExtensionContext): string | undefined {
		if (reviewOriginId) return reviewOriginId;

		const state = getReviewState(ctx);
		if (state?.active && state.originId) {
			reviewOriginId = state.originId;
			if (state.profileId) activeProfileId = state.profileId;
			return reviewOriginId;
		}

		if (state?.active) {
			setReviewWidget(ctx, false, DEFAULT_PROFILE);
			pi.appendEntry(REVIEW_STATE_TYPE, { active: false });
			ctx.ui.notify(
				'Review state was missing origin info; cleared review status.',
				'warning',
			);
		}

		return undefined;
	}

	function clearReviewState(ctx: ExtensionContext) {
		setReviewWidget(ctx, false, DEFAULT_PROFILE);
		reviewOriginId = undefined;
		activeProfileId = undefined;
		pi.appendEntry(REVIEW_STATE_TYPE, { active: false });
	}

	function currentProfile(): ReviewProfile {
		return getProfile(activeProfileId ?? lastProfileId);
	}

	async function navigateWithSummary(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		originId: string,
		showLoader: boolean,
	): Promise<{ cancelled: boolean; error?: string } | null> {
		if (showLoader && ctx.hasUI) {
			// dialog-source: human 命令入口：/review 面板导航，仅人类主动调用（ADR-0161 B 类）
			return ctx.ui.custom<{ cancelled: boolean; error?: string } | null>(
				(tui, theme, _kb, done) => {
					const loader = new BorderedLoader(
						tui,
						theme,
						`正在返回并总结 ${profile.label} 分支…`,
					);
					// Esc 必须真的中止在途的分支总结（与 pi 内置 /tree 同款：`abortBranchSummary()`）。
					// 只 done(null) 的话 loader 关了、`navigateTree` 仍在后台跑完并切回主线：
					// 期间重试 /end-review 会撞 pi 的「Wait for the current … tree navigation」
					// 守卫；跑完后广播的 session_tree 又会因 REVIEW_STATE 写在审查旁支上而把
					// reviewOriginId 清掉 → `/end-review` 答「当前没有活跃的审查会话」，人回不去了。
					loader.onAbort = () => {
						ctx.abort();
						done(null);
					};

					// 总结导航同样会触发 pi-rewind 的 session_before_tree/session_tree：
					// 打开审查分支与返回原分支都不应触发 rewind 的文件回滚（与 ADR-0095
					// 一致，不依赖 rewind 端对 summarize 事件的内部豁免）。
					const clearSuppress = suppressRewindTreeRestore(ctx);
					ctx.navigateTree(originId, {
						summarize: true,
						customInstructions: profile.prompts.get('summary')!,
						replaceInstructions: true,
					})
						.then(done)
						.catch((err) =>
							done({
								cancelled: false,
								error: err instanceof Error ? err.message : String(err),
							}),
						)
						.finally(clearSuppress);

					return loader;
				},
			);
		}

		const clearSuppress = suppressRewindTreeRestore(ctx);
		try {
			return await ctx.navigateTree(originId, {
				summarize: true,
				customInstructions: profile.prompts.get('summary')!,
				replaceInstructions: true,
			});
		} catch (error) {
			return {
				cancelled: false,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			clearSuppress();
		}
	}

	/**
	 * 安排一轮修复：注入 fix 提示词（不需要模型总结）。
	 *
	 * `returnAndFix` 与它的降级路径共用：总结失败不代表用户要的「修复」也该作废，
	 * 而 fix 提示词本来就不依赖总结。
	 */
	function scheduleFixPass(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		action: EndReviewAction,
	): void {
		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'review',
				channel: 'command',
				mode: ctx.mode,
				detail: { route: 'review-fix-prompt', action, profile: profile.id },
			}),
		);
		pi.sendUserMessage(profile.prompts.get('fix')!, { deliverAs: 'followUp' });
	}

	async function executeEndReviewAction(
		ctx: ExtensionCommandContext,
		action: EndReviewAction,
		options: EndReviewActionOptions = {},
	): Promise<EndReviewActionResult> {
		const originId = getActiveReviewOrigin(ctx);
		if (!originId) {
			if (!getReviewState(ctx)?.active) {
				ctx.ui.notify('不在审查分支中（未使用新分支，或审查在当前会话中进行）', 'info');
			}
			return 'error';
		}

		const profile = currentProfile();
		const notifySuccess = options.notifySuccess ?? true;

		if (action === 'returnOnly') {
			const nav = await navigateBackWithoutModel(ctx, originId);
			if (!nav.ok) {
				ctx.ui.notify(
					nav.cancelled
						? '导航已取消，如需重试请再次输入 /end-review'
						: `返回失败：${nav.reason}`,
					nav.cancelled ? 'info' : 'error',
				);
				return nav.cancelled ? 'cancelled' : 'error';
			}

			clearReviewState(ctx);
			if (notifySuccess) {
				ctx.ui.notify(`${profile.verb}完成！已返回原位置。`, 'info');
			}
			return 'ok';
		}

		const summaryResult = await navigateWithSummary(
			ctx,
			profile,
			originId,
			options.showSummaryLoader ?? false,
		);
		if (summaryResult === null) {
			ctx.ui.notify('总结已取消，如需重试请再次输入 /end-review', 'info');
			return 'cancelled';
		}
		if (summaryResult.error) {
			// 总结失败不再把人留在分支上（ADR-0147 D3）：降级为免模型的「仅返回」，
			// 并说明发生了什么——故障本身已经够让人困惑了，不能再静默换个落点。
			log.warn(
				'/end-review summary failed, falling back to summarize:false: %s',
				summaryResult.error,
			);
			const nav = await navigateBackWithoutModel(ctx, originId);
			if (!nav.ok) {
				ctx.ui.notify(
					nav.cancelled
						? '总结失败且导航已取消，如需重试请再次输入 /end-review'
						: `总结失败且返回失败：${nav.reason}`,
					nav.cancelled ? 'info' : 'error',
				);
				return nav.cancelled ? 'cancelled' : 'error';
			}
			clearReviewState(ctx);
			const plan = summaryFailurePlan(action, summaryResult.error);
			// 修复任务不依赖总结：降级后仍要安排（计划由 `summaryFailurePlan()` 决定）。
			if (plan.scheduleFix) scheduleFixPass(ctx, profile, action);
			ctx.ui.notify(plan.notice, 'warning');
			return 'ok';
		}
		if (summaryResult.cancelled) {
			ctx.ui.notify('导航已取消，如需重试请再次输入 /end-review', 'info');
			return 'cancelled';
		}

		clearReviewState(ctx);

		if (action === 'returnAndSummarize') {
			if (!ctx.ui.getEditorText().trim()) {
				ctx.ui.setEditorText(`根据${profile.verb}发现项执行修复`);
			}
			if (notifySuccess) {
				ctx.ui.notify(`${profile.verb}完成！已返回并总结。`, 'info');
			}
			return 'ok';
		}

		scheduleFixPass(ctx, profile, action);
		if (notifySuccess) {
			ctx.ui.notify(`${profile.verb}完成！已返回并安排了后续修复任务。`, 'info');
		}
		return 'ok';
	}

	/**
	 * 循环修复的交接：把审查报告**原文**注入修复 pass，不走 pi 的分支总结。
	 *
	 * 为什么不用 `navigateTree(originId, { summarize: true })`（即 `executeEndReviewAction('returnAndFix')`）：
	 * pi 的分支总结是**单次 LLM 调用**，输出上限 = 模型 `maxTokens`，且与**会话思考级别共享**同一
	 * 预算（思考 token 与答案算在同一个 `max_tokens` 里）。本仓 profile 的 `## summary` 段又要求
	 * 「不要遗漏任何发现」，在长审查分支上必然撞满上限 → `stopReason: "length"` → pi 抛
	 * 「Branch summarization failed: generation hit the token cap and the summary is incomplete」
	 * → 整轮循环中止，白跑一整轮审查。
	 *
	 * 修复 pass 真正需要的只是**发现项**，而它已在审查 pass 的最后一条消息里。注入原文既保真
	 * （不经过有损复述），也不存在被输出上限截断的路径。
	 */
	async function handoffFindingsToFixPass(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		originId: string,
		reviewReport: string,
		mode: LoopFixingMode,
	): Promise<EndReviewActionResult> {
		// `main`：回到主分支再修（ADR-0136 D1）——主线是工作台账，每轮都留痕。
		// `branch`：不动，就地在本轮审查旁支里修——主线叶子全程不动，收尾才写一次总结（ADR-0136 D5）。
		if (mode === 'main') {
			const clearSuppress = suppressRewindTreeRestore(ctx);
			try {
				const result = await ctx.navigateTree(originId, { summarize: false });
				if (result.cancelled) {
					ctx.ui.notify('导航已取消，循环修复已停止', 'info');
					return 'cancelled';
				}
			} catch (error) {
				ctx.ui.notify(
					`返回失败：${error instanceof Error ? error.message : String(error)}`,
					'error',
				);
				return 'error';
			} finally {
				clearSuppress();
			}
			clearReviewState(ctx);
		}
		// `branch` 模式**不清**审查状态：停在中途时人在旁支上，状态清掉后 `/end-review` 会回答
		// 「没有活跃的审查会话」，用户就被留在旁支里无路可回（ADR-0136 D4）。

		const fixPrompt = profile.prompts.get('fix')!;
		const message = buildFixHandoffMessage(profile.verb, reviewReport, fixPrompt);

		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'review',
				channel: 'command',
				mode: ctx.mode,
				// 只放锚点与长度，不复制正文（ADR-0107）
				detail: {
					route: 'review-fix-handoff',
					profile: profile.id,
					loop_fixing_mode: mode,
					report_chars: reviewReport.length,
					message_chars: message.length,
				},
			}),
		);
		log.info(
			'Loop fix handoff: review report injected verbatim (mode=%s, report_chars=%d, message_chars=%d, summary_skipped=true)',
			mode,
			reviewReport.length,
			message.length,
		);
		pi.sendUserMessage(message, { deliverAs: 'followUp' });
		return 'ok';
	}

	/**
	 * `/review setting …`：设置的命令化入口（ADR-0146 D5）。
	 *
	 * 与面板里的设置页**共用**同一条写入路径（`setMaxPasses` / `setProfileLoopFixingMode`），
	 * 所以「命令改了、面板还显示旧的」这种分叉在结构上不存在。
	 */
	async function runReviewSetting(ctx: ExtensionCommandContext, tokens: string[]): Promise<void> {
		const parsed = parseSettingArgs(tokens);
		if (!parsed.ok) {
			ctx.ui.notify(
				`${parsed.error}\n用法：/review setting [max-passes <1–50> [--scope user|project] | blocking-levels <P0,P1,…> [--scope user|project] | mode <off|branch|main> | instructions <文本|--clear>]`,
				'error',
			);
			return;
		}

		const action = parsed.action;
		if (action.kind === 'mode') {
			const profile = getProfile(lastProfileId);
			if (!profile.supportsLoopFixing) {
				ctx.ui.notify(`${profile.label}不提供循环修复，模式未更改`, 'error');
				return;
			}
			setProfileLoopFixingMode(pi, profile.id, action.mode);
			ctx.ui.notify(
				`${profile.label}的循环修复：${LOOP_FIXING_MODE_LABELS[action.mode]}（仅本会话）`,
				'info',
			);
			return;
		}

		if (action.kind === 'max-passes') {
			if (!setMaxPasses(action.value, action.scope)) {
				ctx.ui.notify(`轮次上限未更改：${action.value} 不合法或写入失败`, 'error');
				return;
			}
			const policy = readLoopPolicy();
			ctx.ui.notify(
				`轮次上限已设为 ${policy.maxPasses}（来源 ${configSourceLabel(policy.maxPassesSource)}）`,
				'info',
			);
			return;
		}

		if (action.kind === 'blocking-levels') {
			// 解析阶段已按 config 层的同一份校验规范化过，此处只落盘
			if (!setBlockingLevels(action.levels, action.scope)) {
				ctx.ui.notify('收敛判定等级未更改（写入失败）', 'error');
				return;
			}
			const policy = readLoopPolicy();
			ctx.ui.notify(
				`收敛判定等级已设为 ${policy.blockingLevels.join('/')}（来源 ${configSourceLabel(policy.blockingLevelsSource)}）`,
				'info',
			);
			return;
		}

		if (action.kind === 'instructions') {
			// 与面板的 Enter 走同一套读写：自定义审查指令按方案、仅本会话（不落盘）。
			const profile = getProfile(lastProfileId);
			setProfileCustomInstructions(pi, profile.id, action.text);
			ctx.ui.notify(
				action.text
					? `${profile.label}的自定义审查指令已设置（仅本会话）`
					: `${profile.label}的自定义审查指令已清除`,
				'info',
			);
			return;
		}

		// show
		const profile = getProfile(lastProfileId);
		const policy = readLoopPolicy();
		const paths = loopPolicyPaths();
		const custom = getProfileSettings(profile.id).customInstructions;
		ctx.ui.notify(
			[
				'[review] 循环策略',
				// 「默认值」与「显式设置」必须可区分：它决定「审查某个提交」是拦还是降级（ADR-0153 D4 修订）
				`  模式：${LOOP_FIXING_MODE_LABELS[getProfileSettings(profile.id).loopFixingMode]}（本会话，方案 ${profile.id}${isLoopModeExplicit(profile.id) ? '，已显式设置' : '，默认值'}）`,
				`  轮次上限：${policy.maxPasses}（来源 ${configSourceLabel(policy.maxPassesSource)}）`,
				`  收敛判定等级：${policy.blockingLevels.join('/')}（来源 ${configSourceLabel(policy.blockingLevelsSource)}）`,
				`  自定义审查指令：${custom ? `${custom.length} 字（本会话，方案 ${profile.id}）` : '未设置'}`,
				`  用户级：${paths.userFile}`,
				`  项目级：${paths.projectFile}`,
				'  改：/review setting max-passes <1–50> [--scope user|project] · /review setting blocking-levels <P0,P1,…> [--scope user|project] · /review setting mode <off|branch|main> · /review setting instructions <文本|--clear>',
			].join('\n'),
			'info',
		);
	}

	async function runEndReview(ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI) {
			ctx.ui.notify('/end-review 需要交互模式', 'error');
			return;
		}
		if (reviewLoopInProgress) {
			ctx.ui.notify('循环修复正在运行，请等待完成', 'info');
			return;
		}
		if (endReviewInProgress) {
			ctx.ui.notify('/end-review 正在运行中', 'info');
			return;
		}
		if (!getActiveReviewOrigin(ctx)) {
			ctx.ui.notify('当前没有活跃的审查会话，无需执行 /end-review', 'info');
			return;
		}

		endReviewInProgress = true;
		try {
			const choice = await selectPanel(ctx, 'review · 结束审查', [...END_REVIEW_OPTIONS]);

			if (choice === undefined) {
				ctx.ui.notify('已取消。如需重试请再次输入 /end-review', 'info');
				return;
			}

			const action: EndReviewAction =
				choice === END_REVIEW_LABELS.fix
					? 'returnAndFix'
					: choice === END_REVIEW_LABELS.summarize
						? 'returnAndSummarize'
						: 'returnOnly';

			await executeEndReviewAction(ctx, action, {
				showSummaryLoader: true,
				notifySuccess: true,
			});
		} finally {
			endReviewInProgress = false;
		}
	}

	// Register /review
	pi.registerCommand('review', {
		description:
			'审查代码变更 / 分析测试覆盖 / 评审 ADR（PR、未提交、分支、提交、某提交之后或文件夹）',
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				// 非 TUI 没有面板：原因 + 与 `?` 同源的文本帮助合成一条（ADR-0139 D6）
				ctx.ui.notify(`审查需要交互模式\n\n${renderReviewHelpText()}`, 'error');
				return;
			}
			if (reviewLoopInProgress) {
				ctx.ui.notify('循环修复正在进行中', 'warning');
				return;
			}
			if (reviewOriginId) {
				ctx.ui.notify('已在审查中，请先使用 /end-review 结束', 'warning');
				return;
			}

			// 设置在 git 仓库之外也要能读（用户经常只是想确认当前上限）。
			const rawTokens = tokenizeArgs(args?.trim() ?? '');
			if (rawTokens[0]?.toLowerCase() === 'setting') {
				await runReviewSetting(ctx, rawTokens.slice(1));
				return;
			}

			const { code } = await pi.exec('git', ['rev-parse', '--git-dir']);
			if (code !== 0) {
				ctx.ui.notify('不是 git 仓库', 'error');
				return;
			}

			let target: ReviewTarget | null = null;
			let fromSelector = false;
			let extraInstruction: string | undefined;
			const parsed = parseArgs(args);
			if (parsed.error) {
				ctx.ui.notify(parsed.error, 'error');
				return;
			}
			extraInstruction = parsed.extraInstruction?.trim() || undefined;

			if (parsed.target) {
				if (parsed.target.type === 'pr') {
					target = await handlePrCheckout(ctx, parsed.target.ref);
					if (!target) ctx.ui.notify('PR 审查失败，返回审查菜单', 'warning');
				} else {
					target = parsed.target;
				}
			}

			if (!target) fromSelector = true;

			// 确定方案：直接带 target 用最近一次；无 target 先选方案
			let profile: ReviewProfile = getProfile(lastProfileId);
			if (fromSelector) {
				const chosen = await showProfileSelector(ctx);
				if (!chosen) {
					ctx.ui.notify('已取消审查', 'info');
					return;
				}
				profile = chosen;
			}
			lastProfileId = profile.id;
			persistReviewSettings(pi);

			while (true) {
				if (!target && fromSelector) {
					target = await showTargetSelector(pi, ctx, profile);
				}

				if (!target) {
					ctx.ui.notify(`已取消${profile.verb}`, 'info');
					return;
				}

				// 「某提交之后」只在提供循环修复的方案下有定义（ADR-0121 D6）：不循环的方案里
				// `## sinceCommit` 只是占位文案，放行等于把这段自述当审查指令发给模型。
				// 选择器里不出现在列表只是 UI 层，命令入口（`/review since`）必须在这里拦
				// ——它是唯一能绕开列表的路径。
				if (!isTargetSupportedByProfile(profile, target)) {
					log.info(
						'target %s 不适用于 profile=%s（supportsLoopFixing=false），已拒绝',
						target.type,
						profile.id,
					);
					ctx.ui.notify(
						`「某提交之后」不适用于${profile.label}，请换一个${profile.verb}目标`,
						'error',
					);
					if (fromSelector) {
						target = null;
						continue;
					}
					return;
				}

				const settings = getProfileSettings(profile.id);
				// 方案声明 supportsLoopFixing: false 时，会话里可能还残留循环模式
				// （旧版本写入，或该方案曾支持循环）。一律按无效处理，但必须留痕。
				if (settings.loopFixingMode !== 'off' && !profile.supportsLoopFixing) {
					log.info(
						'Ignoring stale loopFixingMode=%s for profile=%s (supportsLoopFixing=false)',
						settings.loopFixingMode,
						profile.id,
					);
				}
				let loopMode: LoopFixingMode = profile.supportsLoopFixing
					? settings.loopFixingMode
					: 'off';

				if (loopMode !== 'off' && !isLoopCompatibleTarget(target)) {
					// 单条提交审的是历史，修复落在工作区不改它 → 第二轮看到的内容与第一轮相同，循环无法收敛。
					if (isLoopModeExplicit(profile.id)) {
						ctx.ui.notify(
							`${SINGLE_COMMIT_LOOP_WHY}：${SINGLE_COMMIT_LOOP_HINT}`,
							'error',
						);
						if (fromSelector) {
							target = null;
							continue;
						}
						return;
					}
					// 默认值不是用户的选择：本次按不循环走，且**不改**设置（改选其他目标时它仍生效）
					log.info(
						'Loop mode %s degraded to off for target=%s（未显式设置，ADR-0153 D4 修订）',
						loopMode,
						target.type,
					);
					ctx.ui.notify(
						`${SINGLE_COMMIT_LOOP_WHY}，本次按不循环${profile.verb}；循环模式仍是「${LOOP_FIXING_MODE_LABELS[loopMode]}」，改选其他目标时继续生效`,
						'info',
					);
					loopMode = 'off';
				}

				if (loopMode !== 'off') {
					await runLoopFixingReview(ctx, profile, target, loopMode, extraInstruction);
					return;
				}

				const entries = ctx.sessionManager.getEntries();
				const messageCount = entries.filter((e) => e.type === 'message').length;

				let useFreshSession = messageCount === 0;
				if (messageCount > 0) {
					const choice = await selectPanel(ctx, 'review · 审查落点', [
						'新分支',
						'当前会话',
					]);
					if (choice === undefined) {
						if (fromSelector) {
							target = null;
							continue;
						}
						ctx.ui.notify(`已取消${profile.verb}`, 'info');
						return;
					}
					useFreshSession = choice === '新分支';
				}

				await executeReview(ctx, profile, target, useFreshSession, { extraInstruction });
				return;
			}
		},
	});

	// Register /end-review
	pi.registerCommand('end-review', {
		description: '完成审查并返回原位置',
		handler: async (_args, ctx) => {
			await runEndReview(ctx);
		},
	});
}
