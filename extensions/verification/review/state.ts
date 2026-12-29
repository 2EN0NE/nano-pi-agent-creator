import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { Text, visibleWidth } from '@earendil-works/pi-tui';
import { createLogger } from '@zenone/pi-logger';
import type { BlockingBasis, PriorityCounts } from './blocking.js';
import { DEFAULT_BLOCKING_LEVELS, repoRootFor, tallyBlocking } from './config.js';
import { resetCompactionTracking } from './compaction.js';
import { getCurrentBranch, getHeadSha } from './git.js';
import {
	DOC_REVIEW_OPTION_ID,
	getDefaultProfile,
	getProfile,
	getProfileMetas,
	type ReviewProfile,
} from './profiles.js';
import {
	REVIEW_LOOP_STATE_TYPE,
	evaluateRecoveryPoint,
	findLatestRecoveryEntry,
	parseReviewLoopRecoveryData,
	type RecoveryCheckResult,
	type ReviewLoopRecoveryData,
} from './recovery.js';
import { DEFAULT_LOOP_FIXING_MODE } from './settings.js';

const log = createLogger('review');

// ═══════════════════════════════════════════════════════════════════════════
// 状态（模块级：一次只允许一个活跃审查会话；设置按 profile 隔离）
// ═══════════════════════════════════════════════════════════════════════════

/** 模块级运行状态（壳与按需加载的执行模块共享同一实例） */
export const reviewState = {
	reviewOriginId: undefined as string | undefined,
	endReviewInProgress: false,
	reviewLoopInProgress: false,
	activeProfileId: undefined as string | undefined,
	/** 最近一次使用的 profile id（可能是文稿评审的选项值）；undefined = 回落默认方案 */
	lastProfileId: undefined as string | undefined,
	/** 最近一次使用的代码类方案 id（git 目标命令与恢复点校验专用） */
	lastCodeProfileId: undefined as string | undefined,
	trackedSessionId: undefined as string | undefined,
};

/** 最近一次使用的方案 id；未记录时惰性回落默认方案（启动期不读 config.json） */
export function getLastProfileId(): string {
	return reviewState.lastProfileId ?? getDefaultProfile().id;
}

export function setLastProfileId(id: string | undefined): void {
	reviewState.lastProfileId = id;
	if (id !== undefined && id !== DOC_REVIEW_OPTION_ID) {
		reviewState.lastCodeProfileId = id;
	}
}

/** 最近一次使用的代码类方案 id（文稿评审后仍路由到最近一次代码类方案；供 git 目标命令用） */
export function getLastCodeProfileId(): string {
	return (
		reviewState.lastCodeProfileId ??
		(reviewState.lastProfileId && reviewState.lastProfileId !== DOC_REVIEW_OPTION_ID
			? reviewState.lastProfileId
			: undefined) ??
		getDefaultProfile().id
	);
}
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

export function getProfileSettings(profileId: string): {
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
	/** 最近一次代码类方案（文稿评审不覆盖它；跨 /reload 保留 git 目标路由） */
	lastCodeProfileId?: string;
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
	return {
		lastProfileId: getLastProfileId(),
		...(reviewState.lastCodeProfileId !== undefined
			? { lastCodeProfileId: reviewState.lastCodeProfileId }
			: {}),
		profiles,
	};
}

export function persistReviewSettings(pi: ExtensionAPI) {
	const payload = buildSettingsPayload();
	const json = JSON.stringify(payload);
	if (json === lastPersistedSettingsJson) return;
	lastPersistedSettingsJson = json;
	pi.appendEntry(REVIEW_SETTINGS_TYPE, payload);
}

export function setProfileLoopFixingMode(
	pi: ExtensionAPI,
	profileId: string,
	mode: LoopFixingMode,
) {
	const cur = getProfileSettings(profileId);
	profileSettings.set(profileId, { ...cur, loopFixingMode: mode });
	explicitLoopModes.add(profileId);
	persistReviewSettings(pi);
}

