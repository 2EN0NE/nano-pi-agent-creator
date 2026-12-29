/**
 * permission-gate — 阻断确认树（ADR-0030）
 *
 * 危险命令拦截窗口：两层命令树（根 = 完整命令，叶子 = 拆解的子命令）。
 * 树节点前颜色小点提示风险（critical→红 / warning→黄 / info→强调 / 无风险→白）。
 * 放行/拒绝是整条命令的会话级语义，不改写命令；叶子详情页展示风险判断到最小粒度。
 *
 * 键位：↑↓ 导航 · ←→ 叶子详情进出 · alt+←→ 折叠 · a 添加为策略 · ctrl+shift+O 展开全貌 · enter 放行 · esc 拒绝。
 * 拒绝后先显示「已记住什么」结果页（ADR-0099 D6），任意键关闭、← 收窄为仅这一条命令。
 *
 * 命令过长被单行截断时，ctrl+shift+O 展开为多行全貌（主命令与子命令详情均适用），
 * 展开后内容超出视口高度用 ↑↓ 滚动查看。
 */

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
	isKeyRepeat,
	matchesKey,
	parseKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import { topBorder } from '@zenone/pi-tui-helpers';
import type { DangerTier } from './config.js';
import { parseBashCommand } from './bash-parser.js';
import { TIER_SCOPE, type StrategyScope } from './scopes.js';
import {
	RULE_WIDTHS,
	WIDTH_CN,
	defaultWidth,
	describeMatches,
	widthAllowed,
	widthOptionsFor,
	type RuleWidth,
} from './rule-shape.js';
import type { TierHit } from './tiering.js';
import { panelRows } from './panel-layout.js';

export interface ConfirmTreeLeaf {
	cmd: string;
	tier: DangerTier | null;
	reasons: string[];
	/** 结构化命中明细（弹窗详情逐条展示；缺失时回退 reasons 单行） */
	hits?: TierHit[];
}

/**
 * 确认结果。
 *
 * - `allow` / `deny`：人按的放行 / 拒绝。`deny` 是**默认档（记「危险」）**，
 *   `deny-unwanted` / `deny-mistake` 是另两档原因的主动标注（ticket 04 / ADR-0125 D5）——
 *   三档都是**一次按键**，默认不多一步。
 * - `allow-countdown` / `deny-countdown`：倒计时到期触发（等价 enter / esc），
 *   单独成值是为了让审计能区分「人按的」与「倒计时替他按的」（ADR-0098 D5）。
 */
export type ConfirmTreeDecision =
	| 'allow'
	| 'deny'
	| 'deny-danger'
	| 'deny-unwanted'
	| 'deny-mistake'
	| 'allow-countdown'
	| 'deny-countdown';

/** 持久化层级（定义在 scopes.ts，与 graduated 沉淀层级共用同一张表） */
export type { StrategyScope };

/**
 * 「添加为策略」的执行结果。
 *
 * `ok=false` 必须带 `error`（人话原因，结果页原样展示）。`movedFrom` 表示这次不是新增，
 * 而是把同一子命令的策略从旧层级移到了 `scope`（移动语义，不是重复添加）。
 */
export interface AddStrategyResult {
	ok: boolean;
	scope: StrategyScope;
	error?: string;
	movedFrom?: StrategyScope;
	/**
	 * 同层级只换了覆盖范围：旧宽度键已被替换（结果页说「已更新范围」而不是「已加入」）。
	 *
	 * 键里编码了宽度（ADR-0099 D1），同层换范围 = 新键 + 删旧键；不报出这次替换，
	 * 用户会以为只是又添了一条，看不到旧规则已失效。
	 */
	replacedWidth?: { from: RuleWidth; to: RuleWidth };
	/** 部分成功：目标层已写入、源层未清除（此时 `ok=true`，策略已在 `scope` 生效） */
	partial?: boolean;
	/** 本次规则的覆盖范围（ADR-0099；结果页要显示"会命中什么"） */
	width?: RuleWidth;
}

/**
 * 倒计时设置（ADR-0098）：仅 countdown 模式且模型**已背书**时提供。
 * 到期 = 等价 enter（放行整条命令）；任一按键立即取消。
 */
export interface CountdownOptions {
	/** 总秒数（已由 clampCountdownSeconds 夹紧） */
	seconds: number;
	/**
	 * 到期执行哪一侧（ADR-0100 D2）：缺省 `approve`（等价 enter 放行）。
	 * `deny` = 到期拒绝整条命令；两者都只由**同一次**模型判定驱动，不会并存。
	 */
	side?: 'approve' | 'deny';
	/** 可选标签（例如「模型背书 0.95」），渲染在倒计时文案前 */
	label?: string;
	allowed?: () => boolean;
}

/**
 * 「添加为策略」回调。返回 void 视为成功（兼容旧调用方）；返回结果时由确认树渲染结果页。
 * `previousScope` 是该子命令已在本次确认树中标记过的层级（重复按 `a` 时非空）。
 */
export type AddStrategyHandler = (
	leaf: ConfirmTreeLeaf,
	scope: StrategyScope,
	previousScope: StrategyScope | undefined,
	width: RuleWidth,
) => AddStrategyResult | void;

/** 层级展示顺序（同时也是「可沉淀上限」的由低到高顺序；上限表见 scopes.ts） */
const SCOPE_ORDER: StrategyScope[] = ['session', 'project', 'user'];

/** 层级短名（叶子标记/结果页用，纯文本单宽） */
const SCOPE_SHORT: Record<StrategyScope, string> = {
	session: '会话',
	project: '项目',
	user: '用户',
};

/** 该危险等级允许沉淀的层级（自低到高）；无风险按 info 处理 */
export function scopesForTier(tier: DangerTier | null): StrategyScope[] {
	const capIndex = SCOPE_ORDER.indexOf(TIER_SCOPE[tier ?? 'none']);
	return SCOPE_ORDER.slice(0, capIndex + 1);
}

/** 主题窄化（对齐 TwoTabPanel 的 PanelTheme 语义色子集） */
export interface ConfirmTreeTheme {
	fg: (c: string, t: string) => string;
	bold: (s: string) => string;
}

/** 危险等级 → 中文说明（详情页） */
const TIER_CN: Record<DangerTier, string> = {
	critical: 'critical（危险）',
	warning: 'warning（警告）',
	info: 'info（提示）',
};

