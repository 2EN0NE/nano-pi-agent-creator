/**
 * `/loop` 预设选择面板 —— 从命令闭包里抽出来，便于 headless 断言顶框/页脚与帮助接线
 * （ADR-0139 D2/D6）。行为与迁移前一致：`↑↓` 选择、`Enter` 确认、`Esc` 取消。
 */
import type { Component } from '@earendil-works/pi-tui';
import { Container, SelectList, truncateToWidth, type SelectItem } from '@earendil-works/pi-tui';
import type { ExtensionUIContext, Theme } from '@earendil-works/pi-coding-agent';
import { DynamicBorder } from '@earendil-works/pi-coding-agent';
import { TitleBar, withPluginHelp } from '@zenone/pi-tui-helpers';
import { loopCommands } from './commands.js';

export interface LoopPanelDeps {
	readonly items: readonly SelectItem[];
	readonly theme: Theme;
	readonly onSelect: (value: string) => void;
	readonly onCancel: () => void;
	/** 面板外层的重绘入口（`ui.custom` 给的 tui）。 */
	readonly requestRender: () => void;
}

/** 面板本体（不含 `?` 帮助）。 */
export function createLoopPresetPanel(deps: LoopPanelDeps): Component {
	const { items, theme, onSelect, onCancel, requestRender } = deps;
	const container = new Container();
	container.addChild(
		new TitleBar('loop · 选择循环预设', (str) => theme.fg('accent', theme.bold(str))),
	);

	const selectList = new SelectList([...items], Math.min(items.length, 10), {
		selectedPrefix: (text) => theme.fg('accent', text),
		selectedText: (text) => theme.fg('accent', text),
		description: (text) => theme.fg('muted', text),
		scrollInfo: (text) => theme.fg('dim', text),
		noMatch: (text) => theme.fg('warning', text),
	});
	selectList.onSelect = (item) => onSelect(item.value);
	selectList.onCancel = () => onCancel();

	container.addChild(selectList);
	// footer 用「自截断」组件而不是 `Text`：pi-tui 的 `Text` 永远是折行语义，
	// 窄屏（≤30 列）会把 `Enter 确认 · ↑↓ 选择 · Esc 取消` 折成两行、把底框挤走。
	// 这也是 `presetListPanel` 的 `panelFooter()` 的做法（截断而不是折行）。
	container.addChild({
		invalidate() {},
		render(width: number) {
			return [
				truncateToWidth(
					theme.fg('accent', ' Enter 确认') + theme.fg('dim', ' · ↑↓ 选择 · Esc 取消'),
					width,
				),
			];
		},
	});
	container.addChild(new DynamicBorder((str) => theme.fg('accent', str)));

	return {
		render(width: number) {
			// 每行 truncateToWidth 兜底（docs/ui/template-ui/AGENTS.md 第 4 条）
			return container.render(width).map((line) => truncateToWidth(line, width));
		},
		invalidate() {
			container.invalidate();
		},
		handleInput(data: string) {
			selectList.handleInput(data);
			requestRender();
		},
	};
}

/** 给面板挂 `?` 帮助（导出供测试复用同一套接线）。 */
export function withLoopPanelHelp(
	panel: Component,
	opts: {
		tui: { terminal: { rows: number }; requestRender: () => void };
		theme: Theme;
		ui: {
			getEditorText: () => string;
			setEditorText: (text: string) => void;
			confirm: ExtensionUIContext['confirm'];
		};
		onCancel: () => void;
	},
): Component {
	return withPluginHelp(panel, {
		commands: loopCommands,
		title: 'loop',
		rows: () => opts.tui.terminal.rows,
		refresh: () => opts.tui.requestRender(),
		accent: (text: string) => opts.theme.fg('accent', text),
		hintStyle: (text: string) => opts.theme.fg('dim', text),
		ui: opts.ui,
		close: () => opts.onCancel(),
	});
}
