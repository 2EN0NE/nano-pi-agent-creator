/**
 * preset 家族 6 个命令的声明表 —— 面板内帮助（`?`）与文本帮助的唯一来源（ADR-0139 D6 / ADR-0144 D5）。
 * 子工具各自的命令表分开导出：`/tools` 的帮助只列 `/tools`，不越界列出别人的命令。
 */
import {
	TitleBar,
	bottomBorder,
	listThemeWithoutEnglishHint,
	renderHelpText,
	type HelpCommand,
} from '@zenone/pi-tui-helpers';
import {
	Container,
	SettingsList,
	Text,
	truncateToWidth,
	type Component,
	type SettingItem,
} from '@earendil-works/pi-tui';

// 主题（抹掉 pi-tui 内置英文 hint）已提升到 `@zenone/pi-tui-helpers`，供各插件共用；
// 这里保留同名再导出，`preset` 内部的既有引用与文档指向不必改。
export { listThemeWithoutEnglishHint };

export const toolsCommands: readonly HelpCommand[] = [
	{ usage: '/tools', description: '启用 / 停用工具（preset 声明过的维度锁定）' },
];

export const skillsCommands: readonly HelpCommand[] = [
	{ usage: '/skills', description: '启用 / 停用技能（preset 声明过的维度锁定）' },
];

export const presetCommands: readonly HelpCommand[] = [
	{
		usage: '/preset',
		description: '查看或切换预设（tools / skills / instructions / model / thinking）',
	},
	{
		usage: '/preset governance',
		description: '打开治理面板（偏好建议 / 漂移报告 / 可撤销写入）',
	},
];

export const promptCommands: readonly HelpCommand[] = [
	{ usage: '/prompt', description: '查看与编辑预设的 instructions' },
];

export const modeCommands: readonly HelpCommand[] = [
	{ usage: '/mode', description: '切换预设模式' },
];

export const commandsCommands: readonly HelpCommand[] = [
	{ usage: '/commands', description: '浏览当前可用命令与它们的来源' },
];

export function renderToolsHelpText(): string {
	return renderHelpText(
		'/tools（工具）',
		toolsCommands,
		'面板：`↑↓` 选择  `Space` 切换  `Esc` 关闭。',
	);
}

export function renderSkillsHelpText(): string {
	return renderHelpText(
		'/skills（技能）',
		skillsCommands,
		'面板：`↑↓` 选择  `Space` 切换  `Esc` 关闭。',
	);
}

export function renderPresetHelpText(): string {
	return renderHelpText(
		'/preset（预设）',
		presetCommands,
		'面板：`↑↓` 选择  `Enter 进入/应用`  `Esc` 返回。',
	);
}

export function renderPromptHelpText(): string {
	return renderHelpText(
		'/prompt（instructions）',
		promptCommands,
		'面板：`↑↓` 选择  `Enter 编辑`  `Esc` 返回。',
	);
}

export function renderModeHelpText(): string {
	return renderHelpText(
		'/mode（模式）',
		modeCommands,
		'面板：`↑↓` 选择  `Enter 应用`  `Esc` 取消。',
	);
}

export function renderCommandsHelpText(): string {
	return renderHelpText('/commands（命令）', commandsCommands, '面板：`↑↓` 选择  `Esc` 关闭。');
}

/** 策略来源的种类（ADR-0072 D4 的 `preset-state.source`；`index.ts` 的 `PresetSource` 是它的别名） */
export type PresetSourceKind = 'flag' | 'cwd-chain' | 'manual';

export interface PresetSourceInfo {
	kind?: PresetSourceKind;
	/** preset 展示名（链取链文件的 `name`，具名 preset 二者相同） */
	label?: string;
	/** 链文件的展示路径（`~` 缩写），仅 `cwd-chain` 用得上 */
	chainPath?: string;
}

/**
 * 只读来源文案（ADR-0144 D2）：`--preset <名>` / `目录链 <路径>` / `会话记忆 · <名>` / `无策略`。
 *
 * 纯函数以便用例直接断言四种文案；面板只展示，不提供链文件编辑入口。
 */
export function formatPresetSource(info: PresetSourceInfo): string {
	if (!info.kind || !info.label) return '无策略';
	switch (info.kind) {
		case 'flag':
			return `--preset ${info.label}`;
		case 'cwd-chain':
			return info.chainPath ? `目录链 ${info.chainPath}` : '目录链';
		case 'manual':
			return `会话记忆 · ${info.label}`;
		default:
			return '无策略';
	}
}

/**
 * 来源提供方：由 `index.ts` 在工厂期注入（闭包读 `activeSource` / `activeLabel` / 链报告）。
 * 子模块（tools/skills/commands）不持有 preset 状态，只能经这里取。
 */
let sourceProvider: (() => PresetSourceInfo) | undefined;

export function setPresetSourceProvider(fn: (() => PresetSourceInfo) | undefined): void {
	sourceProvider = fn;
}

/**
 * 当前策略来源文案。
 *
 * 提供方缺失 ≠ 无策略：接线被删/改名时若仍显示「无策略」，用户会看到一句**语法合法但语义错误**的
 * 说明（ADR-0144 点名的失败模式）。故区分成「来源未知」，让接线故障可见（快速失败）。
 */
export function currentPresetSource(): string {
	if (!sourceProvider) return '来源未知';
	return formatPresetSource(sourceProvider());
}