/** 命中理由 → 中文说明（详情页） */
const REASON_CN: Record<string, string> = {
	credential: '敏感凭证',
	'system-dir-write': '系统目录写入',
	'system-dir-read': '系统目录读取',
	destructive: '破坏性命令',
	'permission-related': '权限相关',
	pattern: '匹配拦截模式',
	graduated: '已放行策略',
	manual: '手动策略',
};

/** 内置命中来源标签（口径甲：按规则层区分内置清单 vs 拦截模式） */
const BUILTIN_KIND_CN: Record<string, string> = {
	destructive: '危险命令',
	'permission-related': '权限命令',
	credential: '敏感凭证',
	'system-dir-write': '系统目录写入',
	'system-dir-read': '系统目录读取',
};

/** 命中来源标签：[内置·xx] 或 [拦截模式] */
function hitSourceLabel(hit: TierHit): string {
	if (hit.source === 'pattern') return '[拦截模式]';
	const kind = BUILTIN_KIND_CN[hit.reason] ?? REASON_CN[hit.reason] ?? hit.reason;
	return `[内置·${kind}]`;
}

/** 持久化层级 → 中文说明（级别选择子视图） */
const SCOPE_CN: Record<StrategyScope, string> = {
	session: '会话（本次对话结束失效）',
	project: '项目（当前项目持久）',
	user: '用户（全局持久）',
};

/** 持久化层级 → 作用域说明（结果页：告诉用户“加了之后到底能管到哪里”） */
const SCOPE_EFFECT: Record<StrategyScope, string> = {
	session: '作用域：本次对话内，跨 /reload 保留（30 天过期清理）',
	project: '作用域：当前项目，跨会话保留',
	user: '作用域：所有项目，全局生效',
};

/** 颜色小点：风险等级 → theme 色名 */
export function confirmDotColor(tier: DangerTier | null): 'error' | 'warning' | 'accent' | 'text' {
	if (tier === 'critical') return 'error';
	if (tier === 'warning') return 'warning';
	if (tier === 'info') return 'accent';
	return 'text';
}

/** 危险等级短标签（纯文本单宽） */
export function confirmTierLabel(tier: DangerTier | null): string {
	if (!tier) return '';
	const short: Record<DangerTier, string> = {
		critical: 'crit',
		warning: 'warn',
		info: 'info',
	};
	return `[${short[tier]}]`;
}

/** 清理命令文本中的控制字符/换行，避免渲染错位 */
export function sanitizeCommand(s: string): string {
	return s.replace(/\r?\n/g, ' ').replace(/\t/g, ' ').trim();
}

/**
 * 阻断确认树组件（headless 可测）。
 * render(width) 返回行数组；handleInput(data) 处理键位，决策时调用 onDone。
 */
export class ConfirmTree {
	private cursor = 0;
	private collapsed = false;
	private detailLeaf = -1;
	private scopeSelect = false;
	private scopeCursor = 0;
	/** 两栏页的焦点：持久化层级 / 覆盖范围（ADR-0099） */
	private widthCursor = 0;
	private widthOptions: RuleWidth[] = [];
	private widthFocus: 'scope' | 'width' = 'scope';
	/** 结果页要展示"会命中/不受影响"，需要 cwd 归一形状 */
	private readonly cwd: string;
	private scrollOffset = 0;
	/** 本次确认树内已加策略的叶子（leafIndex → scope），渲染标记 + 重复添加时预选 */
	private readonly addedScopes = new Map<number, StrategyScope>();
	/** 非空时渲染「添加为策略」结果页（任意键返回树） */
	private addResult: AddStrategyResult | null = null;
	/**
	 * 非空时渲染「已记住这次拒绝」结果页（ADR-0099 D6）。
	 * 拒绝会**自动**建立确定性否决，所以必须当场告知记住了什么、能拦多大范围。
	 */
	private denyResult: { narrowed: boolean } | null = null;
	/**
	 * 倒计时剩余秒数（0 = 未启用/已结束）。
	 * **必须**在构造器体内初始化：ES2022 的字段初始化早于参数属性赋值，
	 * 写成字段初始化器会在 `this.countdown` 还是 undefined 时求值（实测踩过）。
	 */
	private countdownRemaining: number;
	/** 倒计时是否仍在跑（任一按键即取消） */
	private countdownActive: boolean;
	private countdownTimer?: ReturnType<typeof setInterval>;
	/** ctrl+shift+O 展开全貌（命令多行换行展示） */
	private expanded = false;
	/** 展开态下的垂直滚动偏移（↑↓ 调整） */
	private scroll = 0;
	/** 展开态最大滚动偏移（由最近一次 render 计算，供 handleInput 收口） */
	private scrollMax = 0;

	private readonly leafCount: number;
	private readonly maxIndex: number;
	private readonly maxVisibleLeaves: number;
	/** 当前子视图（按光叶子 tier 裁剪）可选层级；由 openScopeSelect 填充 */
	private scopeOptions: StrategyScope[] = [];
	/** 默认沉淀层级（配置项），被 tier 上限夹紧后使用 */
	private readonly defaultScope: StrategyScope;

	constructor(
		private readonly fullCommand: string,
		private readonly leaves: ConfirmTreeLeaf[],
		private readonly tui: {
			requestRender: () => void;
			terminal?: { rows?: number; columns?: number };
		},
		private readonly theme: ConfirmTreeTheme,
		private readonly onDone: (r: ConfirmTreeDecision | null) => void,
		defaultScope: StrategyScope = 'session',
		private readonly onAddStrategy?: AddStrategyHandler,
		private modelNote?: string,
		private readonly countdown?: CountdownOptions,
		cwd = '',
		/** 拒绝结果页「← 收窄到 exact」的落盘回调（缺席 = 不提供收窄入口） */
		private readonly onNarrowVeto?: () => void,
	) {
		this.cwd = cwd;
		this.leafCount = leaves.length;
		this.maxIndex = leaves.length;
		this.defaultScope = defaultScope;
		this.countdownRemaining = countdown?.seconds ?? 0;
		this.countdownActive = (countdown?.seconds ?? 0) > 0;
		// 叶子可视窗口：面板总高必须 ≤ 视口，否则提示行（enter 放行 / esc 拒绝）被顶出屏幕。
		// overhead = 标题(1) + 根(1) + 滚动指示(1) + 空行(1) + 提示行(1) = 5
		// 模型建议行（ADR-0097）是**额外**一行，必须从叶子预算里扣掉，否则总高 = rows + 1。
		const rows = this.tui.terminal?.rows || 24;
		this.maxVisibleLeaves = Math.max(3, rows - 5 - (modelNote ? 1 : 0));

		if (this.countdownActive) {
			this.countdownTimer = setInterval(() => this.tickCountdown(), 1000);
			// 不让一个待确认框的计时器把进程钉住（测试/退出场景）
			// SAFETY: Node 的 setInterval 返回 Timeout（带 unref），而 lib.dom 的类型把它声明成
			// number；这里只做「有 unref 就调用」的可选探测，不对字段形态做任何其他假设。
			const t = this.countdownTimer as unknown as { unref?: () => void };
			if (typeof t?.unref === 'function') t.unref();
		}
	}