export function setProfileCustomInstructions(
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

export const REVIEW_STATE_TYPE = 'review-session';
export const REVIEW_ANCHOR_TYPE = 'review-anchor';
export const REVIEW_SETTINGS_TYPE = 'review-settings';

// 合并前 test-analysis 扩展遗留的状态类型（ADR-0087）。仅用于识别并引导迁移，
// 不再新写入：新状态一律用 REVIEW_STATE_TYPE / REVIEW_SETTINGS_TYPE。
const LEGACY_ANALYSIS_STATE_TYPE = 'test-analysis-session';
const LEGACY_ANALYSIS_SETTINGS_TYPE = 'test-analysis-settings';

export type ReviewSessionState = {
	active: boolean;
	originId?: string;
	profileId?: string;
	/** 写入时的会话 id；旧条目缺省（视为当前会话，兼容 /reload） */
	sessionId?: string;
};

export type ReviewSettingsState = {
	lastProfileId?: string;
	/** 最近一次代码类方案；旧条目缺省（由 lastProfileId 推导） */
	lastCodeProfileId?: string;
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
export const STATUS_BAR_WIDTH_BUDGET = 60;
const STATUS_BAR_OTHER_ITEMS_RESERVE = 16;

/**
 * 状态栏项的 key（与 widget key `review` **故意不同名**）。
 *
 * widget-wrangler 面板按 key 列项并分别记录开关：两者同名时面板里会出现两行同名项，
 * 且读者无法判断哪一行管的是状态栏。状态栏文案仍以 `review:` 开头（给人看的前缀）——
 * key 只用于注册，两者不必一致。
 */
export const REVIEW_STATUS_KEY = 'review-loop';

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
export function setLoopStatus(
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

export function setReviewWidget(ctx: ExtensionContext, active: boolean, profile: ReviewProfile) {
	if (!ctx.hasUI) return;
	if (!active) {
		ctx.ui.setWidget('review', undefined);
		return;
	}

	const verb = profile.verb;
	ctx.ui.setWidget('review', (_tui, theme) => {
		const mode = getProfileSettings(profile.id).loopFixingMode;
		const modeLabel = mode === 'branch' ? '分支修复' : mode === 'main' ? '主线修复' : '';
		const message = reviewState.reviewLoopInProgress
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

export function getReviewState(ctx: ExtensionContext): ReviewSessionState | undefined {
	let state: ReviewSessionState | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === 'custom' && entry.customType === REVIEW_STATE_TYPE) {
			state = entry.data as ReviewSessionState | undefined;
		}
	}
	if (state) {
		const manager = ctx.sessionManager as { getSessionId?: () => string };
		const sessionId =
			typeof manager.getSessionId === 'function' ? manager.getSessionId() : undefined;
		// /fork、/clone 会把 active 状态原样复制到新会话；带旧 sessionId 的条目视为不存在。
		if (state.sessionId && sessionId && state.sessionId !== sessionId) return undefined;
		return state;
	}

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

export function applyReviewState(ctx: ExtensionContext) {
	const state = getReviewState(ctx);

	if (state?.active && state.originId) {
		reviewState.reviewOriginId = state.originId;
		if (state.profileId) {
			reviewState.activeProfileId = state.profileId;
			setLastProfileId(state.profileId);
		}
		setReviewWidget(ctx, true, getProfile(state.profileId));
		return;
	}

	reviewState.reviewOriginId = undefined;
	reviewState.activeProfileId = undefined;
	// main 模式回主线后当前分支看不到写在审查旁支上的 active 状态，但循环仍在跑：
	// 此时不能把「循环修复运行中」widget 一起清掉（文案由 reviewState.reviewLoopInProgress 决定）。
	if (reviewState.reviewLoopInProgress) {
		setReviewWidget(ctx, true, getProfile(getLastCodeProfileId()));
		return;
	}
	setReviewWidget(ctx, false, getDefaultProfile());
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

export function getReviewSettingsState(ctx: ExtensionContext): ReviewSettingsState | undefined {
	return getLatestReviewSettings(ctx.sessionManager.getEntries());
}

export function applyReviewSettings(ctx: ExtensionContext) {
	profileSettings.clear();
	explicitLoopModes.clear();
	const state = getReviewSettingsState(ctx);
	if (state?.lastProfileId) {
		setLastProfileId(state.lastProfileId);
	}
	if (state?.lastCodeProfileId) {
		reviewState.lastCodeProfileId = state.lastCodeProfileId;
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
// 会话恢复（轻量，壳与运行时共用）
// ═══════════════════════════════════════════════════════════════════════════

/** 兼容测试夹具里缺少 getSessionId 的最小 sessionManager mock；真实 pi 始终有该方法 */
export function currentSessionId(ctx: ExtensionContext): string {
	const manager = ctx.sessionManager as {
		getSessionId?: () => string;
	};
	return typeof manager.getSessionId === 'function' ? manager.getSessionId() : 'unknown-session';
}

export function resetSessionRuntimeIfChanged(ctx: ExtensionContext): void {
	const sessionId = currentSessionId(ctx);
	if (reviewState.trackedSessionId === sessionId) return;
	const previousSessionId = reviewState.trackedSessionId;
	reviewState.trackedSessionId = sessionId;
	reviewState.reviewLoopInProgress = false;
	reviewState.reviewOriginId = undefined;
	reviewState.activeProfileId = undefined;
	reviewState.endReviewInProgress = false;
	reviewState.lastProfileId = undefined;
	reviewState.lastCodeProfileId = undefined;
	resetCompactionTracking();
	// 首次绑定（启动 / reload 后的新实例）不是「切换会话」，不打误导性日志
	if (previousSessionId !== undefined) {
		log.info(
			'Session changed (%s -> %s): resetting review loop runtime state',
			previousSessionId,
			sessionId,
		);
	}
}

/** 当前分支最新一条可解析的恢复点（不看身份/终态；调用方按场景决定校验或作废） */
export function latestParsedRecoveryOnBranch(
	ctx: ExtensionContext,
): ReviewLoopRecoveryData | undefined {
	const entry = findLatestRecoveryEntry(ctx.sessionManager.getBranch());
	if (!entry) return undefined;
	return parseReviewLoopRecoveryData(entry.data) ?? undefined;
}

/** 仅用于放弃/作废：恢复点须属于当前会话且尚未终态 */
export function captureAbandonCandidate(ctx: ExtensionContext): ReviewLoopRecoveryData | undefined {
	const point = latestParsedRecoveryOnBranch(ctx);
	if (!point) return undefined;
	if (point.sessionId !== currentSessionId(ctx)) return undefined;
	if (point.status === 'finished') return undefined;
	return point;
}

export function abandonRecoveryPoint(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	point: ReviewLoopRecoveryData,
	via: string,
): boolean {
	const sessionId = currentSessionId(ctx);
	if (point.sessionId !== sessionId) {
		log.warn(
			'Recovery point abandon skipped (%s): session changed (%s -> %s)',
			via,
			point.sessionId,
			sessionId,
		);
		return false;
	}
	const finished: ReviewLoopRecoveryData = {
		...point,
		status: 'finished',
		finishReason: 'abandoned',
		savedAt: new Date().toISOString(),
		failureDetail: undefined,
	};
	pi.appendEntry(REVIEW_LOOP_STATE_TYPE, finished);
	log.info(
		'Review loop recovery point abandoned (%s): runId=%s status=%s pass=%d',
		via,
		point.runId,
		point.status,
		point.pass,
	);
	return true;
}

export async function evaluateCurrentRecovery(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<RecoveryCheckResult> {
	const entries = ctx.sessionManager.getBranch();
	// 没有候选条目就不起 git 子进程：session_start 与普通 /review 都会走到这里
	if (!findLatestRecoveryEntry(entries)) return { status: 'none' };
	const branch = await getCurrentBranch(pi);
	const headSha = await getHeadSha(pi);
	const manager = ctx.sessionManager as {
		getEntry?: (entryId: string) => unknown;
	};
	const result = evaluateRecoveryPoint(entries, {
		sessionId: currentSessionId(ctx),
		cwd: ctx.cwd,
		repoRoot: repoRootFor(ctx.cwd),
		lastProfileId: getLastCodeProfileId(),
		branch,
		headSha,
		entryExists: (entryId) => Boolean(manager.getEntry?.(entryId)),
		allEntries: ctx.sessionManager.getEntries(),
	});
	if (result.status !== 'ok') return result;
	// 恢复点引用的方案必须仍存在且支持循环修复；未知 id 不能静默回落到默认方案
	const profile = getProfileMetas().find((p) => p.id === result.point.profileId);
	if (!profile || !profile.supportsLoopFixing) {
		return {
			status: 'rejected',
			code: 'profile-mismatch',
			message: `恢复点引用的审查方案「${result.point.profileId}」不存在或已不支持循环修复；请重新 /review`,
		};
	}
	return result;
}

export async function maybeHintRecoveryOnSessionStart(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	reason: string | undefined,
): Promise<void> {
	if (reason !== 'startup' && reason !== 'reload' && reason !== 'resume') return;
	if (reviewState.reviewLoopInProgress) return;
	const result = await evaluateCurrentRecovery(pi, ctx);
	if (result.status !== 'ok') return;
	const point = result.point;
	const stageLabel = point.status === 'reviewing' ? '审查' : '修复';
	log.info(
		'Recovery point available on session_start (%s): runId=%s status=%s pass=%d maxPasses=%d',
		reason,
		point.runId,
		point.status,
		point.pass,
		point.maxPasses,
	);
	ctx.ui.notify(
		`检测到可恢复的审查循环（第 ${point.pass} 轮 · ${stageLabel}）；输入 /review resume 继续，或 /review <target> --fresh 放弃。`,
		'info',
	);
}

export function applyAllState(ctx: ExtensionContext): void {
	applyReviewSettings(ctx);
	applyReviewState(ctx);
}
