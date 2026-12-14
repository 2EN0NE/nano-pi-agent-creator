import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Key, matchesKey, truncateToWidth, type Component } from '@earendil-works/pi-tui';
import {
	bottomBorder,
	makePanelTheme,
	renderLabeledRow,
	statusWord,
	topBorder,
	withPluginHelp,
	type LabeledRow,
	type PanelTheme,
} from '@zenone/pi-tui-helpers';
import { createLogger } from '@zenone/pi-logger';
import { state } from '../state.js';
import { resourceTreeCommands } from '../commands.js';
import { showWidget, hideWidget, updateWidget } from './core.js';

const log = createLogger('resources-tree:panel');

/** 一行设置：名字 / 类别 / 当前状态词 + 切换动作（行形态见 `renderLabeledRow`）。 */
export interface SettingsRow extends LabeledRow {
	toggle: () => void;
}

/** 概览计数；全 0 时面板显示空态。 */
export interface ResourceCounts {
	tools: number;
	skills: number;
	context: number;
}

const PANEL_TITLE = '── Resource Tree Settings ';
const NAME_WIDTH_MAX = 14;
const CATEGORY_WIDTH = 6;

/**
 * `/resource-tree` 面板：纯横线 Panel + 设置行 List + 资源概览 + 空态。
 *
 * 键位（ADR-0139 §3.6）：`Space` 切换，`↑↓` 选择，`Esc` 关闭；`Enter` 不绑定
 * 动作（本面板没有下一层），避免「Enter 被当成切换」。
 */
export class ResourceTreeSettingsPanel implements Component {
	private selected = 0;
	private rows: SettingsRow[] = [];
	private counts: ResourceCounts = { tools: 0, skills: 0, context: 0 };

	constructor(
		private readonly tui: { requestRender: () => void },
		private readonly theme: PanelTheme,
		private readonly settings: () => SettingsRow[],
		private readonly readCounts: () => ResourceCounts,
		private readonly onClose: () => void,
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		const th = this.theme;
		this.rows = this.settings();
		this.counts = this.readCounts();
		this.selected = Math.min(this.selected, Math.max(0, this.rows.length - 1));

		const lines: string[] = [];
		// 顶框英文（与插件名对应），其余文案中文（ADR-0139 D2）
		lines.push(truncateToWidth(th.fg('accent', th.bold(topBorder(PANEL_TITLE, width))), width));
		lines.push(truncateToWidth(' ' + this.summaryLine(), width));
		lines.push('');
		const nameWidth = Math.min(NAME_WIDTH_MAX, Math.max(6, Math.floor(width * 0.3)));
		for (let i = 0; i < this.rows.length; i++) {
			const row = this.rows[i];
			const selected = i === this.selected;
			const line = renderLabeledRow(row, {
				nameWidth,
				categoryWidth: CATEGORY_WIDTH,
				selected,
			});
			lines.push(truncateToWidth(selected ? th.fg('accent', line) : line, width));
		}
		lines.push('');
		// 动作标记在前（窄宽度先保动作，再保导航键）
		lines.push(
			truncateToWidth(
				` ${th.fg('accent', 'Space 切换')}${th.fg('dim', ' · Esc 关闭')}`,
				width,
			),
		);
		lines.push(truncateToWidth(th.fg('accent', bottomBorder(width)), width));
		return lines;
	}

	handleInput(data: string): void {
		// 输入可能早于首帧（custom 组件挂载后才 render），这里补一次取行
		this.rows = this.settings();
		if (matchesKey(data, Key.escape)) {
			this.onClose();
			return;
		}
		if (matchesKey(data, Key.up)) {
			this.selected = Math.max(0, this.selected - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.down)) {
			this.selected = Math.min(Math.max(0, this.rows.length - 1), this.selected + 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.space)) {
			this.rows[this.selected]?.toggle();
			this.tui.requestRender();
		}
	}

	/**
	 * 概览行；三类全 0 时给空态文案（工具数取**生效集**，被 preset 遮罩会归零）。
	 */
	private summaryLine(): string {
		const { tools, skills, context } = this.counts;
		if (tools + skills + context === 0) {
			return this.theme.fg('dim', '没有可见资源（可能被 preset 裁剪）');
		}
		const body = `资源  工具 ${tools} · 技能 ${skills} · 上下文 ${context}`;
		return this.theme.fg('muted', body);
	}
}

/** Open the settings panel. */
export function openSettings(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	// dialog-source: human 状态区入口：设置面板仅人类主动打开（ADR-0161 B 类）
	void ctx.ui.custom<void>((tui, theme, _kb, done) => {
		const settings = (): SettingsRow[] => [
			{
				name: '常驻面板',
				category: '视图',
				value: statusWord(state.widgetVisible),
				toggle: () => {
					if (state.widgetVisible) hideWidget(ctx);
					else showWidget(ctx);
					log.info('toggle visible=%s', state.widgetVisible);
				},
			},
			{
				name: '面板模式',
				category: '布局',
				value: state.widgetCollapsed ? '已收起' : '已展开',
				toggle: () => {
					state.widgetCollapsed = !state.widgetCollapsed;
					updateWidget(ctx);
					log.info('toggle collapsed=%s', state.widgetCollapsed);
				},
			},
		];
		const panel = new ResourceTreeSettingsPanel(
			tui,
			makePanelTheme(theme),
			settings,
			() => ({
				// 生效集（不是 getAllTools 的已注册集）：preset 遮罩后应归零，面板才答得上「为什么没有」
				tools: state.pi?.getActiveTools().length ?? 0,
				skills: state.fsSkillCount,
				context: state.loadedContextFiles?.length ?? 0,
			}),
			() => done(undefined),
		);
		return withPluginHelp(panel, {
			commands: resourceTreeCommands,
			title: 'resources-tree',
			rows: () => tui.terminal.rows,
			refresh: () => tui.requestRender(),
			accent: (s) => theme.fg('accent', s),
			hintStyle: (s) => theme.fg('dim', s),
			ui: ctx.ui,
			close: () => done(undefined),
		});
	});
}