	/** 倒计时是否仍在跑（供调用方/测试观测） */
	get isCountdownActive(): boolean {
		return this.countdownActive;
	}

	/** 取消倒计时（不结算）：用户任何输入、以及外部 abort 都走这里 */
	clearCountdown(): void {
		this.countdownActive = false;
		if (this.countdownTimer) {
			clearInterval(this.countdownTimer);
			this.countdownTimer = undefined;
		}
	}

	/**
	 * 走一秒钟。到 0 → **等价 enter**：放行整条命令（ADR-0098）。
	 * 独立成公开方法是为了 headless 测试能确定性地推进时间。
	 */
	tickCountdown(): void {
		if (!this.countdownActive) return;
		if (this.countdown?.allowed?.() === false) {
			this.modelNote = '模型结果已失效；仍需人工应答';
			this.clearCountdown();
			this.tui.requestRender();
			return;
		}
		this.countdownRemaining -= 1;
		if (this.countdownRemaining > 0) {
			this.tui.requestRender();
			return;
		}
		this.clearCountdown();
		// 到期执行本侧动作（ADR-0100）：放行侧等价 enter，拒绝侧等价 esc
		this.finish(this.countdown?.side === 'deny' ? 'deny-countdown' : 'allow-countdown');
	}

	private finish(r: ConfirmTreeDecision | null): void {
		this.clearCountdown();
		this.onDone(r);
	}

	/**
	 * 进入「添加为策略」的层级选择子视图。
	 *
	 * 选项按**该叶子自身的危险等级**裁剪（ADR-0085：critical 只能沉淀到会话级），
	 * 默认项是配置的「默认沉淀级别」被上限夹紧后的结果；重复按 `a` 时预选已加过的层级。
	 */
	private openScopeSelect(leafIndex: number): void {
		const leaf = this.leaves[leafIndex];
		const allowed = scopesForTier(leaf.tier);
		const existing = this.addedScopes.get(leafIndex);
		const fallback = allowed.includes(this.defaultScope)
			? this.defaultScope
			: allowed[allowed.length - 1];
		const preferred = existing && allowed.includes(existing) ? existing : fallback;
		this.scopeOptions = [preferred, ...allowed.filter((s) => s !== preferred)];
		this.scopeCursor = 0;

		// 覆盖范围（ADR-0099）：可选项按 tier 白名单裁剪，默认按 tier 反向取值
		const widths = widthOptionsFor(leaf.tier);
		const preferredWidth = defaultWidth(leaf.tier);
		// 顺序固定为"从窄到粗"（用户按 ↓ 时直觉上是变粗），只是把光标放在默认档上
		this.widthOptions = widths;
		this.widthCursor = Math.max(0, widths.indexOf(preferredWidth));
		this.widthFocus = 'scope';
		this.scopeSelect = true;
		this.tui.requestRender();
	}

	/** 保证光标（根或当前叶子）落在可视窗口内，滚动 offset 随之调整。 */
	private ensureCursorVisible(): void {
		if (this.cursor === 0 || this.leafCount === 0) {
			this.scrollOffset = 0;
			return;
		}
		const leafIdx = this.cursor - 1;
		if (leafIdx < this.scrollOffset) {
			this.scrollOffset = leafIdx;
		} else if (leafIdx >= this.scrollOffset + this.maxVisibleLeaves) {
			this.scrollOffset = leafIdx - this.maxVisibleLeaves + 1;
		}
	}

	render(width: number): string[] {
		const th = this.theme;

		// 级别选择子视图（a 键触发）
		if (this.scopeSelect) {
			return this.renderScopeSelect(width);
		}

		// 添加为策略的结果页（任意键返回树）
		if (this.addResult) {
			return this.renderAddResult(width, this.addResult);
		}

		// 拒绝后的结果页（任意键关闭）
		if (this.denyResult) {
			return this.renderDenyResult(width, this.denyResult);
		}

		const title = th.fg('error', topBorder('── Permission Gate · DANGER ', width));
		const body = this.buildBody(width);
		// 模型建议行（ADR-0097）：仅当模型参与过（背书/未背书/不可用）才出现。
		// 这是“推荐”的呈现位：模型永不自行拒绝，只在此处提供决策参考。
		const note = this.modelNote
			? [truncateToWidth(th.fg('warning', `  ${this.modelNote}`), width)]
			: [];

		// 非展开态：保持原有布局（标题 + 内容 + 空行 + 提示行）
		if (!this.expanded) {
			return [title, ...body, ...note, '', this.renderHint(width)];
		}

		// 展开态：标题 + 提示行固定，中间内容区可垂直滚动（↑↓）；
		// 模型建议行同样占一行视口，必须扣掉（否则总高 = rows + 1）。
		const rows = this.tui.terminal?.rows || 24;
		const viewport = Math.max(3, rows - 2 - note.length);
		const maxScroll = Math.max(0, body.length - viewport);
		// 不回写 this.scroll（偏移完全由 handleInput 收口）；这里仅缓存上界供其 clamp
		this.scrollMax = maxScroll;
		const scroll = Math.max(0, Math.min(this.scroll, maxScroll));
		const visible = body.slice(scroll, scroll + viewport);
		const range =
			maxScroll > 0 ? `  (${scroll + 1}-${scroll + visible.length}/${body.length})` : '';
		return [title, ...visible, ...note, this.renderHint(width, range)];
	}

