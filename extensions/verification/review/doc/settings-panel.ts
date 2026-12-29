/**
 * doc-review / settings-panel — 单屏 3 行的分块设置（ADR-0078 决策 5）
 *
 * 入口挂在 `/review doc` 第一屏（不是策略选择页）：否则「要审一篇 ≥8000 字符的文档
 * 才能改 8000 这个阈值」是死锁。
 */

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { DynamicBorder } from '@earendil-works/pi-coding-agent';
import { Container, SelectList, Text, type SelectItem } from '@earendil-works/pi-tui';
import { TitleBar, withPluginHelp } from '@zenone/pi-tui-helpers';
import { docReviewCommands } from './command-help.js';
import { loadConfig, saveConfig } from './config.js';
import { CHUNK_STRATEGIES, CONFIG_BOUNDS, type ChunkStrategy } from './types.js';

const STRATEGY_LABELS: Record<ChunkStrategy, string> = {
	headings: '按标题分',
	equal: '均分 N 段',
	agent: 'Agent 自主分',
};

/** 面板三行（导出以便断言「当前值 + 合法区间」都显示出来） */
export function buildSettingsItems(config: {
	splitThresholdChars: number;
	defaultStrategy: ChunkStrategy;
	maxChunks: number;
}): SelectItem[] {
	return [
		{
			value: 'splitThresholdChars',
			label: `分块阈值      ${config.splitThresholdChars} 字符`,
			description: `(≥ 该值才询问拆分；${CONFIG_BOUNDS.splitThresholdChars.min}-${CONFIG_BOUNDS.splitThresholdChars.max})`,
		},
		{
			value: 'defaultStrategy',
			label: `默认策略      ${STRATEGY_LABELS[config.defaultStrategy]}`,
			description: '(回车循环切换)',
		},
		{
			value: 'maxChunks',
			label: `块数上限      ${config.maxChunks}`,
			description: `(超出即判计划不可用；${CONFIG_BOUNDS.maxChunks.min}-${CONFIG_BOUNDS.maxChunks.max})`,
		},
		{ value: 'close', label: '返回', description: '' },
	];
}

export async function openSettingsPanel(ctx: ExtensionContext): Promise<void> {
	// 面板是终端专用组件（ADR-0068 D8）：RPC 下 custom 是空实现，进来只会静默无反应
	if (ctx.mode !== 'tui') {
		ctx.ui.notify('分块设置需要 TUI 交互模式（RPC 下无面板组件）', 'error');
		return;
	}

	while (true) {
		const { config, warnings } = loadConfig();
		const items = buildSettingsItems(config);

		const choice = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
			const container = new Container();
			container.addChild(
				new TitleBar('doc-review · 分块设置', (s) => theme.fg('accent', theme.bold(s))),
			);
			const list = new SelectList(items, items.length, {
				selectedPrefix: (t) => theme.fg('accent', t),
				selectedText: (t) => theme.fg('accent', t),
				description: (t) => theme.fg('muted', t),
				scrollInfo: (t) => theme.fg('dim', t),
				noMatch: (t) => theme.fg('warning', t),
			});
			list.onSelect = (item) => done(item.value);
			list.onCancel = () => done(null);
			container.addChild(list);
			container.addChild(new Text(theme.fg('dim', '非法值会自动回落到安全区间')));
			if (warnings.length > 0) {
				container.addChild(new Text(theme.fg('warning', warnings[0]), 1, 0));
			}
			container.addChild(
				new Text(
					theme.fg('accent', 'Enter 编辑') + theme.fg('dim', ' · ↑↓ 选择 · Esc 返回'),
				),
			);
			container.addChild(new DynamicBorder((s) => theme.fg('accent', s)));
			return withPluginHelp(
				{
					render: (width: number) => container.render(width),
					invalidate: () => container.invalidate(),
					handleInput: (data: string) => {
						list.handleInput(data);
						tui.requestRender();
					},
				},
				{
					commands: docReviewCommands,
					title: 'doc-review',
					rows: () => tui.terminal.rows,
					refresh: () => tui.requestRender(),
					accent: (text: string) => theme.fg('accent', text),
					hintStyle: (text: string) => theme.fg('dim', text),
					ui: ctx.ui,
					close: () => done(null),
				},
			);
		});

		if (!choice || choice === 'close') return;

		if (choice === 'defaultStrategy') {
			const index = CHUNK_STRATEGIES.indexOf(config.defaultStrategy);
			const next = CHUNK_STRATEGIES[(index + 1) % CHUNK_STRATEGIES.length];
			if (!saveConfig({ ...config, defaultStrategy: next })) {
				ctx.ui.notify('写入文稿分块配置失败（详见 review 日志），设置未更改', 'error');
				continue;
			}
			ctx.ui.notify(`默认策略：${STRATEGY_LABELS[next]}`, 'info');
			continue;
		}

		const isThreshold = choice === 'splitThresholdChars';
		const current = isThreshold ? config.splitThresholdChars : config.maxChunks;
		const bounds = isThreshold ? CONFIG_BOUNDS.splitThresholdChars : CONFIG_BOUNDS.maxChunks;
		const label = isThreshold ? '分块阈值（字符）' : '块数上限';
		// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
		const input = await ctx.ui.input(
			`${label}（当前 ${current}，区间 ${bounds.min}-${bounds.max}；直接回车保留）`,
			String(current),
		);
		if (input === undefined) continue;
		const trimmed = input.trim();
		if (trimmed === '') continue;
		const parsed = Number.parseInt(trimmed, 10);
		if (!Number.isFinite(parsed)) {
			ctx.ui.notify(`"${trimmed}" 不是数字，已保留 ${current}`, 'warning');
			continue;
		}
		const clamped = Math.min(bounds.max, Math.max(bounds.min, parsed));
		if (clamped !== parsed) {
			ctx.ui.notify(`${parsed} 超出区间，已回落到 ${clamped}`, 'warning');
		}
		if (
			!saveConfig({
				...config,
				[isThreshold ? 'splitThresholdChars' : 'maxChunks']: clamped,
			})
		) {
			ctx.ui.notify('写入文稿分块配置失败（详见 review 日志），设置未更改', 'error');
			continue;
		}
	}
}
