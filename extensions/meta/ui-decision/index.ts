import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, Key, truncateToWidth } from '@earendil-works/pi-tui';
import { createLogger } from '@zenone/pi-logger';
import { createDecisionState } from './state.js';
import {
	bottomBorder,
	topBorder,
	withPluginHelp,
	modelTakeoverLabel,
	watchModelTakeover,
	animateModelTakeover,
	type ModelTakeover,
} from '@zenone/pi-tui-helpers';

const log = createLogger('ui-decision');

const COMMAND = {
	usage: '/ui-decision',
	description: '管理各插件的决策模型能力开关。Space 切换；总控允许不等于模型接管。',
};

type Capability = {
	plugin: string;
	id: string;
	label: string;
	description: string;
	takeover?: (ctx: ExtensionContext) => Promise<ModelTakeover>;
};

export default function (pi: ExtensionAPI) {
	const state = createDecisionState();
	pi.events.on('ui-decision:query', (value) => {
		const query = value as {
			id: string;
			begin?: () => void;
			reply: (token: string | null) => void;
		};
		query.begin?.();
		query.reply(state.token(query.id));
	});

	pi.registerCommand('ui-decision', {
		description: COMMAND.description,
		handler: async (_args, ctx) => {
			const capabilities = new Map<string, Capability>();
			pi.events.emit('ui-decision:discover', (capability: Capability) =>
				capabilities.set(capability.id, capability),
			);
			const entries = [...capabilities.values()].sort(
				(a, b) => a.plugin.localeCompare(b.plugin) || a.label.localeCompare(b.label),
			);
			const plugins = [...new Set(entries.map(({ plugin }) => plugin))];
			if (ctx.mode !== 'tui') {
				const status = state.snapshot();
				ctx.ui.notify(
					entries
						.map((c) => {
							const setting = status(c.id);
							return `${c.plugin} · ${c.label}：${!setting ? '状态不可读取' : setting.allowed ? '允许' : '禁用'}`;
						})
						.join('\n') || '没有接入的模型能力',
					'info',
				);
				return;
			}
			const listHeight = Math.max(
				plugins.length,
				...plugins.map((name) => entries.filter((row) => row.plugin === name).length),
			);
			// dialog-source: human 命令入口：/ui-decision 面板，仅人类主动调用（ADR-0161 B 类）
			await ctx.ui.custom<void>((tui, theme, _kb, done) => {
				let plugin = 0;
				let selected = 0;
				let detail = false;
				let message = '';
				const rows = () => entries.filter((row) => row.plugin === plugins[plugin]);
				const animation = animateModelTakeover(() => tui.requestRender());
				const checks = new Map(
					entries.map((entry) => [
						entry.id,
						watchModelTakeover(
							async () => {
								if (!state.snapshot()(entry.id)?.allowed)
									return '总控禁用或不可读取';
								return (await entry.takeover?.(ctx)) ?? '模型不可用';
							},
							() => tui.requestRender(),
							(error) =>
								log.warn('判定模型接管状态读取失败', {
									plugin: entry.plugin,
									id: entry.id,
									err: error,
								}),
						),
					]),
				);
				const panel = {
					invalidate() {},
					dispose() {
						animation.stop();
						for (const check of checks.values()) check.dispose();
					},
					render(width: number) {
						const current = detail ? rows() : [];
						const status = state.snapshot();
						const list = detail
							? current.map((c) => {
									const setting = status(c.id);
									return `[${!setting ? '?' : setting.allowed ? 'x' : ' '}] ${c.label}`;
								})
							: plugins;
						const focus = detail ? selected : plugin;
						const available = Math.max(1, Math.min(tui.terminal.rows - 8, listHeight));
						const offset = Math.max(0, focus - available + 1);
						const visible = list.length
							? list.slice(offset, offset + available)
							: ['没有接入的模型能力'];
						const color = theme.getColorMode?.();
						const values = current
							.slice(offset, offset + available)
							.map((entry) =>
								status(entry.id)?.allowed
									? checks.get(entry.id)!.get()
									: '总控禁用或不可读取',
							);
						animation.set(!!color && values.includes('模型接管'));
						return [
							topBorder('── ui-decision ', width),
							...Array.from({ length: available }, (_, i) => {
								const row = visible[i];
								if (!row) return '';
								const base =
									list.length && focus === offset + i
										? theme.fg('accent', `  > ${row}`)
										: `    ${row}`;
								return values[i]
									? `${base} · ${modelTakeoverLabel(values[i], performance.now(), color)}`
									: base;
							}),
							detail
								? `  ${message || (!status(current[selected]?.id) ? '状态不可读取' : current[selected]?.description) || ''}`
								: '',
							detail
								? '  Esc 返回 · Space 切换'
								: plugins.length
									? '  Esc 返回 · Enter 查看能力'
									: '  Esc 返回',
							bottomBorder(width),
						].map((line) => truncateToWidth(line, width));
					},
					handleInput(data: string) {
						if (matchesKey(data, Key.escape)) {
							if (!detail) return done();
							detail = false;
						} else if (!detail && plugins.length && matchesKey(data, Key.enter)) {
							detail = true;
							selected = 0;
						} else if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
							const step = matchesKey(data, Key.up) ? -1 : 1;
							if (detail)
								selected = Math.max(
									0,
									Math.min(rows().length - 1, selected + step),
								);
							else plugin = Math.max(0, Math.min(plugins.length - 1, plugin + step));
						} else if (detail && matchesKey(data, Key.space)) {
							const { id } = rows()[selected];
							const result = state.toggle(id);
							if (typeof result === 'boolean') {
								message = result ? '允许；插件仍按自身设置运行' : '已禁用模型能力';
								pi.events.emit('ui-decision:changed', { id, allowed: result });
							} else if (result === 'locked') {
								message = '保存失败：写锁未释放；请重试（恢复见 README）';
							} else if (result === 'cleanup-failed') {
								message = '写锁释放失败；当前状态以磁盘为准，请检查日志';
							} else if (result === 'unreadable') {
								message = '配置不可读取；请检查用户级配置和日志';
							} else {
								message = '保存失败；开关未更改';
							}
							tui.requestRender();
							return;
						}
						message = '';
						tui.requestRender();
					},
				};
				return withPluginHelp(panel, {
					commands: [COMMAND],
					title: 'ui-decision',
					rows: () => tui.terminal.rows,
					refresh: () => tui.requestRender(),
					accent: (s) => theme.fg('accent', s),
					ui: ctx.ui,
					close: done,
					visibility: (visible) => {
						if (!visible) animation.stop();
					},
				});
			});
		},
	});
}