	/**
	 * 渲染命令文本：非展开态单行截断；展开态按宽度换行展示全貌。
	 * prefix 为每行前缀（首行与续行等宽），color 仅作用于命令文本。
	 */
	private commandLines(opts: {
		prefix: string;
		cont: string;
		text: string;
		width: number;
		color?: (s: string) => string;
	}): string[] {
		const sanitized = sanitizeCommand(opts.text);
		if (!this.expanded) {
			return [
				truncateToWidth(
					opts.prefix + (opts.color ? opts.color(sanitized) : sanitized),
					opts.width,
				),
			];
		}
		const colored = opts.color ? opts.color(sanitized) : sanitized;
		const wrapWidth = Math.max(1, opts.width - visibleWidth(opts.prefix));
		const wrapped = wrapTextWithAnsi(colored, wrapWidth);
		return wrapped.map((line, i) =>
			truncateToWidth((i === 0 ? opts.prefix : opts.cont) + line, opts.width),
		);
	}

	/** 构建除标题/提示行之外的内容（根命令 + 叶子列表 / 详情页）。 */
	private buildBody(width: number): string[] {
		const th = this.theme;
		const lines: string[] = [];

		// ── 根节点（主命令）──
		const rootPrefix = this.cursor === 0 && this.detailLeaf < 0 && !this.expanded ? '> ' : '  ';
		lines.push(
			...this.commandLines({
				prefix: rootPrefix,
				cont: '  ',
				text: this.fullCommand,
				width,
				color: (s) => th.fg('accent', s),
			}),
		);

		// ── 叶子（列表视图）──
		if (this.detailLeaf < 0) {
			if (this.collapsed) {
				lines.push(
					truncateToWidth('  ' + th.fg('dim', `+ ${this.leafCount} 条子命令`), width),
				);
			} else if (this.expanded) {
				// 展开态：全部叶子逐条换行展示，超出视口由 viewport 滚动承载
				for (let i = 0; i < this.leafCount; i++) {
					const leaf = this.leaves[i];
					const isLast = i === this.leafCount - 1;
					const connector = isLast ? '└─ ' : '├─ ';
					// 展开态光标已冻结（↑↓ 仅滚动，不移动 cursor），不渲染误导性的 > 选中标记
					const selPrefix = '  ';
					const dot = th.fg(confirmDotColor(leaf.tier), '●');
					const label = confirmTierLabel(leaf.tier);
					const badge = this.addedBadge(i);
					// tier 标签前置到 connector 行（命令文本之前），避免命令换行后首行
					// 占满宽度时标签被整体截断（ADR-0084：标签必须始终可见）。
					const first =
						selPrefix +
						connector +
						dot +
						' ' +
						(label ? label + ' ' : '') +
						(badge ? badge.trim() + ' ' : '');
					const contIndent = ' '.repeat(visibleWidth(first));
					const cmdLines = this.commandLines({
						prefix: first,
						cont: contIndent,
						text: leaf.cmd,
						width,
					});
					lines.push(...cmdLines);
				}
			} else {
				this.ensureCursorVisible();
				const start = this.scrollOffset;
				const end = Math.min(start + this.maxVisibleLeaves, this.leafCount);
				for (let i = start; i < end; i++) {
					const leaf = this.leaves[i];
					const isLast = i === this.leafCount - 1;
					const connector = isLast ? '└─ ' : '├─ ';
					const selPrefix = this.cursor === i + 1 ? '> ' : '  ';
					const dot = th.fg(confirmDotColor(leaf.tier), '●');
					const label = confirmTierLabel(leaf.tier);
					const cmdText = sanitizeCommand(leaf.cmd);
					const badge = this.addedBadge(i);
					// 徽标与 tier 标签一样前置到命令文本之前（与展开态一致）：放在行尾会被
					// truncateToWidth 裁掉，而「加没加上」必须当场可见（ADR-0085 补充）。
					lines.push(
						truncateToWidth(
							selPrefix +
								connector +
								dot +
								' ' +
								(label ? label + ' ' : '') +
								(badge ? badge.trim() + ' ' : '') +
								cmdText,
							width,
						),
					);
				}
				if (this.leafCount > this.maxVisibleLeaves) {
					lines.push(
						th.fg('dim', `  (${start + 1}-${end}/${this.leafCount} 子命令，↑↓ 滚动)`),
					);
				}
			}
		}

		// ── 详情页（子命令详情）──
		if (this.detailLeaf >= 0) {
			const leaf = this.leaves[this.detailLeaf];
			lines.push('');
			lines.push(truncateToWidth('  ' + th.fg('text', th.bold('子命令详情')), width));
			const cmdPrefix = '  ' + th.fg('text', '命令: ');
			const cmdCont = ' '.repeat(visibleWidth(cmdPrefix));
			lines.push(
				...this.commandLines({
					prefix: cmdPrefix,
					cont: cmdCont,
					text: leaf.cmd,
					width,
					color: (s) => th.fg('text', s),
				}),
			);
			const tierText = leaf.tier ? TIER_CN[leaf.tier] : '无风险';
			lines.push(
				truncateToWidth(
					'  ' + th.fg(confirmDotColor(leaf.tier), `等级: ${tierText}`),
					width,
				),
			);

			// 命中明细：优先逐条（结构化 hits），否则回退旧扁平 reasons
			if (leaf.hits && leaf.hits.length > 0) {
				lines.push(truncateToWidth('  ' + th.fg('text', '命中:'), width));
				for (const hit of leaf.hits) {
					const label = hitSourceLabel(hit);
					const explain = sanitizeCommand(hit.explain);
					lines.push(
						truncateToWidth(
							'    ' +
								th.fg(confirmDotColor(hit.tier), label) +
								' ' +
								th.fg('text', explain),
							width,
						),
					);
				}
			} else if (leaf.reasons.length > 0) {
				const reasons = leaf.reasons.map((r) => REASON_CN[r] ?? r).join(', ');
				lines.push(truncateToWidth('  ' + th.fg('text', `命中: ${reasons}`), width));
			} else {
				lines.push(truncateToWidth('  ' + th.fg('text', '命中: N/A'), width));
			}

			// 解析该子命令，展示工具/路径/重定向（最小粒度风险判断）
			const parsed = parseBashCommand(leaf.cmd);
			if (parsed.ok && parsed.commands.length > 0) {
				const c = parsed.commands[0];
				if (c.commandName)
					lines.push(
						truncateToWidth('  ' + th.fg('text', `工具: ${c.commandName}`), width),
					);
				if (c.pathArguments.length > 0) {
					lines.push(
						truncateToWidth(
							'  ' + th.fg('text', `路径: ${c.pathArguments.join(', ')}`),
							width,
						),
					);
				}
				if (c.redirects.length > 0) {
					const rd = c.redirects
						.map((r) => `${r.target}(${r.direction === 'write' ? '写' : '读'})`)
						.join(', ');
					lines.push(truncateToWidth('  ' + th.fg('text', `重定向: ${rd}`), width));
				}
			}
		}

		return lines;
	}

