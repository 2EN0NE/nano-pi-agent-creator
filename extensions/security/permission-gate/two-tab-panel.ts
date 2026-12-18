/**
 * TwoTabPanel — scope × 维度两级分层面板（ADR-0091）
 *
 * 一级 tab（← / → 切换）：会话 / 项目 / 用户 / 历史 / 分析
 *   scope 三个 tab 内，二级 tab（Tab 切换）：命令 / 工具 / 目录
 *   每个 = 一个维度列表，选中条目 → 展开详情（master-detail）
 *   [历史][分析] 无二级 tab。
 *
 * 数据：展示层按层读取三层计数（getRuleCountsByLayer，同名 key 可出现在多层），
 * 判定层仍用保守合并的 getRuleCounts()。
 */

import {
	getKeybindings,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	stripTerminalSequences,
	Key,
} from '@earendil-works/pi-tui';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { showSelect } from '@zenone/pi-selector';
import { topBorder } from '@zenone/pi-tui-helpers';
import { getProjectKey } from './records.js';
import {
	describeSeparation,
	loadSeparationBaseline,
	type SeparationState,
} from './separation-report.js';
import {
	makeCommandKey,
	formatScope,
	formatScopeSource,
	parseScopeInput,
	scopeProvenance,
	saveModelEndorsementToUser,
	readProjectThreshold,
	saveModelThresholdToProject,
	type DangerTier,
	type PermissionGateConfig,
	type PatternEntry,
	type CommandEntry,
} from './config.js';
import {
	getRuleCountsByLayer,
	deleteRuleKey,
	deleteRuleKeyScoped,
	moveRuleKey,
} from './approval-store.js';
import {
	getManualStrategiesByLayer,
	moveManualStrategy,
	removeManualStrategy,
	removeManualStrategyScoped,
	listManualRules,
	updateManualRuleWidth,
	SCOPE_CN,
} from './manual-strategies.js';
import { listVetoRules, removeVetoRule, setVetoWidth, type VetoRule } from './veto-rules.js';
import {
	RULE_WIDTHS,
	WIDTH_CN,
	describeMatches,
	widthAllowed,
	type RuleWidth,
} from './rule-shape.js';
import { computeAnalytics, type AnalyticsMetrics, type ModelMetrics } from './analytics.js';
import { panelRows } from './panel-layout.js';
import {
	animateModelTakeover,
	modelTakeoverLabel,
	watchModelTakeover,
	withPluginHelp,
	type ModelTakeover,
} from '@zenone/pi-tui-helpers';
import {
	isDenyDecision,
	listAuditFiles,
	readAuditFile,
	type AuditEntry,
	type AuditDecision,
} from './audit-log.js';
import { abbrevProjectPath, readSessionCurrentName } from './origins.js';
import {
	COUNTDOWN_MAX,
	COUNTDOWN_MIN,
	DEFAULT_MODEL_ENDORSEMENT,
	clampCountdownSeconds,
	resolveApproveMode,
	resolveDenyMode,
	THRESHOLD_MAX,
	THRESHOLD_MIN,
	THRESHOLD_STEP,
	judgeCommandWithModel,
	resolveClassifier,
} from './model-endorsement.js';

const log = createLogger('permission-gate:panel');

/**
 * 替换字符串中的换行符为可见的 \n 表示，确保 TUI 单行渲染不被换行打断。
 */
function sanitizeInline(text: string): string {
	return text.replace(/\r\n/g, '\\n').replace(/\n/g, '\\n');
}

/** 危险等级短标签（T9：UI 分级展示，纯文本单宽） */
export function tierLabel(tier: DangerTier | undefined | null): string {
	if (!tier) return '';
	const short: Record<DangerTier, string> = {
		critical: 'crit',
		warning: 'warn',
		info: 'info',
	};
	return `[${short[tier]}]`;
}

// ============================================================================
// 展示数据类型
// ============================================================================

type LayerTabId = 'session' | 'project' | 'user' | 'rules' | 'history' | 'analytics' | 'settings';
type DimTabId = 'cmd' | 'tool' | 'dir';
type ScopeTabId = 'session' | 'project' | 'user';

/** 策略展示项（单层内，不再带 scope——scope 已是一级 tab） */
export interface StrategyDisplayItem {
	dimension: 'cmd' | 'tool' | 'dir';
	key: string;
	displayKey: string;
	count: number;
	threshold: number;
	isActive: boolean;
	/** 该策略首次出现的时间（从历史记录反查） */
	createdAt: string;
	/** 子命令原文（仅 cmd 维度有，从历史记录反查） */
	subCommand: string;
	/** 来源：手动创建（用户拍板） vs 算法沉淀（graduated 计数） */
	source: 'manual' | 'auto';
}

/** 单层内按维度分组的策略 */
export interface StrategyGroups {
	cmd: StrategyDisplayItem[];
	tool: StrategyDisplayItem[];
	dir: StrategyDisplayItem[];
}

type LayerStrategies = Record<ScopeTabId, StrategyGroups>;

/** 历史展示项 */
export interface HistoryDisplayItem {
	entry: AuditEntry;
	isPassed: boolean;
	summary: string;
}

const LAYER_TABS: Array<{ id: LayerTabId; label: string }> = [
	{ id: 'settings', label: '设置' },
	{ id: 'session', label: '会话' },
	{ id: 'project', label: '项目' },
	{ id: 'user', label: '用户' },
	{ id: 'rules', label: '规则' },
	{ id: 'history', label: '历史' },
	{ id: 'analytics', label: '分析' },
];

const DIM_TABS: Array<{ id: DimTabId; label: string }> = [
	{ id: 'cmd', label: '命令' },
	{ id: 'tool', label: '工具' },
	{ id: 'dir', label: '目录' },
];

const LAYER_LABEL: Record<LayerTabId, string> = {
	rules: '规则',
	session: '会话',
	project: '项目',
	user: '用户',
	history: '历史',
	analytics: '分析',
	settings: '设置',
};

/** 审计决策 → 中文说明（历史详情：被规则还是用户操作） */
const DECISION_LABEL: Record<AuditDecision, string> = {
	allow: '直接放行（未命中规则）',
	ask: '用户确认放行',
	auto: '规则自动放行',
	deny: '用户拒绝（拦截）',
	'blocked-no-ui': '无界面自动拦截',
	'deny-legacy': '拒绝（历史迁移，成因不可判定）',
	'allowed-unattended': '远端豁免自动放行',
};

/** 列表行用的短标签（控制在 7 列内，避免长决策名把列表列撑乱） */
const DECISION_SHORT: Record<AuditDecision, string> = {
	allow: 'allow',
	ask: 'ask',
	auto: 'auto',
	deny: 'deny',
	'blocked-no-ui': 'no-ui',
	'deny-legacy': 'legacy',
	'allowed-unattended': 'unatt',
};

/** 分析层固定 chrome 行数：顶边框(1) + 一级 tab(1) + scope tab(1) + 分隔线(2) + 时间窗口(1) + 底部提示(2) */
const ANALYTICS_CHROME_ROWS = 8;
/** 非 tui 环境（headless 测试）的终端行数回退值 */
const ANALYTICS_FALLBACK_ROWS = 24;
/**
 * 模型背书小节最多行数（指标行，不含标题）。
 *
 * 含「倒计时放行」在内最多 5 行，末行是「建议下调阈值」的提示；分析层不滚动，
 * 所以上限交给 `renderAnalytics` 的预算收敛来裁（放不下就逐行丢掉尾部），
 * 不在这里硬截断——否则高视口下末行永远渲染不到。
 *
 * 上限必须 ≥ 最坏情况行数（参与 / 倒计时 / 失败 / 不一致率 / 建议 = 5），
 * 少一行就会把最后的「建议」静默截掉（曾经 = 4，倒计时命中时建议行永不出现）。
 */
const ANALYTICS_MODEL_MAX_LINES = 5;

/**
 * 历史详情的中文说明：`deny` 需要看 `denyCause` 才知道是「人拒绝」还是「系统自动拒绝」，
 * `auto` 需要看 `reasons` 才知道是「规则自动放行」还是「判定模型背书放行」（ADR-0097）。
 *
 * 远端豁免模式自动拒绝（ADR-0068）与无界面拦截一样**不是用户意图**，不能显示成「用户拒绝」。
 */
function decisionLabel(
	entry: Pick<AuditEntry, 'decision' | 'denyCause' | 'reasons' | 'denyReason'>,
): string {
	if (entry.decision === 'deny' && entry.denyCause === 'unattended') {
		return '远端豁免自动拒绝';
	}
	// 模型自动拒绝 / 倒计时到期拒绝（ADR-0100 D4）同属非人工：显示成「用户拒绝（拦截）」
	// 会让历史 tab 的成因分布错位（倒计时拒绝的 reasons 里还有 countdown）。
	if (entry.decision === 'deny' && entry.denyCause === 'user') {
		const reason =
			entry.denyReason === 'unwanted'
				? '此刻不想跑'
				: entry.denyReason === 'mistake'
					? '跑错了'
					: entry.denyReason === 'danger'
						? '危险'
						: null;
		// 无原因（该字段引入前的历史行 / 外部通道拒绝）沿用旧文案，别让历史 tab 的口径漂移
		return reason ? `用户拒绝（${reason}）` : '用户拒绝（拦截）';
	}
	if (entry.decision === 'deny' && entry.denyCause === 'model') {
		return (entry.reasons ?? []).includes('countdown') ? '倒计时到期拒绝' : '判定模型拒绝';
	}
	// 背书放行也写 decision=auto，只说「规则自动放行」会让人以为存在一条并不存在的规则。
	if (entry.decision === 'auto' && (entry.reasons ?? []).includes('model')) {
		return '判定模型背书放行';
	}
	// 倒计时到期放行写 decision=ask + reasons 含 countdown（ADR-0098 D4）：按 enter 的是定时器不是人，
	// 显示成「确认放行」会把它记成人工确认。
	if (
		(entry.decision === 'ask' || entry.decision === 'auto') &&
		(entry.reasons ?? []).includes('countdown')
	) {
		return '倒计时到期放行';
	}
	return DECISION_LABEL[entry.decision];
}

// ============================================================================
// 数据构建
// ============================================================================

/**
 * 从单层 counts（Record<string, number>）构建按维度分组的策略。
 * entries 用于反查策略的首次创建时间和子命令原文。
 */
export function buildStrategyGroups(
	counts: Record<string, number>,
	thresholds: { sameCommand: number; sameTool: number; sameFolder: number },
	entries?: AuditEntry[],
): StrategyGroups {
	const groups: StrategyGroups = { cmd: [], tool: [], dir: [] };

	// 预计算 cmd key 的 stats（从 audit 子命令反查首次出现时间与原文）
	const keyStats: Record<string, { earliestTs: string; subCmd: string }> = {};
	if (entries) {
		for (const e of entries) {
			if (isDenyDecision(e.decision) || e.decision === 'allow') continue;
			for (const sub of e.subCommands ?? []) {
				const cmdKey = makeCommandKey(sub);
				if (!keyStats[cmdKey] || e.ts < keyStats[cmdKey].earliestTs) {
					keyStats[cmdKey] = { earliestTs: e.ts, subCmd: sub };
				}
			}
		}
	}

	for (const key of Object.keys(counts)) {
		const count = counts[key] ?? 0;
		const stats = keyStats[key];
		const ts = stats?.earliestTs ?? '';
		const subCmd = stats?.subCmd ?? '';

		if (key.startsWith('cmd:')) {
			groups.cmd.push({
				dimension: 'cmd',
				key,
				displayKey: key.slice(4),
				count,
				threshold: thresholds.sameCommand,
				isActive: count < thresholds.sameCommand,
				createdAt: ts,
				subCommand: subCmd,
				source: 'auto',
			});
		} else if (key.startsWith('tool:')) {
			groups.tool.push({
				dimension: 'tool',
				key,
				displayKey: key.slice(5),
				count,
				threshold: thresholds.sameTool,
				isActive: count < thresholds.sameTool,
				createdAt: ts,
				subCommand: '',
				source: 'auto',
			});
		} else if (key.startsWith('dir:')) {
			groups.dir.push({
				dimension: 'dir',
				key,
				displayKey: key.slice(4),
				count,
				threshold: thresholds.sameFolder,
				isActive: count < thresholds.sameFolder,
				createdAt: ts,
				subCommand: '',
				source: 'auto',
			});
		}
	}

	return groups;
}

// ============================================================================
// Theme 类型
// ============================================================================

/** 模型背书二级页的行序号（新增行只改这里，别再写裸数字取模） */
const MODEL_ROW_MODE = 0;
const MODEL_ROW_DENY = 1;
const MODEL_ROW_THRESHOLD = 2;
const MODEL_ROW_COUNTDOWN = 3;
const MODEL_ROW_MODEL = 4;
const MODEL_ROW_COUNT = 5;

export interface PanelTheme {
	fg: (c: string, t: string) => string;
	bold: (s: string) => string;
}

// ============================================================================
// TwoTabPanel 组件
// ============================================================================

export class TwoTabPanel {
	private tui_: { requestRender: () => void; terminal?: { rows?: number } };
	private theme_: PanelTheme;
	private onClose: () => void;
	private ctx: ExtensionCommandContext;
	private config: PermissionGateConfig;
	private onConfigChanged: () => void;
	private onOpenPromotion?: () => void;
	private readonly modelToken: () => string | null;
	private getPromotionSummary?: () => { pending: number; promoted: number };

	// 落地页跟随一级 tab 首项（当前为「设置」，改 LAYER_TABS 顺序即跟着变，不会脱钩）
	private activeLayer: LayerTabId = LAYER_TABS[0].id;
	private activeDim: DimTabId = 'cmd';
	private analyticsScope: ScopeTabId = 'session';
	/** 「规则」tab 的光标与展开态（ADR-0099 D9） */
	private rulesCursor = 0;
	private rulesExpanded = false;
	/**
	 * 规则 tab 的否决派生集缓存。
	 *
	 * 否决是审计派生的（读 365 天窗口全部分片 + 逐行重算形状），本机 1.5 万行约 38ms；
	 * 而 `handleRulesKey` 任何按键 + 每次渲染各算一遍 ⇒ 单键 80–150ms 且随历史线性增长。
	 * 面板聚焦期间不会有新拒绝落盘，只在面板自己修改（d / ←→）后失效重算。
	 */
	private vetoRulesCache: VetoRule[] | null = null;
	private strategies: LayerStrategies = emptyStrategies();
	private filter = '';
	private isFiltering = false;
	private selectedIndex = 0;
	private expanded = false;

	// 设置 tab 状态（ADR-0030）：光标（跨开关行 + 配置列表）与二级页
	private settingsCursor = 0;
	private settingsDetail = -1;
	private settingsSubCursor = 0;
	private patternOp = -1;
	/** 危险/权限命令清单操作页（-1=列表，0=编辑命令名，1=编辑备注，2=删除） */
	private commandOp = -1;
	/** 路径空间当前组：系统目录 / 敏感凭证 */
	private pathGroup: 'system' | 'credential' = 'system';
	/** 模型背书二级页：子光标（0 开关 / 1 阈值 / 2 模型） */
	private modelCursor = 0;
	/** 冒烟/开关进行中（阻止重入） */
	private modelBusy = false;
	/** 最近一次可用性/冒烟结果（人话；面板是同步渲染，异步结果回填到这里） */
	private modelStatus = '尚未检测（打开开关时会真实冲烟）';
	/** 状态色：success / warning / error / dim */
	private modelStatusTone: 'success' | 'warning' | 'error' | 'dim' = 'dim';
	/** 可用模型候选（provider/id），用于「多个可用时切换」 */
	private modelCandidates: string[] = [];
	/** 项目级已声明的阈值（优先于用户级）；undefined = 项目级未声明，面板只写用户级 */
	private projectThreshold: number | undefined;

	// ticket 05：分离度读数（阈值能不能自动的判据来源）
	private separation: SeparationState = loadSeparationBaseline();
	// T10：审计分析 Tab
	private analytics: AnalyticsMetrics = computeAnalytics([]);
	private daysWindow = 30;

	// UX3：历史/分析按来源范围（会话 ⊂ 项目 ⊂ 全部）
	// 当前面板打开的会话与项目（audit 溯源匹配基准）
	private currentSessionId = '';
	private currentCwd = '';
	/** 生效 scope 的来源层（ADR-0059：面板必须展示层次与遮蔽）；构造时算一次，改范围后重算 */
	private scopeOrigin = '';
	/** 历史二级 tab：会话/项目/用户（默认「用户」= 全部，含旧记录无 sessionId/projectPath 的「未知」行） */
	private historyScope: ScopeTabId = 'user';
	/** 历史窗口（decision !== 'allow'，ts 降序，懒加载：从最新分片倒序分批读入） */
	private historyWindow: AuditEntry[] = [];
	/** 待读分片队列（YYYY-MM-DD.jsonl 降序）；null = 未初始化 */
	private historyFileQueue: string[] | null = null;
	/** 已读到的历史总条数（供懒加载判断） */
	/** 会话名解析缓存（面板内按 sessionId 一次） */
	private sessionNameCache = new Map<string, string | undefined>();
	/** 默认展示窗口行数（懒加载首批） */
	private static readonly HISTORY_BATCH = 160;