/** 链报告里判断「这一层是否真的施加了策略」所需的最小形状（`chain.ts` 的 `ChainLayerReport`）。 */
export interface ChainLayerLike {
	/** 展示路径（`~` 缩写） */
	display: string;
	/** 该层错误（读不到 / 解析失败）；有值即未施加 */
	error?: string;
	/** 该层贡献摘要；空数组 = 解析成功但没写任何策略（如只有 `name`） */
	summary: readonly string[];
}

/**
 * 策略链的展示路径：取**真正施加策略的最近一层**（ADR-0144 D2「为什么现在是这个样子」）。
 *
 * 不能直接取 `layers.at(-1)`：链按「远 → 近」排列，最近一层可能是
 * ①解析失败的层（`resolveChain` 对它也照样 push 进 `layers`）或
 * ②解析成功但零贡献的层（只写了 `name` / 空对象）。
 * 这两种情况下策略实际来自更远的一层，指向最近层会把用户引到错误或无内容的文件。
 * 全链零贡献时回落到最近一层（至少给出一个可看的路径）。
 */
export function pickChainLayerPath(
	layers: readonly ChainLayerLike[] | undefined,
): string | undefined {
	if (!layers || layers.length === 0) return undefined;
	let contributing: string | undefined;
	for (const layer of layers) {
		if (layer.error === undefined && layer.summary.length > 0) contributing = layer.display;
	}
	return contributing ?? layers.at(-1)?.display;
}

/**
 * 面板 footer：**中文键位行 + 底框**两行一起给（ADR-0144 D1「顶框与页脚统一」）。
 *
 * 两行同属一个组件，`withPluginHelp` 的默认取行口径（`lines.length - 2`）就必然落在中文行上；
 * 只挂一个 `DynamicBorder` 时该位置是 `SettingsList` 自带的英文提示行，`F1 帮助` 会粘到英文句子上。
 */
export function panelFooter(opts: {
	action: string;
	rest: string;
	accent: (text: string) => string;
	dim: (text: string) => string;
}): { render(width: number): string[]; invalidate(): void } {
	return {
		render(width: number): string[] {
			return [
				truncateToWidth(
					` ${opts.accent(opts.action)}${opts.dim(` · ${opts.rest}`)}`,
					width,
				),
				truncateToWidth(opts.accent(bottomBorder(width)), width),
			];
		},
		invalidate() {},
	};
}

export interface PresetListPanelOptions {
	/** 顶框文本：插件名 + 维度（`preset · 工具` / `preset · 技能` / `preset · 命令`） */
	title: string;
	theme: { fg: (color: any, text: string) => string; bold: (text: string) => string };
	items: SettingItem[];
	/** 列表之前的附加行（如 `/tools` 的启用计数），返回已着色的行 */
	header?: () => string[];
	/** footer 的动作标记与其余键位，见 {@link panelFooter} */
	footer: { action: string; rest: string };
	/**
	 * 临时的告警/提示行（如 `/skills` 关闭技能后的联动提醒），渲染在 footer **之上**：
	 * 追加在底框之后会让 `withPluginHelp` 的 `lines.length - 2` 落到边框上，把帮助提示写进横线。
	 */
	note?: (width: number) => string | undefined;
	/** 输入即搜索（`?` 变成过滤文字，帮助改走 `F1`，ADR-0144 D3） */
	enableSearch?: boolean;
	maxVisible?: number;
	onChange: (id: string, newValue: string) => void;
	onCancel: () => void;
	/** 输入后重绘（通常传 `tui.requestRender`） */
	refresh: () => void;
}

/**
 * `/tools`、`/skills`、`/commands` 三面共用的壳：
 * `TitleBar → 附加行 → 空行 → SettingsList → 中文 footer + 纯横线底框`。
 *
 * 导出是为了让 headless 用例断言**生产接线**。早前用例在测试里复刻同一套
 * `Container` + `panelFooter` + `listThemeWithoutEnglishHint`，于是生产侧删掉 footer、或把
 * 主题改回 `getSettingsListTheme()` 时用例仍然全绿（它测的是自己的副本），ADR-0144 D1 的
 * 「底框上一行必须是中文 footer」验收证据因此不成立。
 */
export function presetListPanel(opts: PresetListPanelOptions): Component {
	const { theme } = opts;
	const accent = (text: string) => theme.fg('accent', text);
	const dim = (text: string) => theme.fg('dim', text);
	const list = new SettingsList(
		opts.items,
		opts.maxVisible ?? Math.min(opts.items.length + 2, 15),
		listThemeWithoutEnglishHint(),
		opts.onChange,
		opts.onCancel,
		{ enableSearch: opts.enableSearch === true },
	);
	return {
		render(width: number): string[] {
			const container = new Container();
			container.addChild(
				new TitleBar(opts.title, (text) => theme.fg('accent', theme.bold(text))),
			);
			// 只读策略来源行（ADR-0144 D2）：恒占一行（截断不折行），行数因此不随状态变化
			container.addChild(
				new Text(
					truncateToWidth(
						`  ${theme.fg('muted', `来源：${currentPresetSource()}`)}`,
						width,
					),
					0,
					0,
				),
			);
			for (const line of opts.header?.() ?? []) container.addChild(new Text(line, 0, 0));
			container.addChild(new Text('', 1, 0));
			container.addChild(list);
			const note = opts.note?.(width);
			if (note) container.addChild(new Text(note, 0, 0));
			container.addChild(
				panelFooter({ action: opts.footer.action, rest: opts.footer.rest, accent, dim }),
			);
			return [...container.render(width)].map((line) => truncateToWidth(line, width));
		},
		invalidate(): void {
			list.invalidate();
		},
		handleInput(data: string): void {
			list.handleInput(data);
			opts.refresh();
		},
	};
}