	/** 叶子已加策略的标记（本次确认树内），空串表示未加 */
	private addedBadge(leafIndex: number): string {
		const scope = this.addedScopes.get(leafIndex);
		if (!scope) return '';
		return this.theme.fg('success', ` [+${SCOPE_SHORT[scope]}]`);
	}

	/**
	 * 「添加为策略」结果页（ADR-0085 补充：加没加上必须当场可见）。
	 * 不关闭确认树；任意键返回，叶子行随即带上 `[+层级]` 标记。
	 */
	private renderAddResult(width: number, r: AddStrategyResult): string[] {
		const th = this.theme;
		const body: string[] = [];
		const add = (s: string) => body.push(s);
		const scopeCn = SCOPE_CN[r.scope];
		const leaf = this.cursor > 0 ? this.leaves[this.cursor - 1] : this.leaves[0];

		if (r.ok && r.partial) {
			add(
				'  ' +
					th.fg(
						'warning',
						`[PART] 已加入「${scopeCn}」，但${r.movedFrom ? `「${SCOPE_CN[r.movedFrom]}」层` : '原层'}未清除`,
					),
			);
		} else if (r.ok) {
			let head = `[OK] 已加入「${scopeCn}」`;
			if (r.movedFrom) head = `[OK] 已从「${SCOPE_CN[r.movedFrom]}」移到「${scopeCn}」`;
			else if (r.replacedWidth)
				head = `[OK] 已更新「${scopeCn}」级范围（${WIDTH_CN[r.replacedWidth.from]} → ${WIDTH_CN[r.replacedWidth.to]}）`;
			add('  ' + th.fg('success', head));
		} else {
			add('  ' + th.fg('error', `[FAIL] 未能加入「${scopeCn}」`));
		}
		add('  ' + th.fg('text', `命令: ${sanitizeCommand(leaf?.cmd ?? '')}`));
		if (r.ok) {
			add('  ' + th.fg('text', SCOPE_EFFECT[r.scope]));
			if (r.width) {
				// 用户抱怨的正是"不知道粒度"：结果页必须回答"这条规则会命中什么"
				const preview = describeMatches(r.width, leaf?.cmd ?? '', this.cwd);
				add('  ' + th.fg('text', `覆盖范围：${WIDTH_CN[r.width]}`));
				add('  ' + th.fg('dim', `  会命中: ${preview.hit[0] ?? ''}`));
				add('  ' + th.fg('dim', `  不受影响: ${preview.miss[0] ?? ''}`));
			}
			add('  ' + th.fg('dim', '从下一次拦截起生效；本次仍需 enter 放行'));
		} else {
			add('  ' + th.fg('error', `原因: ${sanitizeCommand(r.error ?? '未知错误')}`));
		}
		// 视口预算（同 renderDenyResult）：标题 + 空行 + 提示行是必需的，装不下的整行跳过。
		// 不裁剪会在矮终端下把底部「任意键返回」挤出去，违反「总高 ≤ 视口」。
		const rows = panelRows(this.tui.terminal?.rows || 24);
		const budget = Math.max(1, rows - 3);
		return [
			th.fg(r.ok ? 'success' : 'error', topBorder('── Permission Gate · 添加为策略 ', width)),
			...body.slice(0, budget).map((l) => truncateToWidth(l, width)),
			'',
			truncateToWidth(th.fg('dim', '  任意键返回'), width),
		];
	}

	/**
	 * 拒绝后的原地结果页（ADR-0099 D6）：写明「已记住什么」与它能拦多大范围。
	 *
	 * 拒绝是**自动**为形状建立否决（审计派生），`rm -rf build` 会连带锁住整个目录族；
	 * 不告知就等于让用户在不知情下丢了一条可执行路径。只有 ← 收窄会改落盘（落到 exact）。
	 *
	 * 文案必须与实现同口径：否决的唯一消费点是 `decideEndorsement` 的 `veto` 参数——
	 * 命中即 `skip`（不背书，**照旧询问**，ADR-0098 D2），它**不会**替用户拒绝。
	 * 曾写成「下次直接拒绝」，用户按 esc 后再遇到同形状命令仍被询问，会误判保护已生效。
	 */
	private renderDenyResult(width: number, r: { narrowed: boolean }): string[] {
		const th = this.theme;
		// 面板实得行数（editor dock 占掉 4 行），不是整屏 rows：按整屏算预算会让
		// 底部「任意键关闭 / ← 收窄」提示行在小视口被裁掉（本页要修的正是这类问题）。
		const rows = panelRows(this.tui.terminal?.rows || 24);
		const w: RuleWidth = r.narrowed ? 'exact' : 'verb-target';
		const preview = describeMatches(w, this.fullCommand, this.cwd);

		const title = th.fg('warning', topBorder('── Permission Gate · 已记住这次拒绝 ', width));
		const body = [
			'  ' +
				th.fg(
					r.narrowed ? 'success' : 'text',
					r.narrowed
						? '[OK] 已收窄为「仅这一条命令」'
						: '[OK] 已为这类命令建立确定性否决（模型不再自动放行）',
				),
			'  ' + th.fg('text', `范围：${WIDTH_CN[w]}（本项目内派生）`),
			th.fg('dim', `  命中后不自动放行（模型）: ${preview.hit[0] ?? ''}`),
			th.fg('dim', `  不受影响: ${preview.miss[0] ?? ''}`),
			th.fg('dim', '  下次模型不再自动放行（已毕业的同一形状除外）；「规则」tab 可删除/调宽'),
			th.fg('dim', '  不选原因就直接关窗 = 只记「人拒绝」，不写危险（ADR-0125 D5）'),
		];
		if (this.onNarrowVeto && !r.narrowed) {
			// 收窄写的是**用户级** override（按形状键全局生效）：不点明会让人以为只影响
			// 本项目这一条，实际会连带关掉其他项目里同形状命令的否决。
			body.push(th.fg('dim', '  ← 收窄写入用户级覆盖：其他项目的同形状命令也一起收窄'));
		}
		// 视口预算：标题 + 空行 + 提示行是必需的，其余按优先级装填（装不下的整行跳过）
		const budget = Math.max(1, rows - 3);
		// 键位顺序按「窄终端先保什么」排：原因三档更短且是新增语义，放前面；
		// `← 收窄` 放最后（同义说明已在 body 里，被截掉的代价最小）。
		const hint = th.fg(
			'dim',
			'  d 危险  u 不想跑  m 跑错了  任意键关闭' +
				(this.onNarrowVeto && !r.narrowed ? '  ← 收窄' : ''),
		);
		return [
			title,
			...body.slice(0, budget).map((l) => truncateToWidth(l, width)),
			'',
			truncateToWidth(hint, width),
		];
	}