	// 审计分片全量读入缓存（面板生命周期内不变：overlay 聚焦期间不会有新命令执行）。
	// 注意：仅策略反查/分析聚合使用；历史列表走 historyWindow 懒加载（UX3）。
	private auditEntriesCache: AuditEntry[] | null = null;

	private cachedWidth?: number;
	private cachedTerminalRows?: number;
	private cachedLines?: string[];

	constructor(opts: {
		tui: { requestRender: () => void; terminal?: { rows?: number } };
		theme: PanelTheme;
		onClose: () => void;
		ctx: ExtensionCommandContext;
		config: PermissionGateConfig;
		onConfigChanged: () => void;
		onOpenPromotion?: () => void;
		modelToken?: () => string | null;
		getPromotionSummary?: () => { pending: number; promoted: number };
	}) {
		this.tui_ = opts.tui;
		this.theme_ = opts.theme;
		this.onClose = opts.onClose;
		this.ctx = opts.ctx;
		this.config = opts.config;
		this.onConfigChanged = opts.onConfigChanged;
		this.onOpenPromotion = opts.onOpenPromotion;
		this.modelToken = opts.modelToken ?? (() => 'no-controller');
		this.getPromotionSummary = opts.getPromotionSummary;
		this.currentSessionId = opts.ctx.sessionManager?.getSessionId?.() ?? '';
		this.currentCwd = opts.ctx.cwd ?? '';
		this.scopeOrigin = formatScopeSource(
			scopeProvenance(this.currentCwd, this.currentSessionId),
		);
		// 历史窗口首批（懒加载起点：最新分片起）
		this.ensureHistoryWindow(TwoTabPanel.HISTORY_BATCH);
		this.refreshData();
	}

	/**
	 * 历史窗口懒加载（UX3）：从最新分片倒序读入，直到累计条数 >= minEntries 或分片读尽。
	 * 只追加更早记录（保持 ts 降序），已渲染区不变。
	 */
	private ensureHistoryWindow(minEntries: number): void {
		if (this.historyFileQueue === null) {
			this.historyFileQueue = listAuditFiles().sort().reverse();
		}
		const queue = this.historyFileQueue;
		while (this.historyWindow.length < minEntries && queue.length > 0) {
			const file = queue.shift()!;
			let rows: AuditEntry[];
			try {
				rows = readAuditFile(file);
			} catch {
				continue;
			}
			const kept = rows.filter((e) => e.decision !== 'allow');
			// 分片内时间升序 → 追加前反转，保持全局 ts 降序
			this.historyWindow.push(...kept.reverse());
		}
	}

	/** 全量读入审计分片一次并缓存（面板生命周期内复用）。 */
	private loadAuditEntries(): AuditEntry[] {
		if (this.auditEntriesCache === null) {
			const entries: AuditEntry[] = [];
			for (const f of listAuditFiles()) {
				entries.push(...readAuditFile(f));
			}
			this.auditEntriesCache = entries;
		}
		return this.auditEntriesCache;
	}

	private refreshData(): void {
		const projectKey = getProjectKey(this.ctx.cwd);
		const auditEntries = this.loadAuditEntries();
		const projectEntries = auditEntries.filter(
			(e) => e.projectKey === projectKey && e.decision !== 'allow',
		);

		// 历史列表走 historyWindow 懒加载（UX3），此处不再构建全量 history 数组
		this.invalidate();

		const byLayer = getRuleCountsByLayer();
		this.strategies = {
			session: buildStrategyGroups(
				byLayer.session,
				this.config.dynamicPolicy.thresholds,
				projectEntries,
			),
			project: buildStrategyGroups(
				byLayer.project,
				this.config.dynamicPolicy.thresholds,
				projectEntries,
			),
			user: buildStrategyGroups(
				byLayer.user,
				this.config.dynamicPolicy.thresholds,
				projectEntries,
			),
		};

		// 融合手动策略（ADR-0030）：手动策略是命令级，优先于同名 graduated 条目
		const manualByLayer = getManualStrategiesByLayer();
		for (const scope of ['session', 'project', 'user'] as ScopeTabId[]) {
			const manual = manualByLayer[scope];
			const cmdList = this.strategies[scope].cmd;
			for (const [key, entry] of Object.entries(manual)) {
				const item: StrategyDisplayItem = {
					dimension: 'cmd',
					key,
					displayKey: entry.command,
					count: 0,
					threshold: 0,
					isActive: true,
					createdAt: entry.createdAt,
					subCommand: entry.command,
					source: 'manual',
				};
				const existing = cmdList.findIndex((s) => s.key === key);
				if (existing >= 0) cmdList[existing] = item;
				else cmdList.push(item);
			}
		}

		// 按当前 scope 计算分析指标（复用已缓存的审计条目）。
		this.refreshAnalytics();
		this.refreshSeparation();
	}

	/**
	 * 来源范围审计（UX3，历史/分析共用）：
	 * session=本会话记录；project=当前项目（含历史会话；旧记录经 projectKey 匹配）；
	 * user=全部。均排除直接放行（allow）。
	 */
	private scopeAuditEntries(scope: ScopeTabId): AuditEntry[] {
		if (scope === 'session') {
			if (!this.currentSessionId) return [];
			return this.loadAuditEntries().filter(
				(e) =>
					e.decision !== 'allow' &&
					!!e.sessionId &&
					e.sessionId === this.currentSessionId,
			);
		}
		if (scope === 'project') {
			const key = getProjectKey(this.ctx.cwd);
			return this.loadAuditEntries().filter(
				(e) =>
					e.decision !== 'allow' &&
					((e.projectPath && e.projectPath === this.currentCwd) ||
						(!e.projectPath && !!e.projectKey && e.projectKey === key)),
			);
		}
		return this.loadAuditEntries().filter((e) => e.decision !== 'allow');
	}

	/** 从已缓存的审计日志聚合最近 daysWindow 天的指标（UX3：按来源范围过滤） */
	private refreshAnalytics(): void {
		const entries = this.scopeAuditEntries(this.analyticsScope);
		this.analytics = computeAnalytics(entries, this.daysWindow);
	}

	/** 重读落盘基线（ticket 05）：读数只在文件变化时变，所以跟着 scope/窗口切换一起刷新 */
	private refreshSeparation(): void {
		this.separation = loadSeparationBaseline();
	}

	private isScopeLayer(): boolean {
		return (
			this.activeLayer === 'session' ||
			this.activeLayer === 'project' ||
			this.activeLayer === 'user'
		);
	}

	private currentGroups(): StrategyGroups {
		return this.strategies[this.activeLayer as ScopeTabId];
	}

	private filteredDimList(): StrategyDisplayItem[] {
		const group = this.currentGroups();
		const dimList = group[this.activeDim];
		if (!this.filter) return dimList;
		const q = this.filter.toLowerCase();
		return dimList.filter(
			(s) => s.displayKey.toLowerCase().includes(q) || s.subCommand.toLowerCase().includes(q),
		);
	}

	/**
	 * 历史按来源范围筛（UX3）：会话 ⊂ 项目 ⊂ 全部。
	 * 旧记录（无 projectPath，如迁移自 approvals.json）只能通过 projectKey 落入「项目」，
	 * 无 sessionId 的不落入「会话」；两者都可在「用户」（全部）看到并标「未知」。
	 */
	private scopeHistoryEntries(): AuditEntry[] {
		if (this.historyScope === 'session') {
			if (!this.currentSessionId) return [];
			return this.historyWindow.filter(
				(e) => !!e.sessionId && e.sessionId === this.currentSessionId,
			);
		}
		if (this.historyScope === 'project') {
			const key = getProjectKey(this.ctx.cwd);
			return this.historyWindow.filter(
				(e) =>
					(e.projectPath && e.projectPath === this.currentCwd) ||
					(!e.projectPath && !!e.projectKey && e.projectKey === key),
			);
		}
		// user = 全部（含旧记录「未知」项目）
		return this.historyWindow;
	}

	private buildHistoryItem(e: AuditEntry): HistoryDisplayItem {
		const raw = e.originalCommand ?? e.command;
		const summary = raw.length > 80 ? raw.slice(0, 77) + '...' : raw;
		return { entry: e, isPassed: !isDenyDecision(e.decision), summary };
	}

	private filteredHistory(): HistoryDisplayItem[] {
		const base = this.scopeHistoryEntries();
		if (!this.filter) return base.map((e) => this.buildHistoryItem(e));
		const q = this.filter.toLowerCase();
		return base
			.filter((e) => {
				const raw = e.originalCommand ?? e.command;
				return (
					raw.toLowerCase().includes(q) ||
					e.tool.toLowerCase().includes(q) ||
					e.decision.toLowerCase().includes(q)
				);
			})
			.map((e) => this.buildHistoryItem(e));
	}

	private get currentList(): (StrategyDisplayItem | HistoryDisplayItem)[] {
		if (this.activeLayer === 'history') return this.filteredHistory();
		if (this.activeLayer === 'analytics') return [];
		return this.filteredDimList();
	}

	private cycleLayer(dir: 1 | -1): void {
		// 顺序以 LAYER_TABS 为唯一事实源：另行硬编码一份会漏掉新增 tab（规则 tab 曾因此 Tab 循环不到，
		// 整个功能在 UI 上不存在）。
		const order = LAYER_TABS.map((t) => t.id);
		const idx = order.indexOf(this.activeLayer);
		this.activeLayer = order[(idx + dir + order.length) % order.length];
		// 进入历史 tab 时确保初始窗口已加载（懒加载起点）
		if (this.activeLayer === 'history') {
			this.ensureHistoryWindow(TwoTabPanel.HISTORY_BATCH);
		}
		this.resetListState();
	}

	private cycleDim(dir: 1 | -1): void {
		const order: DimTabId[] = ['cmd', 'tool', 'dir'];
		const idx = order.indexOf(this.activeDim);
		this.activeDim = order[(idx + dir + order.length) % order.length];
		this.resetListState();
	}

	private cycleAnalyticsScope(dir: 1 | -1): void {
		const order: ScopeTabId[] = ['session', 'project', 'user'];
		const idx = order.indexOf(this.analyticsScope);
		this.analyticsScope = order[(idx + dir + order.length) % order.length];
		this.refreshAnalytics();
		this.refreshSeparation();
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 历史二级 tab 切换（会话/项目/用户，← →） */
	private cycleHistoryScope(dir: 1 | -1): void {
		const order: ScopeTabId[] = ['session', 'project', 'user'];
		const idx = order.indexOf(this.historyScope);
		this.historyScope = order[(idx + dir + order.length) % order.length];
		this.resetListState();
	}

	private cycleSecondary(dir: 1 | -1): void {
		if (this.isScopeLayer()) {
			this.cycleDim(dir);
		} else if (this.activeLayer === 'history') {
			this.cycleHistoryScope(dir);
		} else if (this.activeLayer === 'analytics') {
			this.cycleAnalyticsScope(dir);
		}
	}

	private cycleWindow(dir: 1 | -1): void {
		const windows = [7, 30, 90, 180];
		const idx = windows.indexOf(this.daysWindow);
		this.daysWindow = windows[(idx + dir + windows.length) % windows.length];
		this.refreshAnalytics();
		this.refreshSeparation();
		this.invalidate();
		this.tui_.requestRender();
	}

	private resetListState(): void {
		this.selectedIndex = 0;
		this.expanded = false;
		this.filter = '';
		this.isFiltering = false;
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 设置一级项总数 = 3 开关 + 配置列表 */
	private settingsTotalCount(): number {
		return 3 + this.settingsConfigItems().length;
	}

	/**
	 * 设置配置列表（开关行之后，cursor 从 3 起）。
	 * detail 为二级页编号：0 沉淀级别 / 1 拦截模式 / 2 阈值 / 3 危险命令 / 4 权限命令 / 5 路径空间 / 7 模型背书；
	 * -1 = 就地处理（范围输入）；6 = 就地动作（打开提升建议）。
	 */
	private settingsConfigItems(): Array<{
		label: string;
		value: string;
		detail: -1 | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
	}> {
		return [
			{
				label: '默认沉淀级别',
				value: LAYER_LABEL[this.config.defaultPersistenceScope as ScopeTabId],
				detail: 0,
			},
			{ label: '拦截模式', value: `${this.config.patterns.length} 个`, detail: 1 },
			{
				label: '阈值',
				value: `命令${this.config.dynamicPolicy.thresholds.sameCommand} 工具${this.config.dynamicPolicy.thresholds.sameTool} 目录${this.config.dynamicPolicy.thresholds.sameFolder}`,
				detail: 2,
			},
			{
				label: '范围',
				value: `${formatScope(this.config.dynamicPolicy.scope)}（来自${this.scopeOrigin}）`,
				detail: -1,
			},
			{ label: '危险命令清单', value: `${this.config.dangerCommands.length} 个`, detail: 3 },
			{
				label: '权限命令清单',
				value: `${this.config.permissionCommands.length} 个`,
				detail: 4,
			},
			{
				label: '路径空间',
				value: `系统${this.config.pathSurfaces.systemDirs.length} 凭证${this.config.pathSurfaces.credentialFiles.length}`,
				detail: 5,
			},
			// 模型背书（ADR-0097）：本行显示「开关 · 模型 · 阈值」，Enter 进二级页
			{ label: '模型背书', value: this.modelEndorsementSummary(), detail: 7 },
			// 提升建议入口（按钮行）：Enter 或 p 打开「选择器 → 确认卡片」
			{ label: '提升建议', value: this.promotionSummaryText(), detail: 6 },
		];
	}

	/** 设置层键位：开关切换 + 配置列表导航 + 二级页 */
	private handleSettingsInput(data: string): void {
		// 二级页：默认沉淀级别三选一
		if (this.settingsDetail === 0) {
			const scopes: ScopeTabId[] = ['session', 'project', 'user'];
			if (matchesKey(data, 'up')) {
				this.settingsSubCursor =
					(this.settingsSubCursor - 1 + scopes.length) % scopes.length;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'down')) {
				this.settingsSubCursor = (this.settingsSubCursor + 1) % scopes.length;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'enter')) {
				this.config.defaultPersistenceScope = scopes[this.settingsSubCursor];
				this.settingsDetail = -1;
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'escape')) {
				this.settingsDetail = -1;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			return;
		}

		// 二级页：阈值 ←→ 调整
		if (this.settingsDetail === 2) {
			const keys = ['sameCommand', 'sameTool', 'sameFolder'] as const;
			if (matchesKey(data, 'up')) {
				this.settingsSubCursor = (this.settingsSubCursor - 1 + keys.length) % keys.length;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'down')) {
				this.settingsSubCursor = (this.settingsSubCursor + 1) % keys.length;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
				const key = keys[this.settingsSubCursor];
				const delta = matchesKey(data, 'left') ? -1 : 1;
				// 0 = 永不自动放行（语义在 checkThreshold/hasGraduatedStrategy 中已支持），
				// UI 需可调达 0，否则该语义只能手改 config.json。
				this.config.dynamicPolicy.thresholds[key] = Math.max(
					0,
					this.config.dynamicPolicy.thresholds[key] + delta,
				);
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'enter') || matchesKey(data, 'escape')) {
				this.settingsDetail = -1;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			return;
		}

		// 二级页：模型背书（开关 / 阈值 / 模型）
		if (this.settingsDetail === 7) {
			this.handleModelEndorsementInput(data);
			return;
		}

		// 二级页：拦截模式（列表 + 操作页）
		if (this.settingsDetail === 1) {
			this.handlePatternsInput(data);
			return;
		}

		// 二级页：危险命令清单
		if (this.settingsDetail === 3) {
			this.handleCommandListInput(data, 'danger');
			return;
		}

		// 二级页：权限命令清单
		if (this.settingsDetail === 4) {
			this.handleCommandListInput(data, 'permission');
			return;
		}

		// 二级页：路径空间
		if (this.settingsDetail === 5) {
			this.handlePathSurfacesInput(data);
			return;
		}

