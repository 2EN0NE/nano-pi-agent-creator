/**
 * `/rate-limit` 面板外壳（ADR-0139 D1/D2/D6）。
 *
 * 纯外壳：顶框（英文插件名）+ 列表 + footer（倒数第二行，供 `?` 帮助注入提示）+ 底框。
 * 列表由调用方注入（Pi `SettingsList`），本模块不碰配置读写，便于 headless 验证。
 */
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import type { Component } from '@earendil-works/pi-tui';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { TitleBar, bottomBorder, withPluginHelp } from '@zenone/pi-tui-helpers';
import { rateLimitCommands } from './commands.js';

export interface RateLimitPanelDeps {
	tui: { requestRender: () => void; terminal: { rows: number } };
	theme: { fg: (color: any, text: string) => string; bold: (text: string) => string };
	/**
	 * 列表主体（SettingsList 等）。**必须传取值器**：调用方在「添加/删除/编辑模型配置」时会
	 * 重新构造 `SettingsList`（`settingsList = new SettingsList(...)`），按值捕获会让面板此后
	 * 一直渲染/路由旧实例，新增的模型配置永远不出现。
	 */
	list: () => Component;
	/** Esc / q / 完成项 */
	onClose: () => void;
	/** 帮助回填用的编辑器与确认框（直接传 `ctx.ui`） */
	ui: Pick<ExtensionUIContext, 'getEditorText' | 'setEditorText' | 'confirm'>;
	/** 列表之前的取消兜底：返回 true 表示已消费该输入（面板自己关闭） */
	beforeInput?: (data: string) => boolean;
}

export function createRateLimitPanel(deps: RateLimitPanelDeps): Component {
	const { tui, theme } = deps;
	const accent = (text: string) => theme.fg('accent', text);
	const dim = (text: string) => theme.fg('dim', text);

	const panel: Component = {
		render(width: number): string[] {
			const lines: string[] = [];
			const titleBar = new TitleBar('Rate Limiter', (s) => theme.fg('accent', theme.bold(s)));
			lines.push(...titleBar.render(width));
			lines.push('');
			lines.push(...deps.list().render(width));
			// 共享 SettingsList 例外：Enter 与 Space 都会 activateItem（切换/编辑）。
			// footer 必须两个键都说；后续若替换控件再收回单键语义。
			lines.push('  ' + accent('Enter/Space 编辑/切换') + dim(' · ↑↓ 移动 · Esc 关闭'));
			lines.push(accent(bottomBorder(width)));
			return lines.map((line) => truncateToWidth(line, width));
		},
		invalidate(): void {
			deps.list().invalidate?.();
		},
		handleInput(data: string): void {
			if (deps.beforeInput?.(data)) return;
			deps.list().handleInput?.(data);
			tui.requestRender();
		},
	};

	return withPluginHelp(panel, {
		commands: rateLimitCommands,
		title: 'pi-rate-limiter',
		rows: () => tui.terminal.rows,
		refresh: () => tui.requestRender(),
		accent,
		hintStyle: dim,
		ui: deps.ui,
		close: deps.onClose,
	});
}