	/**
	 * 底部提示行（展开态与非展开态文案不同）。
	 * 主操作（enter 放行 / esc 拒绝）放在最前，保证窄终端截断时不会丢失确认/拒绝入口。
	 */
	/**
	 * 倒计时文案：**放在提示行最前面**（不新增行，也不能放尾部）。
	 * 提示行本身已接近 80 列，追加在尾部会被 truncateToWidth 直接切掉——
	 * 那就等于用户看不到自己在被倒计时放行。
	 */
	private countdownText(): string {
		if (!this.countdownActive) return '';
		const label = this.countdown?.label ? `${this.countdown.label} ` : '';
		// 两侧文案必须不同：拒绝倒计时到期会**拒绝**，写成"自动放行"就是骗人（ADR-0100 D4）
		const action = this.countdown?.side === 'deny' ? '自动拒绝' : '自动放行';
		return `${label}${this.countdownRemaining}s 后${action}（任意键取消）  ·  `;
	}

	private renderHint(width: number, range = ''): string {
		const th = this.theme;
		const cd = this.countdownText();
		if (this.expanded) {
			const tail = `${cd}ctrl+shift+O 折叠  ↑↓ 滚动  enter 放行  esc 拒绝${range}`;
			const text = this.detailLeaf >= 0 ? `  ← 返回  ${tail}` : `  ${tail}`;
			return th.fg('dim', truncateToWidth(text, width));
		}
		if (this.detailLeaf >= 0) {
			return truncateToWidth(th.fg('dim', `  ${cd}← 返回  enter 放行  esc 拒绝`), width);
		}
		return truncateToWidth(
			th.fg(
				'dim',
				cd
					? `  ${cd}enter 放行  esc 拒绝  a 添加为策略`
					: '  enter 放行  esc 拒绝  ↑↓ ←→ 详情  alt+←→ 折叠  a 添加为策略  ctrl+shift+O 展开',
			),
			width,
		);
	}

