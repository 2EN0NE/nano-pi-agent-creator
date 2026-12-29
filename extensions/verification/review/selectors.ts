import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { DynamicBorder } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import {
	f1HelpAvailable,
	TitleBar,
	withPluginHelp,
	type HelpWrappedComponent,
} from '@zenone/pi-tui-helpers';
import {
	Container,
	Input,
	Key,
	SelectList,
	Spacer,
	Text,
	fuzzyFilter,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type SelectItem,
} from '@earendil-works/pi-tui';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { reviewCommands } from './command-help.js';
import { planInstructionsEdit } from './landing.js';
import { readLoopPolicy, setBlockingLevels, setMaxPasses } from './config.js';
import {
	checkoutPr,
	getCurrentBranch,
	getDefaultBranch,
	getLocalBranches,
	getPrInfo,
	getRecentCommits,
	hasPendingChanges,
	hasUncommittedChanges,
	parsePrReference,
} from './git.js';
import {
	DOC_REVIEW_OPTION_ID,
	getProfileMetas,
	resolveInitialProfileIndex,
	type ReviewProfile,
} from './profiles.js';
import {
	OPEN_SETTINGS_VALUE,
	REVIEW_COMMANDS,
	configSourceLabel,
	nextBlockingLevels,
	nextLoopMode,
	nextMaxPasses,
} from './settings.js';
import {
	LOOP_FIXING_MODE_HINTS,
	LOOP_FIXING_MODE_LABELS,
	getLastProfileId,
	getProfileSettings,
	isLoopModeExplicit,
	setProfileCustomInstructions,
	setProfileLoopFixingMode,
	type LoopFixingMode,
} from './state.js';
import { SINGLE_COMMIT_LOOP_HINT, SINGLE_COMMIT_LOOP_WHY, type ReviewTarget } from './targets.js';

const log = createLogger('review');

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

export type ProfileSelectorResult = { kind: 'profile'; profile: ReviewProfile } | { kind: 'doc' };

/** 第一屏方案选择项：注册表顺序（ADR → 代码 → 测试）+ 文稿评审（固定末项） */
export function buildProfileSelectorItems(): SelectItem[] {
	const items: SelectItem[] = getProfileMetas().map((p) => ({
		value: p.id,
		label: p.label,
		description: p.description,
	}));
	items.push({
		value: DOC_REVIEW_OPTION_ID,
		label: '文稿评审',
		description: '(技术文章 / 全文提炼：分块评审)',
	});
	return items;
}

export async function showProfileSelector(
	ctx: ExtensionContext,
): Promise<ProfileSelectorResult | null> {
	const items = buildProfileSelectorItems();
	// 列表顺序表达「推荐顺序」（先评审设计）；光标停在**上次用过的方案**，回车就是上次那个。
	// 两者是两件事：不改顺序会让代码审查永远占第一行，不加光标位置则每次都要重新挪一格。
	const initialIndex = resolveInitialProfileIndex(getLastProfileId());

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
	if (result === DOC_REVIEW_OPTION_ID) return { kind: 'doc' };
	const found = getProfileMetas().find((p) => p.id === result);
	return found ? { kind: 'profile', profile: found } : null;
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
export function parseReviewPaths(value: string): string[] {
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
