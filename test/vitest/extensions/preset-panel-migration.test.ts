/**
 * preset 面板迁移 — headless 测试（ADR-0139 D1/D2/D6 / ADR-0144，批次 4）
 *
 * 验证：
 * ① 顶框带插件名（`── preset · …`），状态词用「（已应用）」而不是 `(active)`
 * ② footer 动作标记 accent 且排在导航键之前（ADR-0144 D1 只改呈现层）
 * ③ `?` 帮助列出 `/preset`；编辑态（`e`）让出 `?`（ADR-0144 D3）
 * ④ 六个子工具命令表与文本帮助同源（ADR-0144 D5）
 */
import { beforeAll, describe, it, expect } from 'vitest';
import { initTheme } from '@earendil-works/pi-coding-agent';
import {
	PresetPanelComponent,
	withPresetPanelHelp,
	type PresetPanelItem,
} from '../../../extensions/meta/preset/index.js';
import {
	formatPresetSource,
	pickChainLayerPath,
	setPresetSourceProvider,
	currentPresetSource,
	presetListPanel,
	commandsCommands,
	modeCommands,
	presetCommands,
	promptCommands,
	renderCommandsHelpText,
	renderModeHelpText,
	renderPresetHelpText,
	renderPromptHelpText,
	renderSkillsHelpText,
	renderToolsHelpText,
	skillsCommands,
	toolsCommands,
} from '../../../extensions/meta/preset/command-help.js';
import { withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/plugin-help.js';
import { showPromptPanel } from '../../../extensions/meta/preset/prompt-editor.js';
import {
	MockTerminal,
	TuiMainScreen,
	stripAnsi,
	assertWithinWidth,
} from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

function mockTheme(): any {
	return {
		fg: (color: string, text: string) =>
			color === 'accent' ? `${ACCENT}${text}${RESET}` : text,
		bg: (_c: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
	};
}

const items: PresetPanelItem[] = [
	{
		name: 'plan',
		preset: { provider: 'anthropic', model: 'claude-sonnet-4-5', thinkingLevel: 'high' },
		scope: 'user',
		isActive: true,
	},
	{ name: 'implement', preset: {}, scope: 'project', isActive: false },
];

/** 会话级项：`e` 才会进编辑态（文件级 `e` 是「复制为临时」） */
const sessionItem: PresetPanelItem = {
	name: '临时',
	preset: { thinkingLevel: 'low' },
	scope: 'session',
	isActive: false,
};

function mount(list: PresetPanelItem[] = items, actions?: any) {
	const tui = new TuiMainScreen(new MockTerminal(80, 24));
	const theme = mockTheme();
	let result: string | null | undefined;
	const panel = new PresetPanelComponent(
		list,
		tui as any,
		theme,
		(r) => {
			result = typeof r === 'string' || r === null ? r : undefined;
		},
		0,
		actions,
	);
	let editor = '';
	const ui: any = {
		getEditorText: () => editor,
		setEditorText: (t: string) => {
			editor = t;
		},
		confirm: async () => true,
	};
	const wrapped: any = withPresetPanelHelp(panel, {
		tui: tui as any,
		theme,
		ui,
		done: (v: any) => {
			result = v;
		},
	});
	return { wrapped, panel, editorText: () => editor, getResult: () => result };
}

/**
 * 挂载 `/prompt`（instructions 维度）面板本体：捕获 `ui.custom` 给的真实组件。
 * 面板的 render 自身已对每行 `truncateToWidth`，这里只取文本做断言。
 */
function mountPromptPanel(options: any = {}) {
	const promptOptions: any = {
		cwd: '/tmp',
		customPrompt: 'SYS',
		contextFiles: [],
		toolSnippets: { bash: 'run bash' },
		promptGuidelines: [],
		skills: [],
		...options,
	};
	let component: any = null;
	const ctx: any = {
		hasUI: true,
		cwd: '/tmp',
		getSystemPromptOptions: () => promptOptions,
		ui: {
			custom: (cb: any) => {
				component = cb({ requestRender: () => {} }, mockTheme(), {}, () => {});
				return Promise.resolve(undefined);
			},
			editor: async () => undefined,
			notify: () => {},
		},
	};
	void showPromptPanel(ctx, promptOptions);
	return {
		render: (width = 80): string[] => (component.render(width) as string[]).map(stripAnsi),
	};
}

describe('preset 面板', () => {
	it('顶框带插件名、状态词用「（已应用）」', () => {
		const { wrapped } = mount();
		const lines: string[] = wrapped.render(80);
		expect(stripAnsi(lines[0]!)).toContain('── preset ');
		expect(stripAnsi(lines[1]!)).toContain('[预设]  治理');
		expect(stripAnsi(lines.join('\n'))).toContain('plan（已应用）');
		expect(stripAnsi(lines.join('\n'))).not.toContain('(active)');
		assertWithinWidth(lines, 80);
	});

	it('footer 的 `Enter 详情` 是 accent，且排在导航键之前', () => {
		const { wrapped } = mount();
		const lines: string[] = wrapped.render(80);
		const footer = lines.find((l) => stripAnsi(l).includes('Enter 详情'))!;
		expect(footer).toContain(`${ACCENT}Enter 详情`);
		expect(footer.indexOf('Enter 详情')).toBeLessThan(footer.indexOf('Space 选用'));
	});

	it('`?` 打开帮助并列出 `/preset`；Enter 只回填', async () => {
		const { wrapped, editorText } = mount();
		wrapped.handleInput('?');
		const help = stripAnsi(wrapped.render(80).join('\n'));
		for (const command of presetCommands) expect(help).toContain(command.usage);
		wrapped.handleInput('\r');
		await new Promise((r) => setTimeout(r, 0));
		expect(editorText()).toBe('/preset');
	});

	it('详情页 footer 不声称 `Enter 选用`（选用只在列表页 Space）', () => {
		const { wrapped, panel } = mount();
		panel.handleInput('\r'); // 进详情
		const footer = stripAnsi(wrapped.render(80).join('\n'));
		expect(footer).toContain('详情: plan');
		expect(footer).not.toContain('Enter 选用');
		expect(footer).toContain('← 返回');
	});

	it('编辑态让出 `?`：会话级项按 `e` 后 `?` 不打开帮助', () => {
		const actions: any = {
			addSessionPreset: () => null,
			deleteSessionPreset: async () => false,
			getItems: () => [sessionItem],
			promptName: async () => null,
			notify: () => {},
			editField: async () => null,
			copyToSession: () => null,
			promoteToProject: async () => false,
		};
		const { wrapped, panel } = mount([sessionItem], actions);
		panel.handleInput('\r'); // 进详情
		panel.handleInput('e'); // 会话级 → 编辑态
		expect(panel.isEditing()).toBe(true);
		wrapped.handleInput('?');
		expect(stripAnsi(wrapped.render(80).join('\n'))).not.toContain('preset · 帮助');
	});
});

describe('命令表同源', () => {
	it('每个子工具命令的文本帮助都覆盖它自己的命令', () => {
		const pairs = [
			[toolsCommands, renderToolsHelpText()],
			[skillsCommands, renderSkillsHelpText()],
			[presetCommands, renderPresetHelpText()],
			[promptCommands, renderPromptHelpText()],
			[modeCommands, renderModeHelpText()],
			[commandsCommands, renderCommandsHelpText()],
		] as const;
		for (const [commands, text] of pairs) {
			for (const command of commands) expect(text).toContain(command.usage);
		}
	});

	it('每个子工具的帮助只列自己的命令', () => {
		expect(renderToolsHelpText()).not.toContain('/skills');
		expect(renderSkillsHelpText()).not.toContain('/tools');
	});
});

describe('子工具面板 footer（ADR-0144 D1 页脚统一）', () => {
	beforeAll(() => initTheme('dark'));

	/**
	 * `/tools`、`/skills`、`/commands` 共用的壳由生产代码的 `presetListPanel` 提供
	 * （顶框 → 列表 → 中文 footer + 底框，主题是 `listThemeWithoutEnglishHint()`）。
	 * **不要在测试里另拼一套**：那样生产侧删掉 footer、或把主题改回英文时用例仍然全绿。
	 *
	 * 两种形态对应帮助键不同（ADR-0144 D3）：`search: true` = `/tools`、`/commands`
	 * （`enableSearch`，`?` 是过滤文字 → `F1` 帮助）；`search: false` = `/skills`（`?` 帮助）。
	 */
	function mountSubPanel(opts: { search: boolean }) {
		const theme = mockTheme();
		const panel = presetListPanel({
			title: 'preset · 工具',
			theme,
			items: [
				{
					id: 'bash',
					label: '• bash',
					description: '来源：内置',
					currentValue: '',
					values: [''],
				},
			],
			maxVisible: 5,
			enableSearch: opts.search,
			footer: { action: 'Enter/Space 启用/停用', rest: '↑↓ 选择 · Esc 关闭' },
			onChange: () => {},
			onCancel: () => {},
			refresh: () => {},
		});
		const wrapped = withPluginHelp(panel, {
			commands: toolsCommands,
			title: 'preset · 工具',
			// 与生产接线一致：搜索常驻 → 输入态，帮助走 F1（这里假定 F1 无冲突）
			...(opts.search ? { input: true, inputHelpAvailable: true } : {}),
			rows: () => 40,
			refresh: () => {},
			accent: (text) => theme.fg('accent', text),
			hintStyle: (text) => theme.fg('dim', text),
			ui: {
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			} as any,
			close: () => {},
		});
		return wrapped;
	}

	it('最后两行是「中文 footer + 底框」，帮助提示注在中文行上', () => {
		const lines = [...mountSubPanel({ search: false }).render(80)];
		const view = lines.map(stripAnsi);
		expect(view.at(-1)!.replace(/\s/g, '')).toMatch(/^─+$/); // 底框
		expect(view.at(-2)).toContain('Enter/Space 启用/停用'); // footer 本身（两个键都说：SettingsList 的 Enter 也切换）
		expect(view.at(-2)).toContain('? 帮助'); // 提示与 footer 同一行
		assertWithinWidth(lines, 80);
	});

	it('pi-tui 自带的英文键位提示不再作为 footer 出现', () => {
		const view = mountSubPanel({ search: true }).render(80).map(stripAnsi).join('\n');
		expect(view).not.toContain('Enter/Space to change');
		expect(view).not.toContain('Type to search');
	});

	it('过滤无命中时给中文提示，不留 pi-tui 的英文空态（ADR-0139 D2）', () => {
		const wrapped = mountSubPanel({ search: true });
		for (const char of 'zzz') wrapped.handleInput(char);
		const view = wrapped.render(80).map(stripAnsi).join('\n');
		expect(view).not.toContain('No matching settings');
		expect(view).toContain('没有匹配项');
	});

	it('底框之上只有中文 footer：SettingsList 的提示行必须是空行（不依赖上游文案）', () => {
		// 负向断言（not.toContain 旧字面量）挡不住「pi-tui 改文案 → 过滤器静默失效」；
		// 这里按位置断言：底框(-1) → footer(-2) → SettingsList 的空提示行(-3) 必须是空。
		const view = mountSubPanel({ search: true }).render(80).map(stripAnsi);
		expect((view.at(-3) ?? '').trim()).toBe('');
	});

	it('`/skills` 形（无搜索框）：帮助用 `?` 且能打开', () => {
		const wrapped = mountSubPanel({ search: false });
		const view = wrapped.render(80).map(stripAnsi).join('\n');
		expect(view).not.toContain('F1 帮助');
		expect(view).toContain('? 帮助');
		wrapped.handleInput('?');
		expect(wrapped.render(80).map(stripAnsi).join('\n')).toContain('· 帮助');
	});

	it('`/tools` `/commands` 形（enableSearch）：`?` 进过滤框，帮助走 `F1`', () => {
		const wrapped = mountSubPanel({ search: true });
		const view = wrapped.render(80).map(stripAnsi).join('\n');
		expect(view).toContain('F1 帮助');
		expect(view).not.toContain('? 帮助');

		// `?` 是过滤文字：进搜索框，不打开帮助（ADR-0144 D3 判据）
		wrapped.handleInput('?');
		const after = wrapped.render(80).map(stripAnsi).join('\n');
		expect(after).not.toContain('· 帮助');
		expect(after).toContain('?');

		// F1 才开帮助
		wrapped.handleInput('\x1bOP');
		expect(wrapped.render(80).map(stripAnsi).join('\n')).toContain('· 帮助');
	});
});

describe('策略来源行（ADR-0144 D2）', () => {
	beforeAll(() => initTheme('dark'));

	it('四种来源文案', () => {
		expect(formatPresetSource({ kind: 'flag', label: 'plan' })).toBe('--preset plan');
		expect(
			formatPresetSource({
				kind: 'cwd-chain',
				label: 'repo',
				chainPath: '~/.agents/preset.jsonc',
			}),
		).toBe('目录链 ~/.agents/preset.jsonc');
		expect(formatPresetSource({ kind: 'cwd-chain', label: 'repo' })).toBe('目录链');
		expect(formatPresetSource({ kind: 'manual', label: 'implement' })).toBe(
			'会话记忆 · implement',
		);
		expect(formatPresetSource({})).toBe('无策略');
		expect(currentPresetSource()).toBe('来源未知');
	});

	it('来源行住在维度面板顶部且只读（无编辑入口）', () => {
		const theme = mockTheme();
		const build = () =>
			presetListPanel({
				title: 'preset · 技能',
				theme,
				items: [
					{
						id: 's',
						label: '• s',
						description: '',
						currentValue: '',
						values: [''],
					},
				],
				maxVisible: 5,
				footer: { action: 'Enter/Space 启用/停用', rest: '↑↓ 选择 · Esc 关闭' },
				onChange: () => {},
				onCancel: () => {},
				refresh: () => {},
			});
		try {
			setPresetSourceProvider(() => ({ kind: 'flag', label: 'plan' }));
			const lines = build().render(70).map(stripAnsi);
			expect(lines[1]).toContain('来源：--preset plan');
			expect(currentPresetSource()).toBe('--preset plan');
			// 只读：键位行里没有任何写链文件的入口（ADR-0144 D2：面板只解释现状）
			expect(lines.join('\n')).not.toMatch(/编辑|写入|保存/);
		} finally {
			setPresetSourceProvider(undefined);
		}
		try {
			// 链路来源时**应当**显示链文件路径（D2 要求的 `目录链 <路径>`），只读的判据是「无编辑入口」而不是「不提文件名」
			setPresetSourceProvider(() => ({
				kind: 'cwd-chain',
				label: 'repo',
				chainPath: '~/.agents/preset.jsonc',
			}));
			const text = build().render(70).map(stripAnsi).join('\n');
			expect(text).toContain('来源：目录链 ~/.agents/preset.jsonc');
			expect(text).not.toMatch(/编辑|写入|保存/);
		} finally {
			setPresetSourceProvider(undefined);
		}
		try {
			// 长 preset 名不能让来源行折行（行数恒定铁律）：截断而不是换行
			setPresetSourceProvider(() => ({ kind: 'manual', label: 'x'.repeat(80) }));
			const lines = build().render(40).map(stripAnsi);
			expect(lines[1]).toMatch(/\.\.\.$/);
			assertWithinWidth(lines, 40);
		} finally {
			setPresetSourceProvider(undefined);
		}
		// 提供方未注入 ≠ 无策略：区分成「来源未知」，接线故障可见
		const noProvider = build().render(70).map(stripAnsi);
		expect(noProvider[1]).toContain('来源：来源未知');
		try {
			setPresetSourceProvider(() => ({}));
			const noPolicy = build().render(70).map(stripAnsi);
			expect(noPolicy[1]).toContain('来源：无策略');
		} finally {
			setPresetSourceProvider(undefined);
		}
	});

	it('/preset 列表页顶部同一行来源', () => {
		try {
			setPresetSourceProvider(() => ({ kind: 'manual', label: 'x' }));
			const panel = new PresetPanelComponent(
				[{ name: 'x', preset: null, scope: undefined, isActive: true } as any],
				{ requestRender: () => {} } as any,
				{ fg: (_c: string, t: string) => t, bold: (t: string) => t } as any,
				() => {},
				0,
			);
			const lines = panel.render(70).map(stripAnsi);
			expect(lines[2]).toContain('来源：会话记忆 · x');
		} finally {
			setPresetSourceProvider(undefined);
		}
	});

	it('`/prompt`（instructions 维度）顶部同样有只读来源行', () => {
		try {
			setPresetSourceProvider(() => ({ kind: 'flag', label: 'plan' }));
			const lines = mountPromptPanel().render(80);
			// 用「策略来源」而非「来源」：下方详情区已有逐组件的 `来源：<文件>`
			expect(lines[1]).toContain('策略来源：--preset plan');
			assertWithinWidth(lines, 80);
		} finally {
			setPresetSourceProvider(undefined);
		}
	});

	it('链展示路径取真正施加策略的最近一层（跳过失败层与零贡献层）', () => {
		expect(pickChainLayerPath(undefined)).toBeUndefined();
		expect(pickChainLayerPath([])).toBeUndefined();
		expect(
			pickChainLayerPath([{ display: '~/repo/.agents/preset.jsonc', summary: ['tools=[]'] }]),
		).toBe('~/repo/.agents/preset.jsonc');
		// 最近一层解析失败（链报告里它也占一层）→ 不能指向它
		expect(
			pickChainLayerPath([
				{ display: '~/a/.agents/preset.jsonc', summary: ['tools=[read]'] },
				{ display: '~/b/.agents/preset.jsonc', summary: [], error: '解析失败' },
			]),
		).toBe('~/a/.agents/preset.jsonc');
		// 最近一层解析成功但零贡献（只写了 name）→ 也跳过
		expect(
			pickChainLayerPath([
				{ display: '~/a/.agents/preset.jsonc', summary: ['skills=[-x]'] },
				{ display: '~/a/b/.agents/preset.jsonc', summary: [] },
			]),
		).toBe('~/a/.agents/preset.jsonc');
		// 全链零贡献 → 回落最近一层（至少给一个可看的路径）
		expect(
			pickChainLayerPath([
				{ display: '~/a/.agents/preset.jsonc', summary: [] },
				{ display: '~/a/b/.agents/preset.jsonc', summary: [] },
			]),
		).toBe('~/a/b/.agents/preset.jsonc');
	});
});