	handleInput(data: string): void {
		// 倒计时期间任意按键 → 立即取消倒计时（不再替用户做决定），按键本身照常生效
		if (this.countdownActive) this.clearCountdown();
		// parseKey 归一化：真实原始序列（\r、\x1b[B…）与语义字符串（enter、down…）都可用
		const key = parseKey(data) ?? data;

		// 结果页：任意键返回树（消费按键，不让它继续触发放行/拒绝）
		if (this.addResult) {
			this.addResult = null;
			this.tui.requestRender();
			return;
		}

		// 拒绝结果页：← 收窄为「仅这一条命令」（改写落盘），其余任意键关闭并返回 deny
		if (this.denyResult) {
			// 只有 d/u/m 显式归类；任意键关闭只拒绝，不替用户标注原因。
			if (key === 'd') {
				this.finish('deny-danger');
				return;
			}
			if (key === 'u') {
				this.finish('deny-unwanted');
				return;
			}
			if (key === 'm') {
				this.finish('deny-mistake');
				return;
			}
			if (key === 'left' && !this.denyResult.narrowed && this.onNarrowVeto) {
				this.onNarrowVeto();
				this.denyResult = { narrowed: true };
				this.tui.requestRender();
				return;
			}
			this.finish('deny');
			return;
		}

		// 添加策略页（两栏：层级 / 覆盖范围）：↑↓ 栏内选、Tab 切栏、enter 确认、esc 取消
		if (this.scopeSelect) {
			if (key === 'tab' || key === 'shift+tab') {
				this.widthFocus = this.widthFocus === 'scope' ? 'width' : 'scope';
				this.tui.requestRender();
				return;
			}
			if (this.widthFocus === 'width') {
				if (key === 'up') {
					this.widthCursor =
						(this.widthCursor - 1 + this.widthOptions.length) %
						this.widthOptions.length;
					this.tui.requestRender();
					return;
				}
				if (key === 'down') {
					this.widthCursor = (this.widthCursor + 1) % this.widthOptions.length;
					this.tui.requestRender();
					return;
				}
			} else {
				if (key === 'up') {
					this.scopeCursor =
						(this.scopeCursor - 1 + this.scopeOptions.length) %
						this.scopeOptions.length;
					this.tui.requestRender();
					return;
				}
				if (key === 'down') {
					this.scopeCursor = (this.scopeCursor + 1) % this.scopeOptions.length;
					this.tui.requestRender();
					return;
				}
			}
			if (key === 'enter' || key === 'return') {
				const scope = this.scopeOptions[this.scopeCursor];
				const width = this.widthOptions[this.widthCursor] ?? 'exact';
				const leafIndex = this.cursor > 0 ? this.cursor - 1 : 0;
				const leaf = this.leaves[leafIndex];
				const previous = this.addedScopes.get(leafIndex);
				this.scopeSelect = false;
				const raw = this.onAddStrategy?.(leaf, scope, previous, width);
				// 结果页要能回答"这条规则会命中什么"，所以把宽度带回结果里
				const withWidth = raw === undefined ? undefined : { ...raw, width };
				// void = 旧调用方（视为成功）；只有明确 ok 才打标记，失败保留旧标记
				const result: AddStrategyResult =
					withWidth === undefined
						? { ok: true, scope, width }
						: { ...withWidth, scope: withWidth.scope ?? scope };
				if (result.ok) this.addedScopes.set(leafIndex, result.scope);
				this.addResult = result;
				this.tui.requestRender();
				return;
			}
			if (key === 'escape' || key === 'esc') {
				this.scopeSelect = false;
				this.tui.requestRender();
				return;
			}
			return;
		}

		// enter 放行 / esc 拒绝（全局，任何模式）
		if (key === 'enter' || key === 'return') {
			this.finish('allow');
			return;
		}
		if (key === 'escape' || key === 'esc') {
			// ADR-0099 D6：拒绝会自动建立否决，先把「记住了什么」说清楚再关。
			// 不直接 finish('deny')——那样用户在完全不知情的情况下锁住了整个目录族。
			this.denyResult = { narrowed: false };
			this.tui.requestRender();
			return;
		}

		// ctrl+shift+O 展开/折叠全貌（列表与详情均可用；用原始序列匹配，parseKey 输出顺序不定）。
		// 过滤 repeat 事件：Kitty 键盘协议下长按会持续发 repeat，而 !expanded 是非幂等 toggle，
		// 不滤会导致展开/折叠反复翻转（抖动）。
		if (matchesKey(data, 'ctrl+shift+o') && !isKeyRepeat(data)) {
			this.expanded = !this.expanded;
			this.scroll = 0;
			this.tui.requestRender();
			return;
		}

		// 展开态：↑↓ 滚动查看全貌，其余键忽略（←→ 可退出详情）
		if (this.expanded) {
			// 先把偏移收口到最近一次 render 的上界，避免批量输入后 up 需要先「还债」
			this.scroll = Math.max(0, Math.min(this.scroll, this.scrollMax));
			if (key === 'up') {
				this.scroll = Math.max(0, this.scroll - 1);
				this.tui.requestRender();
				return;
			}
			if (key === 'down') {
				this.scroll = Math.min(this.scroll + 1, this.scrollMax);
				this.tui.requestRender();
				return;
			}
			if (this.detailLeaf >= 0 && (key === 'left' || key === 'right')) {
				this.detailLeaf = -1;
				this.scroll = 0;
				this.tui.requestRender();
			}
			return;
		}

		// 详情模式：←→ 退出详情
		if (this.detailLeaf >= 0) {
			if (key === 'left' || key === 'right') {
				this.detailLeaf = -1;
				this.tui.requestRender();
			}
			return;
		}

		// a：光叶子添加为策略（需 onAddStrategy 回调）——选项按该叶子 tier 裁剪
		if (key === 'a' && this.cursor > 0 && !this.collapsed && this.onAddStrategy) {
			this.openScopeSelect(this.cursor - 1);
			return;
		}

		// alt+←→ 折叠/展开
		if (key === 'alt+left') {
			this.collapsed = true;
			if (this.cursor > 0) this.cursor = 0;
			this.tui.requestRender();
			return;
		}
		if (key === 'alt+right') {
			this.collapsed = false;
			this.tui.requestRender();
			return;
		}

		// →：叶子详情进入
		if (key === 'right') {
			if (this.cursor > 0 && !this.collapsed) {
				this.detailLeaf = this.cursor - 1;
				this.tui.requestRender();
			}
			return;
		}

		// ↑↓ 导航（展开时）
		if (key === 'up' || key === 'down') {
			if (this.collapsed || this.leafCount === 0) return;
			const dir = key === 'up' ? -1 : 1;
			this.cursor = (this.cursor + dir + (this.maxIndex + 1)) % (this.maxIndex + 1);
			this.tui.requestRender();
			return;
		}
	}

	/**
	 * 级别选择子视图渲染（两栏：层级 / 覆盖范围）。
	 *
	 * 面板不滚动，超出视口的行会被布局从底部裁掉（提示行先被顶掉 = 无法操作），
	 * 所以全量布局装不下时切紧凑布局（只显示当前选中的项，↑↓ 仍可改）。
	 */
	private renderScopeSelect(width: number): string[] {
		const full = this.buildScopeSelect(width);
		// 面板在 editor dock 里实得 rows − 4（见 panelRows）：按整屏 rows 判「装得下」会把
		// 底部「enter 确认 / esc 取消」留给布局裁掉。
		return full.length <= panelRows(this.tui.terminal?.rows || 24)
			? full
			: this.renderScopeSelectCompact(width);
	}

	/** 两栏全量布局（标题 + 层级列表 + 覆盖范围列表 + 禁用说明/预览 + 提示行） */
	private buildScopeSelect(width: number): string[] {
		const th = this.theme;
		const lines: string[] = [];
		const add = (s: string) => lines.push(truncateToWidth(s, width));

		add(th.fg('accent', topBorder('── Permission Gate · 添加为策略 ', width)));
		const leaf = this.cursor > 0 ? this.leaves[this.cursor - 1] : this.leaves[0];
		add(truncateToWidth('  ' + th.fg('text', `命令: ${sanitizeCommand(leaf.cmd)}`), width));
		add('');
		add('  ' + th.fg('text', th.bold('选择持久化层级：')));
		for (let i = 0; i < this.scopeOptions.length; i++) {
			const scope = this.scopeOptions[i];
			const isSel = i === this.scopeCursor;
			const prefix = isSel ? '> ' : '  ';
			const label = SCOPE_CN[scope];
			add(
				truncateToWidth(
					prefix + (isSel ? th.fg('accent', label) : th.fg('text', label)),
					width,
				),
			);
		}
		// 上限说明：级别被 tier 裁剪时必须告知原因，否则“为什么只有这几项”无法解释
		if (this.scopeOptions.length < SCOPE_ORDER.length) {
			const tier = leaf.tier;
			const cap = TIER_SCOPE[tier ?? 'none'];
			const tierLabel = tier ? TIER_CN[tier] : '无风险';
			add(
				th.fg(
					'dim',
					truncateToWidth(
						`  ${tierLabel}级最高只能沉淀到${SCOPE_SHORT[cap]}级（越级请在策略面板修改）`,
						width,
					),
				),
			);
		}
		add('');
		// 第二栏：覆盖范围（ADR-0099）。焦点用 Tab 切换，两栏各自保留光标。
		add('  ' + th.fg('text', th.bold('覆盖范围：')) + th.fg('dim', '（Tab 切换两栏）'));
		for (let i = 0; i < this.widthOptions.length; i++) {
			const w = this.widthOptions[i];
			const isCursor = i === this.widthCursor;
			const isFocused = isCursor && this.widthFocus === 'width';
			const marker = isFocused ? '> ' : isCursor ? '. ' : '  ';
			const label = WIDTH_CN[w];
			add(
				truncateToWidth(
					marker + (isFocused ? th.fg('accent', label) : th.fg('text', label)),
					width,
				),
			);
		}
		// 被白名单挡下的档位：显示但禁用并解释（不静默隐藏，"为什么没有这一项"必须可回答）
		for (const w of RULE_WIDTHS) {
			if (this.widthOptions.includes(w)) continue;
			const check = widthAllowed(leaf.tier, w);
			if (check.ok) continue;
			add(th.fg('dim', truncateToWidth(`  x ${WIDTH_CN[w]}`, width)));
			add(th.fg('dim', truncateToWidth(`    ${check.reason}`, width)));
		}
		// 当前高亮档位的预览：用户凭这一行判断"放行了什么"
		const previewWidth = this.widthOptions[this.widthCursor];
		if (previewWidth) {
			const preview = describeMatches(previewWidth, leaf.cmd, this.cwd);
			add('');
			add(th.fg('dim', truncateToWidth(`  会命中: ${preview.hit[0] ?? ''}`, width)));
			add(th.fg('dim', truncateToWidth(`  不受影响: ${preview.miss[0] ?? ''}`, width)));
		}
		add('');
		add(th.fg('dim', '  ↑↓ 选择  Tab 切栏  enter 确认  esc 取消'));
		return lines;
	}