		// 一级：↑↓ 导航（3 开关 + 配置列表）
		if (matchesKey(data, 'up')) {
			const total = this.settingsTotalCount();
			this.settingsCursor = (this.settingsCursor - 1 + total) % total;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'down')) {
			const total = this.settingsTotalCount();
			this.settingsCursor = (this.settingsCursor + 1) % total;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'enter')) {
			this.applySettingsSelection();
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		// esc 关闭面板（设置分支已 return，不落到全局 Esc）
		if (matchesKey(data, 'escape')) {
			this.onClose();
			return;
		}
	}

	/** 拦截模式二级页键位（列表 + 操作页） */
	private handlePatternsInput(data: string): void {
		const count = this.config.patterns.length;

		// 操作页：编辑正则 / 修改级别 / 删除
		if (this.patternOp >= 0) {
			const p = this.config.patterns[this.settingsSubCursor];
			if (matchesKey(data, 'up')) {
				this.patternOp = (this.patternOp - 1 + 4) % 4;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'down')) {
				this.patternOp = (this.patternOp + 1) % 4;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'enter')) {
				const op = this.patternOp;
				this.patternOp = -1;
				if (p) {
					if (op === 0) this.editPattern(p);
					else if (op === 1) this.editPatternNote(p);
					else if (op === 2) this.changePatternTier(p).catch(() => {});
					else this.deletePattern(p).catch(() => {});
				}
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'escape')) {
				this.patternOp = -1;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			return;
		}

		// 列表页
		if (matchesKey(data, 'up')) {
			if (count === 0) return;
			this.settingsSubCursor = (this.settingsSubCursor - 1 + count) % count;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'down')) {
			if (count === 0) return;
			this.settingsSubCursor = (this.settingsSubCursor + 1) % count;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'enter')) {
			if (count === 0) return;
			this.patternOp = 0;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (data === 'a') {
			this.addPattern();
			return;
		}
		if (data === 'x') {
			const p = this.config.patterns[this.settingsSubCursor];
			if (p) void this.deletePattern(p);
			return;
		}
		if (matchesKey(data, 'escape')) {
			this.settingsDetail = -1;
			this.patternOp = -1;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
	}

	/** 新增拦截模式：输入正则 + tier 三选一 */
	private addPattern(): void {
		void this.ctx.ui
			.input('正则模式', '')
			.then(async (v) => {
				if (v === undefined || !v.trim()) return;
				const pattern = v.trim();
				if (this.config.patterns.some((p) => p.pattern === pattern)) {
					this.ctx.ui.notify(`模式已存在：${pattern}`, 'error');
					return;
				}
				try {
					new RegExp(pattern);
				} catch {
					this.ctx.ui.notify(`无效的正则表达式：${pattern}`, 'error');
					return;
				}
				const tier = await this.pickTier();
				if (!tier) return;
				this.config.patterns.push({ pattern, tier });
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
			})
			.catch(() => {});
	}

	/** 编辑正则文本 */
	private editPattern(p: PatternEntry): void {
		void this.ctx.ui
			.input('正则模式', p.pattern)
			.then((v) => {
				if (v === undefined || !v.trim()) return;
				try {
					new RegExp(v.trim());
				} catch {
					this.ctx.ui.notify(`无效的正则表达式：${v.trim()}`, 'error');
					return;
				}
				p.pattern = v.trim();
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
			})
			.catch(() => {});
	}

	/** 修改级别（tier 三选一） */
	private async changePatternTier(p: PatternEntry): Promise<void> {
		const tier = await this.pickTier();
		if (!tier) return;
		p.tier = tier;
		this.onConfigChanged();
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 编辑备注（可选，解释为何危险） */
	private editPatternNote(p: PatternEntry): void {
		void this.ctx.ui
			.input('备注说明（可选，解释为何危险）', p.note ?? '')
			.then((v) => {
				if (v === undefined) return;
				if (v.trim()) p.note = v.trim();
				else delete p.note;
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
			})
			.catch(() => {});
	}

	/** 删除（确认） */
	private async deletePattern(p: PatternEntry): Promise<void> {
		// dialog-source: human 面板内二级询问：仅人类在 permission-gate 面板中触发（ADR-0161 B 类）
		const result = await showSelect<'yes'>(
			this.ctx,
			'删除模式？',
			[{ value: 'yes', label: '删除' }],
			{ detail: p.pattern, mode: 'danger' },
		);
		if (!result) return;
		const idx = this.config.patterns.indexOf(p);
		if (idx >= 0) this.config.patterns.splice(idx, 1);
		this.settingsSubCursor = Math.max(0, this.settingsSubCursor - 1);
		this.onConfigChanged();
		this.invalidate();
		this.tui_.requestRender();
	}

	/** tier 三选一 */
	private async pickTier(): Promise<DangerTier | null> {
		// dialog-source: human 面板内二级询问：仅人类在 permission-gate 面板中触发（ADR-0161 B 类）
		const result = await showSelect<DangerTier>(this.ctx, '选择级别', [
			{ value: 'critical', label: 'critical（危险）' },
			{ value: 'warning', label: 'warning（警告）' },
			{ value: 'info', label: 'info（提示）' },
		]);
		return result ? result.value : null;
	}

	/** 当前命令清单（危险 / 权限） */
	private commandList(kind: 'danger' | 'permission'): CommandEntry[] {
		return kind === 'danger' ? this.config.dangerCommands : this.config.permissionCommands;
	}

	/** 危险/权限命令清单二级页键位（列表 + 操作页） */
	private handleCommandListInput(data: string, kind: 'danger' | 'permission'): void {
		const list = this.commandList(kind);
		const count = list.length;

		// 操作页：编辑命令名 / 编辑备注 / 删除
		if (this.commandOp >= 0) {
			if (matchesKey(data, 'up')) {
				this.commandOp = (this.commandOp - 1 + 3) % 3;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'down')) {
				this.commandOp = (this.commandOp + 1) % 3;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'enter')) {
				const op = this.commandOp;
				this.commandOp = -1;
				const entry = list[this.settingsSubCursor];
				if (entry) {
					if (op === 0) this.editCommandName(kind, entry);
					else if (op === 1) this.editCommandNote(kind, entry);
					else this.deleteCommand(kind, entry).catch(() => {});
				}
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'escape')) {
				this.commandOp = -1;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			return;
		}

		// 列表页
		if (matchesKey(data, 'up')) {
			if (count === 0) return;
			this.settingsSubCursor = (this.settingsSubCursor - 1 + count) % count;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'down')) {
			if (count === 0) return;
			this.settingsSubCursor = (this.settingsSubCursor + 1) % count;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'enter')) {
			if (count === 0) return;
			this.commandOp = 0;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (data === 'a') {
			this.addCommand(kind);
			return;
		}
		if (data === 'x') {
			const entry = list[this.settingsSubCursor];
			if (entry) void this.deleteCommand(kind, entry);
			return;
		}
		if (matchesKey(data, 'escape')) {
			this.settingsDetail = -1;
			this.commandOp = -1;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
	}

	/** 路径空间二级页键位：←→ 切组 + 组内列表增删 */
	private handlePathSurfacesInput(data: string): void {
		const group =
			this.pathGroup === 'system'
				? this.config.pathSurfaces.systemDirs
				: this.config.pathSurfaces.credentialFiles;
		const count = group.length;

		if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
			this.pathGroup = this.pathGroup === 'system' ? 'credential' : 'system';
			this.settingsSubCursor = 0;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'up')) {
			if (count === 0) return;
			this.settingsSubCursor = (this.settingsSubCursor - 1 + count) % count;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'down')) {
			if (count === 0) return;
			this.settingsSubCursor = (this.settingsSubCursor + 1) % count;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (data === 'a') {
			this.addPath();
			return;
		}
		if (data === 'x') {
			const path = group[this.settingsSubCursor];
			if (path) void this.deletePath(path);
			return;
		}
		if (matchesKey(data, 'escape')) {
			this.settingsDetail = -1;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
	}

	/** 新增命令（危险/权限清单）：输入命令名 + 可选备注 */
	private addCommand(kind: 'danger' | 'permission'): void {
		void this.ctx.ui
			.input('命令名', '')
			.then(async (v) => {
				if (v === undefined || !v.trim()) return;
				const command = v.trim();
				const list = this.commandList(kind);
				if (list.some((e) => e.command === command)) {
					this.ctx.ui.notify(`命令已存在：${command}`, 'error');
					return;
				}
				// dialog-source: human 面板内备注输入：仅人类在面板里填写（ADR-0161 B 类）
				const note = await this.ctx.ui.input('备注说明（可选，解释为何危险）', '');
				const entry: CommandEntry = { command };
				if (note !== undefined && note.trim()) entry.note = note.trim();
				list.push(entry);
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
			})
			.catch(() => {});
	}

	/** 编辑命令名（危险/权限清单） */
	private editCommandName(kind: 'danger' | 'permission', entry: CommandEntry): void {
		void this.ctx.ui
			.input('命令名', entry.command)
			.then((v) => {
				if (v === undefined || !v.trim()) return;
				const command = v.trim();
				const list = this.commandList(kind);
				if (list.some((e) => e !== entry && e.command === command)) {
					this.ctx.ui.notify(`命令已存在：${command}`, 'error');
					return;
				}
				entry.command = command;
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
			})
			.catch(() => {});
	}

	/** 编辑备注（危险/权限清单） */
	private editCommandNote(_kind: 'danger' | 'permission', entry: CommandEntry): void {
		void this.ctx.ui
			.input('备注说明（可选，解释为何危险）', entry.note ?? '')
			.then((v) => {
				if (v === undefined) return;
				if (v.trim()) entry.note = v.trim();
				else delete entry.note;
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
			})
			.catch(() => {});
	}

	/** 删除命令（危险/权限清单） */
	private async deleteCommand(kind: 'danger' | 'permission', entry: CommandEntry): Promise<void> {
		// dialog-source: human 面板内二级询问：仅人类在 permission-gate 面板中触发（ADR-0161 B 类）
		const result = await showSelect<'yes'>(
			this.ctx,
			'删除命令？',
			[{ value: 'yes', label: '删除' }],
			{ detail: entry.command, mode: 'danger' },
		);
		if (!result) return;
		const list = this.commandList(kind);
		const idx = list.indexOf(entry);
		if (idx >= 0) list.splice(idx, 1);
		this.settingsSubCursor = Math.max(0, this.settingsSubCursor - 1);
		this.onConfigChanged();
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 新增路径（当前组） */
	private addPath(): void {
		void this.ctx.ui
			.input('路径', '')
			.then((v) => {
				if (v === undefined || !v.trim()) return;
				const path = v.trim();
				const group =
					this.pathGroup === 'system'
						? this.config.pathSurfaces.systemDirs
						: this.config.pathSurfaces.credentialFiles;
				if (group.includes(path)) {
					this.ctx.ui.notify(`路径已存在：${path}`, 'error');
					return;
				}
				group.push(path);
				this.onConfigChanged();
				this.invalidate();
				this.tui_.requestRender();
			})
			.catch(() => {});
	}

	/** 删除路径（当前组） */
	private async deletePath(path: string): Promise<void> {
		// dialog-source: human 面板内二级询问：仅人类在 permission-gate 面板中触发（ADR-0161 B 类）
		const result = await showSelect<'yes'>(
			this.ctx,
			'删除路径？',
			[{ value: 'yes', label: '删除' }],
			{ detail: path, mode: 'danger' },
		);
		if (!result) return;
		const group =
			this.pathGroup === 'system'
				? this.config.pathSurfaces.systemDirs
				: this.config.pathSurfaces.credentialFiles;
		const idx = group.indexOf(path);
		if (idx >= 0) group.splice(idx, 1);
		this.settingsSubCursor = Math.max(0, this.settingsSubCursor - 1);
		this.onConfigChanged();
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 提升建议行的右侧摘要（待处理 / 已提升条数）。 */
	private promotionSummaryText(): string {
		const s = this.getPromotionSummary?.();
		return s ? `待处理 ${s.pending} 条 / 已提升 ${s.promoted} 条` : '打开';
	}

	/** 一级设置项的 enter 处理（开关 toggle / 进入二级） */
	private applySettingsSelection(): void {
		// 开关行（cursor 0-2）
		if (this.settingsCursor === 0) {
			this.config.enabled = !this.config.enabled;
			this.onConfigChanged();
			return;
		}
		if (this.settingsCursor === 1) {
			this.config.dynamicPolicyEnabled = !this.config.dynamicPolicyEnabled;
			this.onConfigChanged();
			return;
		}
		if (this.settingsCursor === 2) {
			this.config.widget.show = !this.config.widget.show;
			this.onConfigChanged();
			return;
		}

		// 配置列表（cursor 3 起，数据表驱动）
		const item = this.settingsConfigItems()[this.settingsCursor - 3];
		if (!item) return;

		switch (item.detail) {
			case 0:
				this.settingsDetail = 0;
				this.settingsSubCursor = 0;
				break;
			case 1:
				this.settingsDetail = 1;
				this.settingsSubCursor = 0;
				this.patternOp = -1;
				break;
			case 2:
				this.settingsDetail = 2;
				this.settingsSubCursor = 0;
				break;
			case 3:
				this.settingsDetail = 3;
				this.settingsSubCursor = 0;
				this.commandOp = -1;
				break;
			case 4:
				this.settingsDetail = 4;
				this.settingsSubCursor = 0;
				this.commandOp = -1;
				break;
			case 5:
				this.settingsDetail = 5;
				this.settingsSubCursor = 0;
				this.pathGroup = 'system';
				break;
			case 7:
				this.settingsDetail = 7;
				this.modelCursor = 0;
				// 进页时读一次项目级阈值：它优先于用户级，调阈值必须知道要不要一并写它
				this.projectThreshold = readProjectThreshold(this.ctx.cwd);
				void this.refreshModelCandidates();
				break;
			case 6:
				// 就地动作：打开提升建议（一级选择器 → 二级确认卡片）
				void this.onOpenPromotion?.();
				break;
			case -1: {
				// 就地处理：范围输入（第 4 项）
				const idx = this.settingsCursor - 3;
				if (idx === 3) {
					// 编辑信任范围（多根，逗号分隔）。标题内带上当前值——
					// pi 的 ctx.ui.input 不渲染 placeholder，当前值只能放标题。
					const current = formatScope(this.config.dynamicPolicy.scope);
					void this.ctx.ui
						.input(
							`信任范围根目录（逗号分隔多个；当前：${current}；留空保持不变）`,
							current,
						)
						.then((v) => {
							if (v === undefined || !v.trim()) return; // 空 = 保留当前值
							// 预填值就是 formatScope 的输出（含「[仅本会话创建]」注解），
							// 必须回读剥离注解并恢复出处条件，否则编辑一次即丢条件、写入无效根。
							const roots = parseScopeInput(v, this.ctx.cwd);
							if (!roots) {
								this.ctx.ui.notify('范围根目录无法识别，已保留原值', 'error');
								return;
							}
							this.config.dynamicPolicy.scope = roots;
							this.onConfigChanged();
							// 保存后项目级已写入真实 scope → 来源层可能变化，重算展示
							this.scopeOrigin = formatScopeSource(
								scopeProvenance(this.currentCwd, this.currentSessionId),
							);
							this.invalidate();
							this.tui_.requestRender();
						})
						.catch(() => {});
				}
				break;
			}
		}
	}

	handleInput(data: string): void {
		// 「规则」tab 的键位优先（ADR-0099 D9）：只在本 tab 生效，其余键（Tab/Esc）继续走通用导航
		if (this.activeLayer === 'rules') {
			// 本文件用 matchesKey 归一（pi-tui 的键盘语义），不引另一套 parseKey
			const rulesKey = matchesKey(data, 'up')
				? 'up'
				: matchesKey(data, 'down')
					? 'down'
					: matchesKey(data, 'left')
						? 'left'
						: matchesKey(data, 'right')
							? 'right'
							: matchesKey(data, 'enter')
								? 'enter'
								: data;
			if (this.handleRulesKey(rulesKey)) return;
		}
		// Tab / Shift+Tab 切一级 tab（全局）：Tab 正向、Shift+Tab 反向。
		// 过滤输入态让位（票 11）：过滤态切层会留下不可见的过滤输入，先把按键交回过滤分支。
		if (!this.isFiltering) {
			if (matchesKey(data, 'shift+tab')) {
				this.cycleLayer(-1);
				return;
			}
			if (matchesKey(data, Key.tab) || data === '\t') {
				this.cycleLayer(1);
				return;
			}
		}

		// 设置层：开关行 + 配置列表（二级页 esc 返回一级；需在 ←→ 全局处理之前，
		// 否则阈值二级页的 ←→ 调整会被「切二级 tab」捕获）
		if (this.activeLayer === 'settings') {
			// p：直接打开提升建议（与设置列表里的「提升建议」行等价，便于发现）
			if (this.settingsDetail === -1 && data === 'p') {
				void this.onOpenPromotion?.();
				return;
			}
			this.handleSettingsInput(data);
			return;
		}

		// ← / → 切二级 tab（scope 层切维度；分析层切 scope；历史层忽略）
		if (matchesKey(data, Key.left)) {
			this.cycleSecondary(-1);
			return;
		}
		if (matchesKey(data, Key.right)) {
			this.cycleSecondary(1);
			return;
		}

		// 分析层：[ / ] 切时间窗口；其余键忽略（Esc 关闭）
		if (this.activeLayer === 'analytics') {
			if (data === '[') {
				this.cycleWindow(-1);
				return;
			}
			if (data === ']') {
				this.cycleWindow(1);
				return;
			}
			if (matchesKey(data, 'escape')) {
				this.onClose();
				return;
			}
			return;
		}

		// 过滤模式
		if (this.isFiltering) {
			if (matchesKey(data, 'escape')) {
				this.isFiltering = false;
				this.filter = '';
				this.selectedIndex = 0;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (matchesKey(data, 'backspace')) {
				this.filter = this.filter.slice(0, -1);
				this.selectedIndex = 0;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			if (data.length === 1 && data.charCodeAt(0) >= 32) {
				this.filter += data;
				this.selectedIndex = 0;
				this.invalidate();
				this.tui_.requestRender();
				return;
			}
			return;
		}

		// / 进入过滤（scope 层与 history 层；analytics 层已在上面 return）
		if (data === '/') {
			this.isFiltering = true;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}

		// Esc 关闭面板
		if (matchesKey(data, Key.escape)) {
			this.onClose();
			return;
		}

		// Enter 展开/收起详情（策略层与历史层）
		if (matchesKey(data, Key.enter)) {
			if (this.currentList.length === 0) return;
			this.expanded = !this.expanded;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}

		// 上下导航
		const list = this.currentList;
		const kb = getKeybindings();
		if (kb.matches(data, 'tui.select.up') || matchesKey(data, 'up')) {
			if (list.length === 0) return;
			this.selectedIndex =
				this.selectedIndex === 0 ? list.length - 1 : this.selectedIndex - 1;
			this.expanded = false;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (kb.matches(data, 'tui.select.down') || matchesKey(data, 'down')) {
			if (list.length === 0) return;
			// 历史懒加载：接近窗口尾部且仍有更早分片时，先加载一批（避免回绕丢失数据）
			if (this.activeLayer === 'history' && this.selectedIndex + 20 >= list.length) {
				const before = this.historyWindow.length;
				this.ensureHistoryWindow(list.length + TwoTabPanel.HISTORY_BATCH);
				if (this.historyWindow.length > before) {
					this.selectedIndex += 1;
					this.expanded = false;
					this.invalidate();
					this.tui_.requestRender();
					return;
				}
			}
			this.selectedIndex =
				this.selectedIndex === list.length - 1 ? 0 : this.selectedIndex + 1;
			this.expanded = false;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}

		// Ctrl+Shift+O 展开/收起
		if (matchesKey(data, 'ctrl+shift+o')) {
			this.expanded = !this.expanded;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}

		// m 调整层级（仅 scope 层）
		if (data === 'm' && this.isScopeLayer()) {
			const filtered = this.filteredDimList();
			if (this.selectedIndex < 0 || this.selectedIndex >= filtered.length) return;
			const item = filtered[this.selectedIndex];
			if (!item) return;
			void this.confirmMoveStrategy(item);
			return;
		}

		// x 删除策略（仅 scope 层）
		if (data === 'x' && this.isScopeLayer()) {
			const filtered = this.filteredDimList();
			if (this.selectedIndex < 0 || this.selectedIndex >= filtered.length) return;
			const item = filtered[this.selectedIndex];
			if (!item) return;
			void this.confirmAndDelete(item);
			return;
		}
	}

	private async confirmAndDelete(item: StrategyDisplayItem): Promise<void> {
		const layerLabel = LAYER_LABEL[this.activeLayer];
		// dialog-source: human 面板内二级询问：仅人类在 permission-gate 面板中触发（ADR-0161 B 类）
		const result = await showSelect<'layer' | 'all'>(
			this.ctx,
			'删除策略？',
			[
				{
					value: 'layer',
					label: '仅本层',
					description: `仅删除当前「${layerLabel}」层的该策略`,
				},
				{
					value: 'all',
					label: '所有层',
					description: '删除三层中同名的该策略',
				},
			],
			{ detail: item.displayKey, mode: 'danger' },
		);
		if (!result) return; // Esc 取消

		log.info(
			'Deleting strategy: scope=%s dim=%s key=%s displayKey=%s',
			this.activeLayer,
			item.dimension,
			item.key,
			item.displayKey,
		);

		if (result.value === 'all') {
			// 手动策略存于 manual-strategies.json，计数删除（deleteRuleKey）对其无效——
			// 需按来源分支，否则删除静默 no-op，规则继续以最高优先级自动放行。
			if (item.source === 'manual') {
				removeManualStrategy(item.key);
			} else {
				deleteRuleKey(item.key);
			}
		} else if (item.source === 'manual') {
			removeManualStrategyScoped(item.key, this.activeLayer as ScopeTabId);
		} else {
			deleteRuleKeyScoped(item.key, this.activeLayer as ScopeTabId);
		}

		this.refreshData();
		this.onConfigChanged();

		// 修正选中态越界
		const list = this.currentList;
		if (this.selectedIndex >= list.length) {
			this.selectedIndex = Math.max(0, list.length - 1);
		}
		this.expanded = false;
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 调整规则持久化层级（m 键）：计数/手动策略从当前层迁移到目标层 */
	private async confirmMoveStrategy(item: StrategyDisplayItem): Promise<void> {
		const currentLayer = this.activeLayer as ScopeTabId;
		const scopes: ScopeTabId[] = ['session', 'project', 'user'];
		// dialog-source: human 面板内二级询问：仅人类在 permission-gate 面板中触发（ADR-0161 B 类）
		const result = await showSelect<ScopeTabId>(
			this.ctx,
			'调整持久化层级',
			scopes.map((s) => ({
				value: s,
				label: LAYER_LABEL[s],
				description: s === currentLayer ? '当前层' : undefined,
			})),
			{ detail: item.displayKey },
		);
		if (!result) return; // Esc 取消
		const target = result.value;
		if (target === currentLayer) return;

		if (item.source === 'manual') {
			const moved = moveManualStrategy(item.key, currentLayer, target);
			if (!moved.ok) {
				// 失败/部分成功必须留痕（面板无结果页，日志是唯一可查的出口）
				log.warn(
					'Manual strategy move %s: key=%s %s → %s (%s)',
					moved.partial ? 'partially applied' : 'failed',
					item.key,
					currentLayer,
					target,
					moved.error ?? 'unknown',
				);
			}
		} else {
			moveRuleKey(item.key, currentLayer, target);
		}

		log.info(
			'Moving strategy: key=%s %s → %s (source=%s)',
			item.key,
			currentLayer,
			target,
			item.source,
		);

		this.refreshData();
		this.onConfigChanged();
		this.invalidate();
		this.tui_.requestRender();
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	/** 生效中的否决规则（缓存；面板自己的修改后必须调 `invalidateVetoRules`） */
	private getVetoRules(): VetoRule[] {
		if (!this.vetoRulesCache) {
			this.vetoRulesCache = listVetoRules({
				projectKey: getProjectKey(this.ctx.cwd),
				cwd: this.ctx.cwd,
			}).filter((r) => !r.removed);
		}
		return this.vetoRulesCache;
	}

	private invalidateVetoRules(): void {
		this.vetoRulesCache = null;
	}

	private cachedModelUnavailable?: boolean;

	private modelUnavailable(): boolean {
		return this.activeLayer === 'settings' && this.modelToken() === null;
	}

	refreshModelAvailability(): void {
		if (
			this.activeLayer !== 'settings' ||
			this.cachedModelUnavailable === this.modelUnavailable()
		)
			return;
		this.invalidate();
		this.tui_.requestRender();
	}

	render(width: number): string[] {
		const modelUnavailable = this.modelUnavailable();
		if (
			this.cachedModelUnavailable === modelUnavailable &&
			this.cachedLines &&
			this.cachedWidth === width &&
			this.cachedTerminalRows === this.terminalRows()
		) {
			return this.cachedLines;
		}

		this.cachedModelUnavailable = modelUnavailable;
		this.cachedTerminalRows = this.terminalRows();
		const th = this.theme_;
		const lines: string[] = [];

		// 顶边框（标题嵌入，ADR-0084）
		lines.push(
			truncateToWidth(th.fg('accent', topBorder('── Permission Gate ', width)), width),
		);

		// 一级 tab 头
		const layerParts = LAYER_TABS.map((t) => {
			const label = t.id === this.activeLayer ? th.bold(`[${t.label}]`) : `[${t.label}]`;
			return t.id === this.activeLayer ? th.fg('accent', label) : th.fg('dim', label);
		});
		lines.push(truncateToWidth('  ' + layerParts.join('  '), width));

		// 规则层：手动放行 + 确定性否决（ADR-0099 D9），独立渲染路径
		if (this.activeLayer === 'rules') {
			// 面板实得 rows − 4（editor dock），不是整屏 rows
			const rows = panelRows(this.terminalRows());
			// 面板不滚动：给列表留出「总高 ≤ 视口」的预算
			// （另有分隔线 ×2 + 底部提示行，故扣 3）
			const listBudget = Math.max(3, rows - lines.length - 3);
			lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));
			for (const l of this.renderRules(listBudget)) lines.push(truncateToWidth(l, width));
			lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));
			lines.push(
				truncateToWidth(
					'  ' +
						th.fg(
							'dim',
							'↑↓ 选择  ←→ 改范围  d 删除  enter 展开/收起  Tab 层级  Esc 关闭',
						),
					width,
				),
			);
			return this.finish(lines, width, 5 + 12 + 2);
		}

		// 设置层：独立渲染路径（无二级 tab、无过滤栏）
		if (this.activeLayer === 'settings') {
			// 面板实得 rows − 4（editor dock）。预算口径：可用行 − (前分隔线 + 后分隔线 + 提示行)；
			// 这个 −3 少算一条就多占一行（24 行档正好溢出，改动前实测 21 行）。
			const { budget: settingsBudget, leadingSep } = this.settingsLayout();
			if (leadingSep) lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));
			for (const l of this.renderSettings(settingsBudget)) {
				lines.push(truncateToWidth(l, width));
			}
			lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));
			lines.push(
				truncateToWidth(
					'  ' + th.fg('dim', '↑↓ 导航  enter 确认/切换  p 提升建议  Tab 层级  Esc 关闭'),
					width,
				),
			);
			return this.finish(lines, width, 5 + 12 + 1 + 3);
		}

		// 二级 tab 头（scope 层切维度；分析层切 scope）
		if (this.isScopeLayer()) {
			const groups = this.currentGroups();
			const counts: Record<DimTabId, number> = {
				cmd: groups.cmd.length,
				tool: groups.tool.length,
				dir: groups.dir.length,
			};
			const dimParts = DIM_TABS.map((t) => {
				const label =
					t.id === this.activeDim
						? th.bold(`[${t.label}(${counts[t.id]})]`)
						: `[${t.label}(${counts[t.id]})]`;
				return t.id === this.activeDim ? th.fg('accent', label) : th.fg('dim', label);
			});
			lines.push(truncateToWidth('    ' + dimParts.join('  '), width));
		} else if (this.activeLayer === 'history') {
			// 历史二级 tab：按来源范围筛（会话 ⊂ 项目 ⊂ 全部）
			const histParts = (['session', 'project', 'user'] as ScopeTabId[]).map((s) => {
				const label =
					s === this.historyScope
						? th.bold(`[${LAYER_LABEL[s]}]`)
						: `[${LAYER_LABEL[s]}]`;
				return s === this.historyScope ? th.fg('accent', label) : th.fg('dim', label);
			});
			lines.push(truncateToWidth('    ' + histParts.join('  '), width));
		} else if (this.activeLayer === 'analytics') {
			const scopeParts = (['session', 'project', 'user'] as ScopeTabId[]).map((s) => {
				const label =
					s === this.analyticsScope
						? th.bold(`[${LAYER_LABEL[s]}]`)
						: `[${LAYER_LABEL[s]}]`;
				return s === this.analyticsScope ? th.fg('accent', label) : th.fg('dim', label);
			});
			lines.push(truncateToWidth('    ' + scopeParts.join('  '), width));
		}

		lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));

		// 过滤栏 / 会话提示 / 时间窗口
		if (this.activeLayer === 'analytics') {
			lines.push(truncateToWidth(`  时间窗口 ${this.daysWindow} 天`, width));
		} else {
			const filterLine = this.isFiltering
				? `/ ${this.filter}${th.fg('dim', '_')}   (ESC 清除)`
				: this.filter
					? `过滤: ${th.fg('accent', this.filter)}   (/ 编辑, ESC 清除)`
					: `/ 过滤   (Tab 层级, ←→ 维度, Enter 详情, ESC 关闭)`;
			lines.push(truncateToWidth('  ' + filterLine, width));
			if (this.activeLayer === 'session') {
				lines.push(
					truncateToWidth('  ' + th.fg('dim', '会话级：本次对话结束后失效'), width),
				);
			}
		}
		lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));

		// 分析层：渲染聚合指标（无列表导航，提前返回）
		if (this.activeLayer === 'analytics') {
			for (const l of this.renderAnalytics(this.analyticsContentBudget())) {
				lines.push(truncateToWidth(l, width));
			}
			lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));
			lines.push(
				truncateToWidth(
					'  ' + th.fg('dim', '[ ] 时间窗口   Tab 层级  ←→ scope  Esc 关闭'),
					width,
				),
			);
			return this.finish(lines, width, 5 + 12 + 1 + 3);
		}

		// 列表内容
		const list = this.currentList;
		const maxVisible = 12;
		const startIdx = Math.max(0, this.selectedIndex - Math.floor(maxVisible / 2));
		const endIdx = Math.min(startIdx + maxVisible, list.length);

		if (list.length === 0) {
			const msg = this.isScopeLayer()
				? `暂无${LAYER_LABEL[this.activeLayer]}级的${DIM_TABS.find((t) => t.id === this.activeDim)?.label ?? ''}策略`
				: this.emptyHistoryMsg();
			lines.push(truncateToWidth('  ' + th.fg('dim', msg), width));
		} else {
			// 历史表头（列名行，非导航行；UX3）
			if (this.activeLayer === 'history') {
				lines.push(
					truncateToWidth(
						th.fg('dim', this.renderHistoryHeader(this.historyScope === 'user', width)),
						width,
					),
				);
			}
			for (let i = startIdx; i < endIdx; i++) {
				const isSel = i === this.selectedIndex;
				const prefix = isSel ? '> ' : '  ';
				const item = list[i];
				if (!item) continue;

				const line = this.isScopeLayer()
					? this.renderStrategyLine(prefix, item as StrategyDisplayItem, isSel, width)
					: this.renderHistoryLine(
							prefix,
							item as HistoryDisplayItem,
							isSel,
							width,
							this.historyScope === 'user',
						);
				lines.push(line);
			}
		}

		// 滚动提示（含懒加载提示：未读完时标记 …）
		if (list.length > maxVisible) {
			const moreMark =
				this.activeLayer === 'history' &&
				this.historyFileQueue &&
				this.historyFileQueue.length > 0
					? '…'
					: '';
			const scrollInfo = `  (${this.selectedIndex + 1}/${list.length}${moreMark})`;
			lines.push(truncateToWidth(th.fg('dim', scrollInfo), width));
		}

		// 展开详情
		if (this.expanded && list.length > 0 && this.selectedIndex < list.length) {
			const item = list[this.selectedIndex];
			if (item) {
				lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));
				lines.push(truncateToWidth(th.fg('accent', th.bold('  展开详情：')), width));
				const detailLines = this.renderExpandedDetail(item, width);
				for (const dl of detailLines) {
					lines.push(truncateToWidth(dl, width));
				}
			}
		}

		// tier→scope 持久化层级映射提示（scope 层，ADR-0085/0030）
		// 放在 footer 之上：底边框必须紧跟 footer 收口（SPEC-0003 C8）。
		if (this.isScopeLayer()) {
			lines.push(
				truncateToWidth(
					'  ' + th.fg('dim', 'critical→会话  warning→项目  info→用户'),
					width,
				),
			);
		}

		// 底部操作提示
		lines.push(truncateToWidth(th.fg('dim', '─'.repeat(width)), width));
		const footer = this.isScopeLayer()
			? '↑↓ 导航  / 过滤  m 调级  x 删除  Tab 层级  ←→ 维度  Enter 详情  Esc 关闭'
			: this.activeLayer === 'history'
				? '↑↓ 导航  / 过滤  ←→ 范围  Tab 层级  Enter 详情  Esc 关闭'
				: '↑↓ 导航  / 过滤  Tab 层级  Enter 详情  Esc 关闭';
		lines.push(truncateToWidth('  ' + th.fg('dim', footer), width));

		return this.finish(lines, width, 5 + 12 + 1 + 3 + 2);
	}

	/**
	 * 收尾：补白插在 footer **上方的分隔线之前**，再补一条底边框（ADR-0084 纯横线范式），
	 * 使 footer 与底横线贴住面板底部，而不是飘在几行空白之上。
	 */
	private finish(lines: string[], width: number, minLines: number): string[] {
		this.padAboveFooter(lines, width, minLines);
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	private padAboveFooter(lines: string[], width: number, minLines: number): void {
		const th = this.theme_;
		const budget = Math.min(minLines, panelRows(this.terminalRows()));
		const padCount = Math.max(0, budget - lines.length - 1);
		if (padCount > 0) {
			let hintAt = -1;
			for (let i = lines.length - 1; i >= 0; i--) {
				if (/(Esc 关闭|Esc 返回)/.test(stripTerminalSequences(lines[i]))) {
					hintAt = i;
					break;
				}
			}
			// 补白插在 footer **上方的分隔线之前**：否则 `────` 会飘在空白中间，
			// 读起来像面板已经结束。没有分隔线时退化为直接插在 footer 上方。
			let insertAt = hintAt >= 0 ? hintAt : lines.length;
			const above = insertAt > 0 ? stripTerminalSequences(lines[insertAt - 1]).trim() : '';
			if (/^─+$/.test(above)) insertAt -= 1;
			const pads = Array.from({ length: padCount }, () => '');
			lines.splice(insertAt, 0, ...pads);
		}
		// 内容已经占满预算时不硬加边框，避免把面板顶出 editor dock。
		if (lines.length + 1 <= budget)
			lines.push(truncateToWidth(th.fg('accent', '─'.repeat(width)), width));
	}

	/** `?` 帮助只在没有文字输入态时接管键位（ADR-0139 D6） */
	helpAvailable(): boolean {
		return !this.isFiltering && this.patternOp < 0 && this.commandOp < 0;
	}

	/** 渲染设置 Tab（ADR-0030）：顶部开关行 + 配置列表 master-detail */
	/**
	 * 「规则」tab：手动放行 + 确定性否决（ADR-0099 D9）。
	 *
	 * 为什么独立成一个 tab：会话/项目/用户三档是"该层级有哪些策略在跑（含自动沉淀）"，
	 * 这里回答的是"我显式拍板过什么、现在还该不该留着"。每条都带**出处**
	 * （时间 / 当时命令 / 危险等级 / 范围），否则用户无从判断该不该删。
	 *
	 * `budget` 是一级列表的总行预算：否决是**审计派生**的（一年窗口内每条用户拒绝都长一条，
	 * 单项目可达上百条），面板又不滚动 —— 全量逐条 push 会把光标移到屏幕外，
	 * 按 `d` 时删的是「看不见的那一条」。故必须与 scope 层同款窗口化（docs/tui-interaction-patterns §3.2）。
	 */
	private renderRules(budget: number): string[] {
		const th = this.theme_;
		const lines: string[] = [];
		const grants = listManualRules();
		const vetoes = this.getVetoRules();
		const total = grants.length + vetoes.length;
		this.rulesCursor = Math.max(0, Math.min(this.rulesCursor, total - 1));

		lines.push(`  手动放行 ${grants.length} 条 · 确定性否决 ${vetoes.length} 条`);
		if (total === 0) {
			lines.push(
				'  ' +
					th.fg(
						'dim',
						'暂无显式规则：确认框里按 a 可加放行；拒绝会自动记一条否决（可在此调窄/删除）',
					),
			);
			return lines;
		}

		// 计数行占 1、滚动指示占 1；展开详情最多 4 行（命令/风险/会命中/不受影响）。
		// 窗口下限是 1（至少要能看见光标所在那条），所以小视口时详情行必须再按剩余预算裁剪：
		// 否则 1 行规则 + 4 行详情 + 2 行固定行会顶穿 budget，底部提示行被布局裁掉。
		let detailLimit = 0;
		if (this.rulesExpanded) detailLimit = this.rulesCursor < grants.length ? 4 : 3;
		const windowSize = Math.max(1, budget - 1 - 1 - detailLimit);
		const detailBudget = Math.max(0, budget - 2 - windowSize);
		const start = Math.max(
			0,
			Math.min(
				this.rulesCursor - Math.floor(windowSize / 2),
				Math.max(0, total - windowSize),
			),
		);
		const end = Math.min(start + windowSize, total);

		for (let idx = start; idx < end; idx++) {
			const sel = idx === this.rulesCursor;
			const mark = sel ? th.fg('accent', '> ') : '  ';
			if (idx < grants.length) {
				const g = grants[idx];
				lines.push(
					mark +
						`[手动] ${WIDTH_CN[g.width]}  ${g.scope}  ${g.createdAt.slice(0, 10)}  ` +
						`${sanitizeInline(g.command).slice(0, 48)}`,
				);
				if (sel && this.rulesExpanded) {
					const detail = [th.fg('dim', `    命令: ${sanitizeInline(g.command)}`)];
					if (g.tier) detail.push(th.fg('dim', `    风险: ${tierLabel(g.tier)}`));
					const pv = describeMatches(g.width, g.command, this.ctx.cwd);
					detail.push(th.fg('dim', `    会命中: ${pv.hit[0] ?? ''}`));
					detail.push(th.fg('dim', `    不受影响: ${pv.miss[0] ?? ''}`));
					for (const dl of detail.slice(0, detailBudget)) lines.push(dl);
				}
				continue;
			}
			const v = vetoes[idx - grants.length];
			lines.push(
				mark +
					`[否决] ${WIDTH_CN[v.width]}  ${v.ts.slice(0, 10)}  ` +
					`${sanitizeInline(v.command).slice(0, 48)}`,
			);
			if (sel && this.rulesExpanded) {
				const detail = [th.fg('dim', `    命令: ${sanitizeInline(v.command)}`)];
				const pv = describeMatches(v.width, v.command, v.cwd || this.ctx.cwd);
				// “否决” = 不被模型自动放行，**不是**自动拒绝（ADR-0098 D2）：写成“会阻止”
				// 会让人以为同形状命令不再弹框。
				// 补「毕业放行除外」的理由与 confirm-tree 一致：毕业/阈值放行先于否决判定，
				// 只写「不自动放行」会让用户以为这条否决对同形状命令仍然管用（ADR-0099 D6）。
				// 40 列下该限定词会被截断，属已知取舍。
				detail.push(
					th.fg('dim', `    命中后不自动放行（模型；毕业放行除外）: ${pv.hit[0] ?? ''}`),
				);
				detail.push(th.fg('dim', `    不受影响: ${pv.miss[0] ?? ''}`));
				for (const dl of detail.slice(0, detailBudget)) lines.push(dl);
			}
		}
		if (total > windowSize) {
			lines.push(th.fg('dim', `  (${this.rulesCursor + 1}/${total} 条规则，↑↓ 滚动)`));
		}
		return lines;
	}

	/** 「规则」tab 的键位（返回 true = 已消费） */
	private handleRulesKey(key: string): boolean {
		const grants = listManualRules();
		const vetoes = this.getVetoRules();
		const total = grants.length + vetoes.length;
		const cycle = (w: RuleWidth, dir: 1 | -1, allowed: RuleWidth[]): RuleWidth => {
			const list = allowed.length > 0 ? allowed : [...RULE_WIDTHS];
			const i = Math.max(0, list.indexOf(w));
			return list[(i + dir + list.length) % list.length];
		};

		// 规则 tab 没有过滤栏：`/` 必须在这里吃掉。否则会落到通用过滤模式——
		// 那是「看不见的输入框」（本 tab 不渲染 filter、也不使用它），后续按键全被吞、无反馈。
		if (key === '/') return true;
		if (key === 'up' || key === 'down') {
			if (total === 0) return true;
			this.rulesCursor = (this.rulesCursor + (key === 'down' ? 1 : -1) + total) % total;
			this.invalidate();
			this.tui_.requestRender();
			return true;
		}
		if (key === 'enter' || key === 'return') {
			if (total === 0) return true;
			this.rulesExpanded = !this.rulesExpanded;
			this.invalidate();
			this.tui_.requestRender();
			return true;
		}
		if (this.rulesCursor >= total) return false;
		const isGrant = this.rulesCursor < grants.length;

		if (key === 'd') {
			// 与 scope 层的 x 删除一致：写盘前二次确认。单键即删会静默移除一条保护
			// （否决还会落 tombstone），浏览列表时误触没有任何挽回路径。
			if (isGrant) {
				const g = grants[this.rulesCursor];
				void this.confirmDeleteRule({
					kind: 'grant',
					key: g.key,
					// 列表一行 = 一层的一条规则：确认框必须写明删哪一层，否则
					// 「同命令同宽度在两层各一条」时用户看不出自己在删哪条。
					scope: g.scope,
					label: `[手动] ${WIDTH_CN[g.width]}  ${SCOPE_CN[g.scope]}  ${sanitizeInline(g.command)}`,
				});
			} else {
				const v = vetoes[this.rulesCursor - grants.length];
				void this.confirmDeleteRule({
					kind: 'veto',
					key: v.key,
					label: `[否决] ${WIDTH_CN[v.width]}  ${sanitizeInline(v.command)}`,
				});
			}
			return true;
		}
		if (key === 'left' || key === 'right') {
			const dir = key === 'right' ? 1 : -1;
			if (isGrant) {
				const g = grants[this.rulesCursor];
				const allowed = RULE_WIDTHS.filter((w) => widthAllowed(g.tier ?? null, w).ok);
				const next = cycle(g.width, dir as 1 | -1, allowed);
				updateManualRuleWidth(g.key, next);
			} else {
				const v = vetoes[this.rulesCursor - grants.length];
				// 否决侧无上限（ADR-0099 D3）
				const next = cycle(v.width, dir as 1 | -1, [...RULE_WIDTHS]);
				setVetoWidth(v.key, next, v.command);
				this.invalidateVetoRules();
			}
			this.invalidate();
			this.tui_.requestRender();
			return true;
		}
		return false;
	}

	/** 删除一条显式规则（d 键）：二次确认后才写盘 */
	private async confirmDeleteRule(
		item:
			| { kind: 'grant'; key: string; label: string; scope: ScopeTabId }
			| { kind: 'veto'; key: string; label: string },
	): Promise<void> {
		// dialog-source: human 面板内二级询问：仅人类在 permission-gate 面板中触发（ADR-0161 B 类）
		const result = await showSelect<'delete'>(
			this.ctx,
			'删除这条规则？',
			[
				{
					value: 'delete',
					label: '删除',
					description:
						item.kind === 'grant'
							? '删除后该命令恢复为每次询问'
							: '删除后同形状命令不再被自动否决（拒绝记忆解除）',
				},
			],
			{ detail: item.label, mode: 'danger' },
		);
		if (!result) return; // Esc 取消

		if (item.kind === 'grant') {
			// 只删看得见的这一层：removeManualStrategy 会跨三层全删，而列表把每层
			// 各显示一行，另一层在界面上仍然可见却已消失。
			removeManualStrategyScoped(item.key, item.scope);
		} else {
			removeVetoRule(item.key);
		}
		this.invalidateVetoRules();
		// 缓存里仍留着这条手动规则（策略层是构造/调级时重建的）：不同步会让「项目/用户」
		// tab 继续展示已删除的规则——「我拍板过什么」两处展示必须一致。
		this.refreshData();
		this.rulesExpanded = false;
		this.rulesCursor = Math.max(0, this.rulesCursor - 1);
		this.invalidate();
		this.tui_.requestRender();
		log.info('Rule deleted from panel: kind=%s key=%s', item.kind, item.key);
	}

	private renderSettings(budget: number): string[] {
		const th = this.theme_;

		// 二级页
		if (this.settingsDetail === 0) {
			return this.renderScopeChoice();
		}
		if (this.settingsDetail === 1) {
			return this.renderPatterns(budget);
		}
		if (this.settingsDetail === 2) {
			return this.renderThresholdChoice();
		}
		if (this.settingsDetail === 3) {
			return this.renderCommandList('danger', budget);
		}
		if (this.settingsDetail === 4) {
			return this.renderCommandList('permission', budget);
		}
		if (this.settingsDetail === 5) {
			return this.renderPathSurfaces(budget);
		}
		if (this.settingsDetail === 7) {
			return this.renderModelEndorsement(budget);
		}

		// 开关行（3 项横排，光标高亮）
		const toggles: Array<{ label: string; on: boolean }> = [
			{ label: '权限门', on: this.config.enabled },
			{ label: '动态策略', on: this.config.dynamicPolicyEnabled },
			{ label: '组件', on: this.config.widget.show },
		];
		const toggleParts = toggles.map((t, i) => {
			const label = `[${t.on ? 'X' : ' '}] ${t.label}`;
			return i === this.settingsCursor
				? th.fg('accent', th.bold(label))
				: th.fg('text', label);
		});
		// 一级列表统一进窗口：光标 0–2 落在那行三开关上，之后每行一个配置项
		const rowOf = (cursor: number) => (cursor <= 2 ? 0 : cursor - 2);
		const items: string[] = ['  ' + toggleParts.join('   ')];
		this.settingsConfigItems().forEach((c, i) => {
			const idx = i + 3;
			const isSel = idx === this.settingsCursor;
			const prefix = isSel ? '> ' : '  ';
			const text = `${c.label}: ${c.value}`;
			items.push(prefix + (isSel ? th.fg('accent', text) : th.fg('text', text)));
		});
		// 放得下时保留标题与列表之间的空行（可读性），放不下就让位
		if (items.length < budget) return [items[0], '', ...items.slice(1)];
		return this.windowItems(items, rowOf(this.settingsCursor), budget);
	}

	/** 默认沉淀级别二级页：三选一 */
	private renderScopeChoice(): string[] {
		const th = this.theme_;
		const lines: string[] = [];
		lines.push('  ' + th.fg('accent', th.bold('默认沉淀级别')));
		const scopes: Array<{ scope: ScopeTabId; label: string }> = [
			{ scope: 'session', label: '会话（本次对话结束失效）' },
			{ scope: 'project', label: '项目（当前项目持久）' },
			{ scope: 'user', label: '用户（全局持久）' },
		];
		scopes.forEach((s, i) => {
			const isSel = i === this.settingsSubCursor;
			const prefix = isSel ? '> ' : '  ';
			lines.push(prefix + (isSel ? th.fg('accent', s.label) : th.fg('text', s.label)));
		});
		lines.push('');
		lines.push('  ' + th.fg('dim', '↑↓ 选择  enter 确认  esc 返回'));
		return lines;
	}

	// ── 模型背书（ADR-0097）────────────────────────────────────────────────

	/** 设置一级行摘要：开关 · 模型 · 阈值 */
	modelTakeoverBadge?: () => string;

	private modelEndorsementSummary(): string {
		if (this.modelToken() === null) return this.theme_.fg('dim', '/ui-decision 已禁用');
		const m = this.config.modelEndorsement ?? DEFAULT_MODEL_ENDORSEMENT;
		const cn = (mode: string) =>
			mode === 'off'
				? '关闭'
				: mode === 'auto'
					? '自动'
					: `倒计时${m.countdownSeconds ?? 3}s`;
		const approve = cn(resolveApproveMode(m));
		const deny = cn(resolveDenyMode(m));
		const model = m.provider && m.id ? `${m.provider}/${m.id}` : '自动选择';
		// 两侧同显：只看一眼就要知道"哪一侧活着"（ADR-0100 D2）
		const badge = this.modelTakeoverBadge?.();
		return `${badge ? `${badge} · ` : ''}+${approve} -${deny} · 阈值 ${m.threshold.toFixed(2)} · ${model}`;
	}

	/**
	 * 落盘：只写用户级 `modelEndorsement` 块（机器能力，跨仓库共用）。
	 *
	 * @returns 是否写入成功——失败时调用方必须回滚内存配置并保留错误状态，
	 * 不能让「已开启」文案盖掉保存失败（该写入确实会失败，见 `saveModelEndorsementToUser`）。
	 */
	private persistModelEndorsement(): boolean {
		try {
			const m = this.config.modelEndorsement;
			saveModelEndorsementToUser(m, this.ctx.cwd);
			// 每次落盘留痕：开关/阈值/模型变更是安全策略变更，必须可回溯
			log.info(
				'model endorsement persisted: enabled=%s threshold=%s model=%s/%s',
				m.enabled,
				m.threshold,
				m.provider ?? '(auto)',
				m.id ?? '',
			);
			return true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// 大声失败：内存里的配置已经改了、本会话真的会按它背书放行，而磁盘上没写成。
			log.error('model endorsement persist failed: %s', message);
			this.modelStatus = `保存失败：${message}`;
			this.modelStatusTone = 'error';
			return false;
		}
	}

	/** 读/写某一侧（approve|deny）的模式；legacy `mode` 只作为 approve 的回退 */
	private sideModeOf(side: 'approve' | 'deny'): 'off' | 'auto' | 'countdown' {
		const m = this.config.modelEndorsement;
		return side === 'approve' ? resolveApproveMode(m) : resolveDenyMode(m);
	}

	private setSideMode(side: 'approve' | 'deny', mode: 'off' | 'auto' | 'countdown'): void {
		const m = this.config.modelEndorsement;
		const block =
			side === 'approve'
				? { approve: { ...m.approve, mode } }
				: { deny: { ...m.deny, mode } };
		Object.assign(m, block);
		if (side === 'approve') m.mode = mode;
		m.enabled = resolveApproveMode(m) !== 'off' || resolveDenyMode(m) !== 'off';
	}

	/** ←→ 循环：off → auto → countdown → off（两侧各自独立） */
	private cycleSideMode(side: 'approve' | 'deny'): void {
		const cur = this.sideModeOf(side);
		if (cur === 'off') {
			// 关闭态不得用 ←→ 直接开启：开启必须走 enter 的真实冲烟（ADR-0097 D8），
			// 否则会留下「开启成功但模型永远 401 → 静默降级」的假开关。
			this.modelStatus = '用 enter 开启该侧（会发一次真实判定验证模型可用）';
			this.modelStatusTone = 'dim';
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		const next = cur === 'auto' ? 'countdown' : 'auto';
		const prev = cur;
		this.setSideMode(side, next);
		if (!this.persistModelEndorsement()) {
			this.setSideMode(side, prev);
			return;
		}
		const cn = side === 'approve' ? '放行侧' : '拒绝侧';
		this.modelStatus = `${cn}已切到 ${next}（auto=静默，countdown=弹窗倒计时）`;
		this.modelStatusTone = 'success';
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 拉取可用判定模型（只查凭证，不发请求——真实冲烟在用户打开开关时做） */
	private async refreshModelCandidates(): Promise<void> {
		try {
			const available = await this.ctx.modelRegistry.getAvailableOfType('classifier');
			this.modelCandidates = available.map((m) => `${m.provider}/${m.id}`);
			const cfg = this.config.modelEndorsement;
			// 别踩冲烟结果：本方法在「进入二级页」时就发起，与用户随后按 enter 的
			// 真实冲烟并发。假如同步完成得晚，会把「已开启：…冲烟 safe=0.95」盖成
			// 「可用 1 个判定模型」——用户就看不到真正发生了什么的证据（票 04 的可见性要求）。
			// 同理也不能盖掉**失败**结果（tone=error）：那是用户能看到的唯一失败出口。
			if (!this.modelBusy && this.modelStatusTone === 'dim') {
				if (this.modelCandidates.length === 0) {
					this.modelStatus = '无可用判定模型（目录里没有 classifier，或都没配凭证）';
					this.modelStatusTone = 'error';
				} else {
					const current =
						cfg.provider && cfg.id
							? `${cfg.provider}/${cfg.id}`
							: this.modelCandidates.includes('typesafe/jev-latest')
								? 'typesafe/jev-latest'
								: this.modelCandidates[0];
					this.modelStatus = `可用 ${this.modelCandidates.length} 个判定模型（默认 ${current}）`;
					this.modelStatusTone = 'success';
				}
			}
		} catch (err) {
			this.modelStatus = `检测失败：${err instanceof Error ? err.message : String(err)}`;
			this.modelStatusTone = 'error';
		}
		this.invalidate();
		this.tui_.requestRender();
	}

	/**
	 * 写项目级阈值（仅当项目级已声明阈值时才调用，见 `adjustModelThreshold`）。
	 *
	 * @returns 是否写入成功——失败时调用方必须回滚内存阈值，否则「本会话按新值、磁盘旧值」。
	 */
	private persistProjectThreshold(threshold: number): boolean {
		try {
			saveModelThresholdToProject(threshold, this.ctx.cwd);
			this.projectThreshold = threshold;
			log.info('project threshold persisted: %s', threshold);
			return true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// 大声失败：项目级是生效层，没写成就是「界面显示新值、实际还是旧值」。
			log.error('project threshold persist failed: %s', message);
			this.modelStatus = `保存失败（项目级）：${message}`;
			this.modelStatusTone = 'error';
			return false;
		}
	}

	/**
	 * 生效阈值：一律取加载器归一后的值（与闸门同一判据）。
	 *
	 * 不要改用 `projectThreshold`（项目级原始值）：它未经 `clampThreshold` 归一，
	 * 项目级写 `0.2` 时面板会显示 0.20 而闸门实际按 0.50 判定，且步进基线错位导致
	 * `next === m.threshold` 直接 return（←→ 静默无效）。项目级只当「是否需要一并写项目文件」
	 * 的存在性标志。
	 */
	private effectiveThreshold(): number {
		return this.config.modelEndorsement.threshold;
	}

	/** 阈值调整（0.05 步进，夹在 0.50–1.00） */
	private adjustModelThreshold(delta: number): void {
		const m = this.config.modelEndorsement;
		const previous = m.threshold;
		const base = this.effectiveThreshold();
		const next = Math.min(
			THRESHOLD_MAX,
			Math.max(THRESHOLD_MIN, Math.round((base + delta) * 100) / 100),
		);
		if (next === m.threshold) return;
		m.threshold = next;
		// 项目级阈值优先于用户级（loadConfig）。项目级已声明时必须一并写它，否则
		// 「本会话按新阈值、重启后被项目级旧值静默遮蔽」——正是本文件禁止的分歧。
		if (this.projectThreshold !== undefined && !this.persistProjectThreshold(next)) {
			m.threshold = previous;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		// 用户级是回退层，一并写，避免将来项目级阈值被删后回落到旧值。
		// 写失败时若项目级已写入则**不**回滚内存：生效层已是新值，回滚只会让内存离磁盘更远；
		// 失败原因已由 persistModelEndorsement 写进状态行。
		if (!this.persistModelEndorsement() && this.projectThreshold === undefined) {
			m.threshold = previous;
		}
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 在「自动选择」与可用候选间循环（只有一个候选时也能切回自动） */
	private cycleModelCandidate(): void {
		// 冲烟在途时 <- -> 仍会落到这一行：切过的 provider/id 会被冲烟结束时的
		// `resolved`（冲烟开始时解析的那个）覆盖并落盘，用户的选择静默丢失。
		// 与开关行（`toggleModelEndorsement` 的 modelBusy 守卫）保持一致语义。
		if (this.modelBusy) return;
		const m = this.config.modelEndorsement;
		const current = m.provider && m.id ? `${m.provider}/${m.id}` : '';
		// '' = 自动选择，必须留在循环里：否则一旦切过候选就再也回不去（只能手改 config.json）。
		// 只有一个候选时「自动」与「该候选」完全等价，轮转等于无意义选择（票 04）
		if (this.modelCandidates.length <= 1) return;
		const cycle = ['', ...this.modelCandidates];
		// 自动（cycle[0]）→ 首个候选；已选候选 → 下一个（末尾绕回自动）；
		// 配置值不在可用列表里（idx = -1）→ 落到自动（自动选择会挑首选/唯一可用项）。
		const idx = cycle.indexOf(current);
		const nextIdx = idx === -1 ? 0 : (idx + 1) % cycle.length;
		const next = cycle[nextIdx];
		const previous = { provider: m.provider, id: m.id };
		if (next === '') {
			m.provider = undefined;
			m.id = undefined;
		} else {
			const [provider, ...rest] = next.split('/');
			m.provider = provider;
			m.id = rest.join('/');
		}
		if (!this.persistModelEndorsement()) {
			m.provider = previous.provider;
			m.id = previous.id;
		}
		this.invalidate();
		this.tui_.requestRender();
	}

	/**
	 * 开关：打开时必须**真实冲烟**（ADR-0097 D8）。
	 *
	 * 只查「有条目 + 有凭证」拦不住 401/422 这类「配了但不可用」，所以这里发一次固定 fixture
	 * 的真实请求；拿不到 bool 概率就弹回关闭并说明原因，绝不留下「开启成功但永远静默降级」。
	 */
	private async toggleModelEndorsement(side: 'approve' | 'deny' = 'approve'): Promise<void> {
		if (this.modelBusy) return;
		const m = this.config.modelEndorsement;

		if (this.sideModeOf(side) !== 'off') {
			const prevMode = this.sideModeOf(side);
			this.setSideMode(side, 'off');
			// 写不成则留在「开启」（与磁盘一致）；错误文案由 persistModelEndorsement 留着
			if (!this.persistModelEndorsement()) {
				this.setSideMode(side, prevMode);
			} else {
				this.modelStatus = `${side === 'approve' ? '放行侧' : '拒绝侧'}已关闭`;
				this.modelStatusTone = 'dim';
			}
			this.invalidate();
			this.tui_.requestRender();
			return;
		}

		const token = this.modelToken();
		if (token === null) return;
		const stillAllowed = () => {
			if (this.modelToken() === token) return true;
			this.modelStatus = '未开启：模型总控状态变化；恢复允许后手动重试';
			this.modelStatusTone = 'error';
			return false;
		};
		this.modelBusy = true;
		this.modelStatus = '冲烟中：解析判定模型…';
		this.modelStatusTone = 'dim';
		this.invalidate();
		this.tui_.requestRender();

		try {
			const resolved = await resolveClassifier(this.ctx.modelRegistry, m);
			if (!resolved.ok || !resolved.model) {
				this.modelStatus = `开启失败：${resolved.reason ?? '未解析到判定模型'}`;
				this.modelStatusTone = 'error';
				return;
			}
			this.modelStatus = `冲烟中：${resolved.provider}/${resolved.id} 发一次真实判定…`;
			this.invalidate();
			this.tui_.requestRender();

			if (!stillAllowed()) return;
			const rec = await judgeCommandWithModel({
				registry: this.ctx.modelRegistry,
				model: resolved.model,
				// 固定 fixture：只验传输层，不看这一判的结论（ADR-0097 D8）
				input: { cwd: this.ctx.cwd, command: 'cd <cwd> && rm -rf build', hits: [] },
				threshold: m.threshold,
				timeoutMs: 5000,
				canRequest: stillAllowed,
			});

			if (!stillAllowed()) return;
			if (rec.probability === null) {
				this.modelStatus = `开启失败：${rec.error ?? rec.stopReason}`;
				this.modelStatusTone = 'error';
				return;
			}

			const previous = {
				enabled: m.enabled,
				provider: m.provider,
				id: m.id,
				approve: m.approve,
				deny: m.deny,
				mode: m.mode,
			};
			this.setSideMode(side, 'auto');
			m.provider = resolved.provider;
			m.id = resolved.id;
			// 磁盘没写成 → 内存也回滚，不能留下「本会话背书放行、重启后消失」的静默不一致
			if (!this.persistModelEndorsement()) {
				Object.assign(m, previous);
				return;
			}
			this.modelStatus = `已开启：${resolved.provider}/${resolved.id} · 冲烟 safe=${rec.probability.toFixed(2)} · ${rec.latencyMs}ms`;
			this.modelStatusTone = 'success';
		} catch (err) {
			this.modelStatus = `开启失败：${err instanceof Error ? err.message : String(err)}`;
			this.modelStatusTone = 'error';
		} finally {
			this.modelBusy = false;
			this.invalidate();
			this.tui_.requestRender();
		}
	}

	private settingsLayout(): { budget: number; leadingSep: boolean } {
		const available = panelRows(this.terminalRows()) - 2; // 顶边框与一级 tab
		const leadingSep = available - 3 >= 6; // 小屏优先留内容，其次是装饰线
		return { budget: Math.max(0, available - (leadingSep ? 3 : 2)), leadingSep };
	}

	private modelRowCount(budget: number): number {
		// 固定 3 行：标题、状态和键位提示；余量留给可选中的配置项。
		return Math.min(MODEL_ROW_COUNT, Math.max(1, budget - 3));
	}

	/** 模型背书二级页键位：↑↓ 选行，enter 切换/切模型，←→ 调阈值/切模型，esc 返回 */
	private handleModelEndorsementInput(data: string): void {
		if (matchesKey(data, 'escape')) {
			this.settingsDetail = -1;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (this.modelToken() === null) {
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		const count = this.modelRowCount(this.settingsLayout().budget);
		this.modelCursor = Math.min(this.modelCursor, count - 1);
		if (matchesKey(data, 'up')) {
			this.modelCursor = (this.modelCursor - 1 + count) % count;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		if (matchesKey(data, 'down')) {
			this.modelCursor = (this.modelCursor + 1) % count;
			this.invalidate();
			this.tui_.requestRender();
			return;
		}
		const sideAtCursor =
			this.modelCursor === MODEL_ROW_MODE
				? ('approve' as const)
				: this.modelCursor === MODEL_ROW_DENY
					? ('deny' as const)
					: null;
		if (matchesKey(data, 'left')) {
			if (this.modelCursor === MODEL_ROW_THRESHOLD)
				this.adjustModelThreshold(-THRESHOLD_STEP);
			else if (this.modelCursor === MODEL_ROW_COUNTDOWN) this.adjustCountdown(-1);
			else if (this.modelCursor === MODEL_ROW_MODEL) this.cycleModelCandidate();
			else if (sideAtCursor) this.cycleSideMode(sideAtCursor);
			return;
		}
		if (matchesKey(data, 'right')) {
			if (this.modelCursor === MODEL_ROW_THRESHOLD) this.adjustModelThreshold(THRESHOLD_STEP);
			else if (this.modelCursor === MODEL_ROW_COUNTDOWN) this.adjustCountdown(1);
			else if (this.modelCursor === MODEL_ROW_MODEL) this.cycleModelCandidate();
			else if (sideAtCursor) this.cycleSideMode(sideAtCursor);
			return;
		}
		if (matchesKey(data, 'enter')) {
			if (sideAtCursor) void this.toggleModelEndorsement(sideAtCursor);
			else if (this.modelCursor === MODEL_ROW_MODEL) this.cycleModelCandidate();
			return;
		}
	}

	/** 倒计时秒数：1–30，步进 1s（ADR-0098） */
	private adjustCountdown(delta: number): void {
		const m = this.config.modelEndorsement;
		const next = clampCountdownSeconds((m.countdownSeconds ?? 3) + delta);
		if (next === m.countdownSeconds) return;
		const prev = m.countdownSeconds;
		m.countdownSeconds = next;
		if (!this.persistModelEndorsement()) {
			m.countdownSeconds = prev;
			return;
		}
		this.invalidate();
		this.tui_.requestRender();
	}

	/** 模型背书二级页渲染（内部不截断：外层 render() 已逐行 truncateToWidth(l, width)） */
	private renderModelEndorsement(budget: number): string[] {
		if (this.modelToken() === null) {
			return [
				this.theme_.fg('dim', '  模型裁决不可用'),
				this.theme_.fg('warning', '  /ui-decision 已禁用；仍可人工应答'),
				'  Esc 返回',
			];
		}
		const count = this.modelRowCount(budget);
		const cursor = Math.min(this.modelCursor, count - 1);
		const th = this.theme_;
		const m = this.config.modelEndorsement ?? DEFAULT_MODEL_ENDORSEMENT;
		const lines: string[] = [];
		const add = (s: string) => lines.push(s);

		add(
			'  ' +
				th.fg('accent', th.bold('模型背书')) +
				(this.modelTakeoverBadge ? ` · ${this.modelTakeoverBadge()}` : ''),
		);
		add(
			'  ' +
				th.fg(
					'dim',
					'两侧独立：放行侧管 p ≥ 阈值，拒绝侧管 p < 阈值；某侧关闭则该侧回落到确认框（ADR-0100）',
				),
		);
		add('');

		// tail 单独攒：读数块要让位时只动它，不动键位行（ADR-0112 面板自解释）
		const tail: string[] = [];
		const addTail = (x: string) => tail.push(x);
		const row = (i: number, text: string, target: string[] = lines) => {
			if (i >= count) return;
			const sel = cursor === i;
			target.push((sel ? '> ' : '  ') + (sel ? th.fg('accent', text) : th.fg('text', text)));
		};

		const sideLine = (side: 'approve' | 'deny') => {
			const mode = this.sideModeOf(side);
			const verb = side === 'approve' ? '放行' : '拒绝';
			if (mode === 'off') return `[ ] 关闭（enter 开启会真实冲烟验证）  ←→ 选择`;
			const face =
				mode === 'auto' ? `自动${verb}（不弹窗）` : `倒计时${verb}（弹窗 + 到期${verb}）`;
			return `[X] ${face}  ←→ 切换`;
		};
		row(MODEL_ROW_MODE, `放行侧: ${sideLine('approve')}`);
		row(MODEL_ROW_DENY, `拒绝侧: ${sideLine('deny')}`);
		row(
			MODEL_ROW_THRESHOLD,
			`阈值: ${this.effectiveThreshold().toFixed(2)}${this.projectThreshold === undefined ? '' : '（项目级）'}   ←→ 调整（${THRESHOLD_MIN.toFixed(2)}–${THRESHOLD_MAX.toFixed(2)}）`,
		);
		row(
			MODEL_ROW_COUNTDOWN,
			`倒计时: ${m.countdownSeconds ?? 3}s   ←→ 调整（${COUNTDOWN_MIN}–${COUNTDOWN_MAX}s，仅倒计时模式生效）`,
			tail,
		);
		row(
			MODEL_ROW_MODEL,
			`模型: ${m.provider && m.id ? `${m.provider}/${m.id}` : '自动选择'}   ←→ 切换（${this.modelCandidates.length} 个可用 + 自动）`,
			tail,
		);

		addTail('');
		if (this.projectThreshold !== undefined) {
			// 项目级阈值优先于用户级：必须让用户看到「改的是哪一层」，否则调完重启被静默遮蔽
			addTail(
				'  ' +
					th.fg(
						'warning',
						`项目级阈值 ${this.projectThreshold.toFixed(2)} 生效中：←→ 会一并写入项目配置`,
					),
			);
			addTail('');
		}
		const tone = this.modelStatusTone;
		addTail('  ' + th.fg(tone, `状态: ${this.modelStatus}`));
		addTail('');
		addTail(
			'  ' + th.fg('dim', '当前判定不会累加“沉淀”计数、不产生提升建议（不给模型洗白信任）'),
		);
		addTail('  ' + th.fg('dim', '↑↓ 选择  enter 切换  ←→ 调整/切模型  esc 返回'));

		// 读数块（ticket 05）：阈值旁边直接写「这个数字从哪来、现在信不信」。
		// 视口不够时按优先级让位（guidance → detail → 判定 → 读数整块），
		// 绝不把尾部键位行挤出视口（panel-layout 的铁律：总高 ≤ 视口）。
		const sep = describeSeparation(this.separation);
		const sepBlock = [
			'  ' + th.fg('dim', `读数: ${sep.metrics}`),
			'  ' + th.fg(sep.tone === 'ok' ? 'text' : 'warning', `  ${sep.verdict}`),
			...(sep.detail ? ['  ' + th.fg('dim', `  ${sep.detail}`)] : []),
			...(sep.guidance ? ['  ' + th.fg('dim', `  ${sep.guidance}`)] : []),
		];
		const room = budget - (lines.length + tail.length);
		while (sepBlock.length > 0 && sepBlock.length > room) sepBlock.pop();
		const out = [...lines, ...sepBlock, ...tail];
		for (const marker of ['当前判定不会累加', '两侧独立：', '生效中：←→']) {
			if (out.length <= budget) break;
			const index = out.findIndex((line) => line.includes(marker));
			if (index >= 0) out.splice(index, 1);
		}
		while (out.length > budget && out.includes('')) out.splice(out.lastIndexOf(''), 1);
		return out;
	}

	/** 阈值二级页：三个阈值项，←→ 调整 */
	private renderThresholdChoice(): string[] {
		const th = this.theme_;
		const lines: string[] = [];
		lines.push('  ' + th.fg('accent', th.bold('阈值（←→ 调整）')));
		type ThresholdKey = 'sameCommand' | 'sameTool' | 'sameFolder';
		const items: Array<{ label: string; key: ThresholdKey }> = [
			{ label: '同命令', key: 'sameCommand' },
			{ label: '同工具', key: 'sameTool' },
			{ label: '同目录', key: 'sameFolder' },
		];
		items.forEach((it, i) => {
			const isSel = i === this.settingsSubCursor;
			const prefix = isSel ? '> ' : '  ';
			const v = this.config.dynamicPolicy.thresholds[it.key];
			const text = `${it.label}: ${v}${v === 0 ? ' (永不自动放行)' : ''}`;
			lines.push(prefix + (isSel ? th.fg('accent', text) : th.fg('text', text)));
		});
		lines.push('');
		lines.push('  ' + th.fg('dim', '↑↓ 选择  ←→ 调整  enter/esc 返回'));
		return lines;
	}

	/** 拦截模式二级页（列表 + 操作页 master-detail） */
	private renderPatterns(budget = 0): string[] {
		const th = this.theme_;
		const lines: string[] = [];

		// 操作页：编辑正则 / 编辑备注 / 修改级别 / 删除
		if (this.patternOp >= 0) {
			const p = this.config.patterns[this.settingsSubCursor];
			lines.push('  ' + th.fg('accent', th.bold(`模式操作：${p ? p.pattern : ''}`)));
			if (p?.note) {
				lines.push('    ' + th.fg('dim', `备注: ${sanitizeInline(p.note)}`));
			}
			const ops = ['编辑正则', '编辑备注', '修改级别', '删除'];
			ops.forEach((op, i) => {
				const isSel = i === this.patternOp;
				const prefix = isSel ? '> ' : '  ';
				lines.push(prefix + (isSel ? th.fg('accent', op) : th.fg('text', op)));
			});
			lines.push('');
			lines.push('  ' + th.fg('dim', '↑↓ 选择  enter 确认  esc 返回'));
			return lines;
		}

		// 列表页
		lines.push('  ' + th.fg('accent', th.bold('拦截模式')));
		if (this.config.patterns.length === 0) {
			lines.push('  ' + th.fg('dim', '暂无模式'));
		} else {
			const items = this.config.patterns.map((p, i) => {
				const isSel = i === this.settingsSubCursor;
				const prefix = isSel ? '> ' : '  ';
				const label = `${p.pattern}  [${p.tier}]`;
				return prefix + (isSel ? th.fg('accent', label) : th.fg('text', label));
			});
			// 标题和键位各 1 行
			lines.push(...this.windowItems(items, this.settingsSubCursor, budget - 2));
		}
		if (lines.length + 2 <= budget || budget <= 0) lines.push('');
		lines.push('  ' + th.fg('dim', 'enter 操作  a 新增  x 删除  esc 返回'));
		return lines;
	}

	/** 危险/权限命令清单二级页渲染（列表 + 操作页） */
	private renderCommandList(kind: 'danger' | 'permission', budget = 0): string[] {
		const th = this.theme_;
		const lines: string[] = [];
		const list = this.commandList(kind);
		const title = kind === 'danger' ? '危险命令清单' : '权限命令清单';

		// 操作页：编辑命令名 / 编辑备注 / 删除
		if (this.commandOp >= 0) {
			const e = list[this.settingsSubCursor];
			lines.push('  ' + th.fg('accent', th.bold(`命令操作：${e ? e.command : ''}`)));
			if (e?.note) {
				lines.push('    ' + th.fg('dim', `备注: ${sanitizeInline(e.note)}`));
			}
			const ops = ['编辑命令名', '编辑备注', '删除'];
			ops.forEach((op, i) => {
				const isSel = i === this.commandOp;
				const prefix = isSel ? '> ' : '  ';
				lines.push(prefix + (isSel ? th.fg('accent', op) : th.fg('text', op)));
			});
			lines.push('');
			lines.push('  ' + th.fg('dim', '↑↓ 选择  enter 确认  esc 返回'));
			return lines;
		}

		// 列表页
		lines.push('  ' + th.fg('accent', th.bold(title)));
		if (list.length === 0) {
			lines.push('  ' + th.fg('dim', '暂无命令'));
		} else {
			const items = list.map((e, i) => {
				const isSel = i === this.settingsSubCursor;
				const prefix = isSel ? '> ' : '  ';
				const note = e.note ? `  ${sanitizeInline(e.note)}` : '';
				const label = `${e.command}${note}`;
				return prefix + (isSel ? th.fg('accent', label) : th.fg('text', label));
			});
			// 标题和键位各 1 行
			lines.push(...this.windowItems(items, this.settingsSubCursor, budget - 2));
		}
		if (lines.length + 2 <= budget || budget <= 0) lines.push('');
		lines.push('  ' + th.fg('dim', 'enter 操作  a 新增  x 删除  esc 返回'));
		return lines;
	}

	/** 路径空间二级页渲染（组标签 + 组内列表） */
	private renderPathSurfaces(budget = 0): string[] {
		const th = this.theme_;
		const lines: string[] = [];
		const isSystem = this.pathGroup === 'system';
		const list = isSystem
			? this.config.pathSurfaces.systemDirs
			: this.config.pathSurfaces.credentialFiles;

		const sysLabel = isSystem
			? th.fg('accent', th.bold('[系统目录]'))
			: th.fg('dim', '[系统目录]');
		const credLabel = isSystem
			? th.fg('dim', '[敏感凭证]')
			: th.fg('accent', th.bold('[敏感凭证]'));
		lines.push('  ' + sysLabel + '  ' + credLabel);

		if (list.length === 0) {
			lines.push('  ' + th.fg('dim', '暂无路径'));
		} else {
			const items = list.map((p, i) => {
				const isSel = i === this.settingsSubCursor;
				const prefix = isSel ? '> ' : '  ';
				return prefix + (isSel ? th.fg('accent', p) : th.fg('text', p));
			});
			// 组标签和键位各 1 行
			lines.push(...this.windowItems(items, this.settingsSubCursor, budget - 2));
		}
		if (lines.length + 2 <= budget || budget <= 0) lines.push('');
		lines.push('  ' + th.fg('dim', '←→ 切换组  a 新增  x 删除  esc 返回'));
		return lines;
	}

	/**
	 * 光标跟随窗口：把列表行裁到 `budget` 行，且保证 `focus` 落在窗口内。
	 *
	 * 设置层各页都是「一级列表」（ADR 的 rows−4 铁律 + 交互规范 §3「一级列表必带滚动上限」）：
	 * 整体渲染会让底部键位行被布局从下方裁掉，用户看不到怎么退出。溢出时用末行 dim 标记
	 * 「共 N 条 · 显示 a–b」，既看得见位置也不偷偷藏条数。
	 */
	private windowItems(items: string[], focus: number, budget: number): string[] {
		if (budget <= 0) return [];
		if (items.length <= budget) return items;
		if (budget === 1) return items.slice(focus, focus + 1);
		const room = Math.max(1, budget - 1); // 末行放溢出标记
		const start = Math.min(
			Math.max(0, focus - Math.floor(room / 2)),
			Math.max(0, items.length - room),
		);
		const shown = items.slice(start, start + room);
		const mark = this.theme_.fg(
			'dim',
			`  … 共 ${items.length} 条，显示 ${start + 1}–${start + shown.length}`,
		);
		return [...shown, mark];
	}

	/** 终端行数（非 TUI 环境回退 24） */
	private terminalRows(): number {
		return this.tui_.terminal?.rows ?? ANALYTICS_FALLBACK_ROWS;
	}

	/**
	 * 分析层内容行预算：终端行数 − dock 占用 − 面板固定 chrome。
	 *
	 * 面板不滚动，超出视口的行会被布局**从底部**裁掉（`layoutComponent` 的 lines 分支
	 * 只在有光标行时才前移偏移），所以内容必须自己控制在预算内。
	 */
	private analyticsContentBudget(): number {
		return Math.max(0, panelRows(this.terminalRows()) - ANALYTICS_CHROME_ROWS);
	}

	/**
	 * 渲染分析 Tab（UX3）：按来源范围（会话 ⊂ 项目 ⊂ 全部）聚合指标。
	 *
	 * `budget` 是内容行上限。「模型背书」小节固定在末尾——不留预算它整段不可见
	 * （ADR-0097 宣称的可观测面失效），所以先给固定尾部（误拦比例 + 模型小节）留位，
	 * 前面的块按重要性装填，装不下的整块跳过（不留半个表格）。
	 */
	private renderAnalytics(budget: number): string[] {
		const th = this.theme_;
		const lines: string[] = [];
		const m = this.analytics;
		const scopeDesc: Record<ScopeTabId, string> = {
			session: '本次会话',
			project: '当前项目',
			user: '全部项目',
		};
		const tiers = ['critical', 'warning', 'info'] as DangerTier[];

		// 固定头部（标题 + 汇总 2 行）与固定尾部（误拦块 3 行 + 模型小节标题 + 指标行）先留位；
		// 视口太小时逐步收敛模型指标行，但至少留 1 行（汇总是「要不要信模型」的唯一信号，不能消失）。
		const fixedHead = 2;
		const fixedTail = 3 + 1; // 误拦：空行 + 2 行；模型：标题
		let modelLines = this.renderModelMetrics(m.model).slice(0, ANALYTICS_MODEL_MAX_LINES);
		while (modelLines.length > 1 && fixedHead + fixedTail + modelLines.length > budget) {
			modelLines = modelLines.slice(0, -1);
		}
		// 视口小到连固定尾部都装不下（< 19 行终端）：整块丢掉「误拦」，保住模型小节标题 + 1 行指标。
		// 面板不滚动，硬留就是被布局从底部整块裁掉——连「模型背书」标题都看不到。
		const showFalseBlock = fixedHead + fixedTail + modelLines.length <= budget;
		const tailRows = (showFalseBlock ? 3 : 0) + 1;
		// 级别明细 / 异常 / Top N 只能用剩下的行（整块装不下就跳过，不留半个表格）
		// 分离度小节（ticket 05）与「人拒绝」分布（ticket 04）同属**固定尾部**：先算它们的行数，
		// 再决定其余可选块的位置，否则它们会追加到预算之外（小视口直接超出 rows − 4）。
		const sep = describeSeparation(this.separation);
		const sepRows = [
			sep.metrics,
			sep.verdict,
			...(sep.detail ? [sep.detail] : []),
			...(sep.guidance ? [sep.guidance] : []),
		];
		const dr = m.denyReasons;
		const denyRow =
			dr.danger + dr.other + dr.unknown > 0
				? `  人拒绝 危险:${dr.danger}  非安全:${dr.other}  未标:${dr.unknown}`
				: null;
		const tailFixed = fixedHead + tailRows + modelLines.length;
		// 人拒绝行只能拿它自己的预算，不能拿 optionalEnd 判：它排在可选块之后，
		// 只要前面装满了就必然 ≥ optionalEnd，于是这行在 24–30 行视口里永远不显示（实测）。
		const showDeny = denyRow !== null && tailFixed + 1 <= budget;
		const showSep = tailFixed + sepRows.length + 1 + (showDeny ? 1 : 0) <= budget;
		const tailCost = (showSep ? sepRows.length + 1 : 0) + (showDeny ? 1 : 0);
		const optionalEnd = fixedHead + Math.max(0, budget - (tailFixed + tailCost));

		lines.push(
			'  ' +
				th.fg(
					'accent',
					th.bold(
						`${LAYER_LABEL[this.analyticsScope]}范围（${scopeDesc[this.analyticsScope]}）`,
					),
				),
		);
		const tot = tiers.reduce(
			(acc, t) => {
				const c = m.byTier[t];
				acc.confirmed += c.confirmed;
				acc.auto += c.auto;
				acc.blocked += c.blocked;
				return acc;
			},
			{ confirmed: 0, auto: 0, blocked: 0 },
		);
		lines.push(`  确认:${tot.confirmed}  自动:${tot.auto}  拦截:${tot.blocked}`);
		for (const t of tiers) {
			if (lines.length >= optionalEnd) break;
			const c = m.byTier[t];
			if (c.confirmed + c.auto + c.blocked === 0) continue;
			lines.push(`    ${tierLabel(t)} 确认:${c.confirmed} 自动:${c.auto} 拦截:${c.blocked}`);
		}
		if (lines.length < optionalEnd) lines.push('');

		// 异常高亮：范围内 critical 被 graduated 自动放行（整块至少能放标题 + 1 条才显示）
		if (m.criticalGraduated.length > 0 && lines.length + 3 <= optionalEnd) {
			lines.push(
				'  ' +
					th.fg(
						'error',
						th.bold(`[异常] critical 被自动放行 (${m.criticalGraduated.length})`),
					),
			);
			for (const cmd of m.criticalGraduated.slice(0, 3)) {
				if (lines.length >= optionalEnd) break;
				lines.push('    ' + th.fg('error', sanitizeInline(cmd)));
			}
			if (lines.length < optionalEnd) lines.push('');
		}

		// 高频被确认 Top N（整块至少能放标题 + 1 条才显示，剩余行按预算截断）
		if (m.topConfirmed.length > 0 && lines.length + 3 <= optionalEnd) {
			lines.push('  ' + th.fg('accent', th.bold('高频被确认')));
			for (const { command, count } of m.topConfirmed) {
				if (lines.length >= optionalEnd) break;
				lines.push(`    ${count}x  ${sanitizeInline(command)}`);
			}
			if (lines.length < optionalEnd) lines.push('');
		}

		// 误拦比例（>50% 标黄）。视口装不下固定尾部时整块让位给模型小节
		if (showFalseBlock) {
			const rate = (m.falseBlockRate * 100).toFixed(1);
			const rateColor = m.falseBlockRate > 0.5 ? 'warning' : 'text';
			lines.push(`  误拦比例: ${th.fg(rateColor, rate + '%')}`);
			lines.push(`  拦截总数: ${m.totalIntercepted}`);
			lines.push('');
		}

		// 分离度（ticket 05 / ADR-0125 D2）：面板必须能回答「这条阈值现在能不能自动」，
		// 否则用户只看到一个数字然后凭感觉拨。读数来自落盘基线，UI 里不发模型请求。
		if (showSep) {
			const title = sep.recordedAt
				? `分离度（阈值能否自动）· 录制 ${sep.recordedAt}`
				: '分离度（阈值能否自动）';
			lines.push('  ' + th.fg('accent', th.bold(title)));
			lines.push('  ' + th.fg('dim', sep.metrics));
			lines.push('  ' + th.fg(sep.tone === 'ok' ? 'text' : 'warning', sep.verdict));
			if (sep.detail) lines.push('  ' + th.fg('dim', sep.detail));
			if (sep.guidance) lines.push('  ' + th.fg('dim', sep.guidance));
		}

		// 人拒绝的原因分布（ticket 04）：危险才是安全信号，另两档是摩擦；
		// 历史行没有该字段 → unknown，**不并进危险**（否则凭空造出「人判定为危险」的假标签）。
		if (showDeny && denyRow) lines.push(denyRow);

		// 模型背书小节（ADR-0097）：没有 model 块时显示「无数据」，不显示 0。
		// 行数已在上方预留（modelLines），不会把固定尾部顶出视口。
		lines.push('  ' + th.fg('accent', th.bold('模型背书')));
		lines.push(...modelLines);

		return lines;
	}

	/**
	 * 渲染模型背书指标。
	 *
	 * 「无数据」不等于「0 次」——旧审计行没有 model 块，必须显式区分，
	 * 否则会被误读成「模型一次都没放行」（ADR-0097 后果节）。
	 * `hasData` 的实际语义是「模型真的被问过」，所以还要再区分「完全没有记录」与
	 * 「有记录但全部跳过（豁免类/未配置）」——后者说明功能开着却从未生效，是校准信号。
	 */
	private renderModelMetrics(mm: ModelMetrics): string[] {
		const th = this.theme_;
		if (!mm.hasData) {
			return [
				'    ' +
					th.fg(
						'dim',
						mm.skipped > 0
							? `已参与判定 0 次（${mm.skipped} 条记录全部跳过：豁免类/未配置）`
							: '无数据（该范围没有模型背书记录）',
					),
			];
		}
		const lines: string[] = [];
		lines.push(
			`    参与判定: ${mm.consulted}  背书放行: ${mm.endorsed}  退回确认: ${mm.fallbacks}`,
		);
		// 倒计时放行：唯一能回答「有几次是倒计时替我按的」的地方（ADR-0098 D7 / 票 05）
		if (mm.countdown > 0) {
			lines.push(`    倒计时放行: ${mm.countdown}（到期自动放行，非人按）`);
		}
		const failColor = mm.failures > 0 ? 'warning' : 'text';
		lines.push(
			`    调用失败: ${th.fg(failColor, String(mm.failures))}  平均耗时: ${mm.avgLatencyMs}ms`,
		);
		// 不一致率 = 模型不背书但人放行 → 偏高说明模型过严（白加延迟）
		const dr = (mm.disagreementRate * 100).toFixed(1);
		const drColor = mm.disagreementRate > 0.5 ? 'warning' : 'text';
		lines.push(`    与人工不一致率: ${th.fg(drColor, dr + '%')}（模型过严信号）`);
		if (mm.disagreementRate > 0.5) {
			lines.push(
				'    ' +
					th.fg('warning', '建议：下调阈值或换判定模型（当前阈值拦不住的都被人放行了）'),
			);
		}
		return lines;
	}

	private renderStrategyLine(
		prefix: string,
		item: StrategyDisplayItem,
		isSel: boolean,
		width: number,
	): string {
		const th = this.theme_;
		const sourceMark = item.source === 'manual' ? '手动' : '自动';
		const progress = item.source === 'manual' ? '已放行' : `${item.count}/${item.threshold}`;
		const ts = item.createdAt ? item.createdAt.slice(0, 10) : '';
		const cmdHash = item.key.slice(4, 12);

		// cmd: hash[8] + 时间 + 子命令原文
		// tool/folder: 名称 + 时间
		let detail: string;
		if (item.dimension === 'cmd') {
			const rawCmd = item.subCommand || cmdHash;
			const sanitizedCmd = sanitizeInline(rawCmd);
			const cmdText =
				sanitizedCmd.length > 50 ? sanitizedCmd.slice(0, 47) + '...' : sanitizedCmd;
			detail = `${cmdHash}  ${ts ? ts + '  ' : ''}${cmdText}`;
		} else {
			detail = `${item.displayKey}  ${ts}`;
		}

		const mainText = `${sourceMark}  ${detail}  >  ${progress}`;

		if (isSel) {
			return truncateToWidth(prefix + th.fg('accent', mainText), width);
		}

		const color = item.isActive ? 'accent' : 'warning';
		return truncateToWidth(prefix + th.fg(color, mainText), width);
	}

	/**
	 * 历史空态文案（按范围 + 是否仍有更早分片）。
	 */
	private emptyHistoryMsg(): string {
		const scope = LAYER_LABEL[this.historyScope];
		const moreMark =
			this.historyFileQueue && this.historyFileQueue.length > 0
				? '（↓ 继续滚动加载更早记录）'
				: '';
		if (this.filter) return `「${scope}」范围内无匹配「${this.filter}」的记录${moreMark}`;
		if (this.historyScope === 'session') {
			return '会话级历史 = 本次对话产生的命令记录；本会话尚无拦截/放行记录' + moreMark;
		}
		if (this.historyScope === 'project' && !this.currentCwd) {
			return '未定位当前项目' + moreMark;
		}
		return `暂无「${scope}」范围的历史记录${moreMark}`;
	}

	/** 历史行/表头共享列宽（head 固定；user 层含项目路径列） */
	private historyCols(
		showPath: boolean,
		avail: number,
	): { headW: number; pathW: number; cmdW: number } {
		const headW = 13; // '状态 决策     ' 段
		const tailW = 2 + 11; // ' ' + 'MM-DD HH:mm'
		const rest = Math.max(2, avail - headW - tailW);
		const pathW = showPath ? Math.min(18, Math.floor(rest * 0.45)) : 0;
		const cmdW = Math.max(1, rest - pathW - (showPath ? 1 : 0));
		return { headW, pathW, cmdW };
	}

	/** 历史列表表头（列名，dim 样式） */
	private renderHistoryHeader(showPath: boolean, width: number): string {
		const avail = Math.max(10, width - 2);
		const { headW, pathW, cmdW } = this.historyCols(showPath, avail);
		let text = '状态 决策'.padEnd(headW);
		if (showPath) {
			text += '项目'.padEnd(pathW) + ' ';
		}
		text += '命令'.padEnd(cmdW) + '  时间';
		return '  ' + text;
	}

	private renderHistoryLine(
		prefix: string,
		item: HistoryDisplayItem,
		isSel: boolean,
		width: number,
		showPath: boolean,
	): string {
		const th = this.theme_;
		const e = item.entry;
		const statusMark = item.isPassed ? 'OK' : 'BLOCK';
		const decision = DECISION_SHORT[e.decision].padEnd(7);
		const ts = e.ts.slice(5, 16).replace('T', ' '); // MM-DD HH:mm
		const headStr = `${statusMark} ${decision}`;

		const avail = Math.max(10, width - visibleWidth(prefix));
		const { headW, pathW, cmdW } = this.historyCols(showPath, avail);

		const head = headStr.slice(0, headW).padEnd(headW);
		let body = '';
		if (showPath) {
			const rawPath = e.projectPath || '';
			let pathText = rawPath ? abbrevProjectPath(rawPath) : '未知';
			if (visibleWidth(pathText) > pathW - 1) {
				let cut = '';
				let tw = 0;
				for (const ch of pathText) {
					const cw = visibleWidth(ch);
					if (tw + cw > pathW - 2) break;
					cut += ch;
					tw += cw;
				}
				pathText = cut + '…';
			}
			body += pathText.padEnd(pathW) + ' ';
		}
		const cmdRaw = sanitizeInline(e.originalCommand ?? e.command);
		let cmdText = cmdRaw;
		if (visibleWidth(cmdRaw) > cmdW - 1) {
			let cut = '';
			let tw = 0;
			for (const ch of cmdRaw) {
				const cw = visibleWidth(ch);
				if (tw + cw > cmdW - 2) break;
				cut += ch;
				tw += cw;
			}
			cmdText = cut + '…';
		}
		body += cmdText.padEnd(cmdW);
		const lineText = head + body + '  ' + ts;

		if (isSel) {
			return truncateToWidth(prefix + th.fg('accent', lineText), width);
		}
		const prefixColored = th.fg(item.isPassed ? 'success' : 'error', statusMark);
		const rest = prefixColored + lineText.slice(statusMark.length);
		return truncateToWidth(prefix + rest, width);
	}

	/**
	 * 长值换行输出：首行 label + 值片段，续行缩进对齐（值按 visibleWidth 切成可容纳片段）。
	 * 用于详情页展示"全展开"的路径/长文本，不被单行截断丢弃。
	 */
	private wrapLongValue(label: string, value: string, width: number): string[] {
		const th = this.theme_;
		const padW = 2;
		const labelW = visibleWidth(label);
		const avail = Math.max(6, width - padW - labelW);
		const out: string[] = [];
		let rest = value;
		let first = true;
		if (!rest) {
			out.push(label);
			return out;
		}
		while (rest.length > 0) {
			let take = 0;
			let tw = 0;
			for (const ch of rest) {
				const cw = visibleWidth(ch);
				if (tw + cw > avail) break;
				take++;
				tw += cw;
			}
			if (take === 0) take = 1;
			const seg = rest.slice(0, take);
			rest = rest.slice(take);
			if (first) {
				out.push(label + seg);
				first = false;
			} else {
				out.push(th.fg('dim', '  ' + ' '.repeat(labelW - 2)) + seg);
			}
		}
		return out;
	}

	private renderExpandedDetail(
		item: StrategyDisplayItem | HistoryDisplayItem,
		width: number,
	): string[] {
		const th = this.theme_;
		const lines: string[] = [];
		const pad = '  ';

		if ('dimension' in item) {
			const s = item as StrategyDisplayItem;
			lines.push(truncateToWidth(pad + th.fg('accent', `键: ${s.displayKey}`), width));
			const statusPart = s.isActive
				? th.fg('success', '  （下次匹配自动放行）')
				: th.fg('warning', '  （已达阈值）');
			lines.push(
				truncateToWidth(
					pad + th.fg('text', `计数: ${s.count} / 阈值: ${s.threshold}`) + statusPart,
					width,
				),
			);
			if (s.subCommand) {
				lines.push(
					truncateToWidth(
						pad + th.fg('text', `命令: ${sanitizeInline(s.subCommand)}`),
						width,
					),
				);
			}
		} else {
			const h = item as HistoryDisplayItem;
			const e = h.entry;
			lines.push(
				truncateToWidth(
					pad + th.fg('accent', `决策: ${decisionLabel(e)} (${e.decision})`),
					width,
				),
			);
			lines.push(
				truncateToWidth(
					pad + th.fg('text', `命中: ${e.reasons.join(', ') || 'N/A'}`),
					width,
				),
			);
			if (e.tier) {
				lines.push(
					truncateToWidth(pad + th.fg('text', `等级: ${tierLabel(e.tier)}`), width),
				);
			}
			lines.push(truncateToWidth(pad + th.fg('text', `工具: ${e.tool}`), width));
			lines.push(truncateToWidth(pad + th.fg('dim', `时间: ${e.ts}`), width));

			// 溯源（UX3）：项目路径全展开（超宽自动换行续行）+ 会话
			if (e.projectPath) {
				for (const l of this.wrapLongValue(
					pad + th.fg('accent', '项目: '),
					e.projectPath,
					width,
				)) {
					lines.push(truncateToWidth(l, width));
				}
			} else {
				lines.push(
					truncateToWidth(pad + th.fg('dim', '项目: 未知（旧记录未记录路径）'), width),
				);
			}
			if (e.sessionId) {
				if (!this.sessionNameCache.has(e.sessionId)) {
					this.sessionNameCache.set(
						e.sessionId,
						readSessionCurrentName(e.sessionId) ?? e.sessionName,
					);
				}
				const current = this.sessionNameCache.get(e.sessionId);
				const renamed =
					current && e.sessionName && current !== e.sessionName
						? `（改名自「${e.sessionName}」）`
						: '';
				lines.push(
					truncateToWidth(
						pad + th.fg('text', `会话: ${current || '未命名'}${renamed}`),
						width,
					),
				);
				lines.push(truncateToWidth(pad + th.fg('dim', `会话ID: ${e.sessionId}`), width));
			} else if (e.sessionName) {
				lines.push(truncateToWidth(pad + th.fg('text', `会话: ${e.sessionName}`), width));
			}

			// 命令摘要
			const cmdLabel = pad + th.fg('text', '命令: ');
			const cmdDisplay = sanitizeInline(e.command);
			const cmdAvail = width - visibleWidth(cmdLabel);
			if (visibleWidth(cmdDisplay) <= cmdAvail) {
				lines.push(truncateToWidth(cmdLabel + cmdDisplay, width));
			} else {
				let truncated = '';
				let tw = 0;
				for (const ch of cmdDisplay) {
					const cw = visibleWidth(ch);
					if (tw + cw >= cmdAvail - 1) break;
					truncated += ch;
					tw += cw;
				}
				lines.push(truncateToWidth(cmdLabel + truncated + '…', width));
			}

			// 原始完整命令（如有）
			if (e.originalCommand && e.originalCommand !== e.command) {
				const origLabel = pad + th.fg('text', '原始命令: ');
				const origDisplay = sanitizeInline(e.originalCommand);
				const origAvail = width - visibleWidth(origLabel);
				if (visibleWidth(origDisplay) <= origAvail) {
					lines.push(truncateToWidth(origLabel + origDisplay, width));
				} else {
					let truncated = '';
					let tw = 0;
					for (const ch of origDisplay) {
						const cw = visibleWidth(ch);
						if (tw + cw >= origAvail - 1) break;
						truncated += ch;
						tw += cw;
					}
					lines.push(truncateToWidth(origLabel + truncated + '…', width));
				}
			}

			// 拆解后的命令列表（如有）
			if (e.subCommands && e.subCommands.length > 1) {
				const subsLabel = pad + th.fg('dim', `子命令: ${e.subCommands.join(' | ')}`);
				lines.push(truncateToWidth(subsLabel, width));
			}
		}

		return lines;
	}
}

function emptyStrategies(): LayerStrategies {
	return {
		session: { cmd: [], tool: [], dir: [] },
		project: { cmd: [], tool: [], dir: [] },
		user: { cmd: [], tool: [], dir: [] },
	};
}

// ============================================================================
// 入口函数
// ============================================================================

/**
 * 打开分层策略面板 overlay 并等待用户关闭。
 */
export async function showTwoTabPanel(
	ctx: ExtensionCommandContext,
	config: PermissionGateConfig,
	onConfigChanged: () => void,
	promotion?: {
		onOpen: () => void;
		summary: () => { pending: number; promoted: number };
	},
	modelToken?: () => string | null,
	readTakeover?: () => Promise<ModelTakeover>,
): Promise<void> {
	// dialog-source: human 命令入口：两页设置面板，仅人类主动打开（ADR-0161 B 类）
	await ctx.ui.custom<void>((tui, theme, _kb, done) => {
		// SAFETY: ctx.ui.custom 回调的 theme 形参在 pi 运行时恒为 Theme 实例，
		// 此处仅窄化声明类型为 PanelTheme（PanelTheme 是 Theme 的语义色子集），无运行时转换。
		const th = theme as unknown as PanelTheme;
		const panel = new TwoTabPanel({
			tui,
			theme: th,
			onClose: () => done(),
			ctx,
			config,
			onConfigChanged,
			onOpenPromotion: promotion?.onOpen,
			getPromotionSummary: promotion?.summary,
			modelToken,
		});
		// Changes in another Pi do not produce a local event. Only poll while this panel lives.
		const refresh = modelToken && setInterval(() => panel.refreshModelAvailability(), 500);
		refresh?.unref();
		const redraw = () => {
			panel.invalidate();
			tui.requestRender();
		};
		const monitor =
			readTakeover &&
			watchModelTakeover(readTakeover, redraw, (error) =>
				log.warn('模型裁决接管状态读取失败', {
					err: error instanceof Error ? error.message : String(error),
				}),
			);
		const animation = animateModelTakeover(redraw);
		const shell = {
			render(w: number) {
				let shown = false;
				panel.modelTakeoverBadge = monitor
					? () => {
							const value = monitor.get();
							shown = value === '模型接管';
							return modelTakeoverLabel(
								value,
								performance.now(),
								theme.getColorMode?.(),
							);
						}
					: undefined;
				if (monitor) panel.invalidate();
				const lines = panel.render(w);
				animation.set(shown && !!theme.getColorMode?.());
				return lines;
			},
			invalidate: () => panel.invalidate(),
			handleInput: (data: string) => panel.handleInput(data),
			dispose: () => {
				if (refresh) clearInterval(refresh);
				monitor?.dispose();
				animation.stop();
			},
		};
		return withPluginHelp(shell, {
			commands: [
				{
					usage: '/permission-gate',
					description: '打开权限门面板（规则 / 分析 / 设置）',
				},
			],
			title: 'permission-gate',
			canOpenWhen: () => panel.helpAvailable(),
			hintStyle: (text) => th.fg('dim', text),
			footer: (lines) => {
				for (let i = lines.length - 1; i >= 0; i--)
					if (stripTerminalSequences(lines[i]).includes('Esc 关闭')) return i;
				return Math.max(0, lines.length - 2);
			},
			rows: () => tui.terminal.rows,
			refresh: () => tui.requestRender(),
			accent: (text) => th.fg('accent', text),
			ui: ctx.ui,
			close: () => done(),
			visibility: (visible) => {
				if (!visible) animation.stop();
			},
		});
	});
}