	/**
	 * 紧凑布局（视口装不下两栏全量列表时）：只显示两栏**当前选中项**。
	 * 仍保留层级/执行器两个可改维度与命中预览——它们决定用户能否看懂自己在选什么。
	 */
	private renderScopeSelectCompact(width: number): string[] {
		const th = this.theme;
		const rows = panelRows(this.tui.terminal?.rows || 24);
		const leaf = this.cursor > 0 ? this.leaves[this.cursor - 1] : this.leaves[0];
		const scope = this.scopeOptions[this.scopeCursor];
		const w = this.widthOptions[this.widthCursor] ?? 'exact';
		const preview = describeMatches(w, leaf.cmd, this.cwd);

		const title = th.fg('accent', topBorder('── Permission Gate · 添加为策略 ', width));
		const hint = th.fg('dim', '  Tab 切栏  ↑↓ 选择  enter 确认  esc 取消');
		// 优先级：层级/范围（可操作）> 命令与预览（判断依据）；装不下的整行跳过
		const body = [
			'  层级：' +
				(this.widthFocus === 'scope' ? '> ' : '  ') +
				th.fg(this.widthFocus === 'scope' ? 'accent' : 'text', SCOPE_CN[scope]),
			'  范围：' +
				(this.widthFocus === 'width' ? '> ' : '  ') +
				th.fg(this.widthFocus === 'width' ? 'accent' : 'text', WIDTH_CN[w]),
			th.fg('dim', `  会命中: ${preview.hit[0] ?? ''}`),
			th.fg('dim', `  不受影响: ${preview.miss[0] ?? ''}`),
			th.fg('dim', `  命令: ${sanitizeCommand(leaf.cmd)}`),
		];
		const budget = Math.max(1, rows - 2); // 标题 + 提示行必需
		return [
			title,
			...body.slice(0, budget).map((l) => truncateToWidth(l, width)),
			truncateToWidth(hint, width),
		];
	}
}

/**
 * 展示阻断确认树，等待用户放行/拒绝整条命令。
 * 返回 null 表示被外部通道先确认（AbortController 触发）。
 */
export async function showConfirmTree(
	ctx: ExtensionContext,
	fullCommand: string,
	leaves: ConfirmTreeLeaf[],
	opts?: {
		signal?: AbortSignal;
		defaultScope?: StrategyScope;
		onAddStrategy?: AddStrategyHandler;
		/** 模型背书建议行（ADR-0097）；缺席 = 模型未参与 */
		modelNote?: string;
		/** 会话 cwd（结果页/详情页预览命中范围用） */
		cwd?: string;
		/** 倒计时（ADR-0098）；仅在 countdown 模式且已背书时提供 */
		countdown?: CountdownOptions;
		/** 拒绝结果页「← 收窄到 exact」的落盘回调（ADR-0099 D6；缺席 = 不提供入口） */
		onNarrowVeto?: () => void;
	},
): Promise<ConfirmTreeDecision | null> {
	if (!ctx.hasUI) return null;

	// dialog-source: agent 工具拦截链路：是否询问由同扩展 index.ts 的 isEnabled()/isAttended() 分支决定（ADR-0161 A 类）
	return ctx.ui.custom<ConfirmTreeDecision | null>((tui, theme, _kb, done) => {
		let settled = false;
		const finish = (r: ConfirmTreeDecision | null) => {
			if (settled) return;
			settled = true;
			done(r);
		};
		const onAbort = () => finish(null);
		if (opts?.signal) {
			if (opts.signal.aborted) onAbort();
			else opts.signal.addEventListener('abort', onAbort, { once: true });
		}

		// SAFETY: ctx.ui.custom 的 theme 是 pi-tui 完整 Theme，此处窄化为语义色子集
		// ConfirmTreeTheme（Theme 的 fg/bold 是 ConfirmTreeTheme 的超集），无运行时转换。
		const th = theme as unknown as ConfirmTreeTheme;
		const component = new ConfirmTree(
			fullCommand,
			leaves,
			tui,
			th,
			finish,
			opts?.defaultScope,
			opts?.onAddStrategy,
			opts?.modelNote,
			opts?.countdown,
			opts?.cwd,
			opts?.onNarrowVeto,
		);
		// 外部通道先确认/中断时，倒计时不能再自己结算
		opts?.signal?.addEventListener('abort', () => component.clearCountdown(), {
			once: true,
		});

		return {
			render: (w: number) => component.render(w),
			invalidate: () => {},
			handleInput: (data: string) => component.handleInput(data),
		};
	});
}
