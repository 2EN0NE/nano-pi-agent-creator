/**
 * Commands Extension
 *
 * 通过 /commands 列出当前会话可用的斜杠命令。
 *
 * 用法：
 *   /commands                → 列出全部命令（带搜索过滤）
 *   /commands <source>       → 按来源过滤（extension/prompt/skill）
 *   /commands help           → 显示 /commands 帮助
 *
 * 与 tools/skills 子模块一致：复用 SettingsList（输入即搜索），
 * Enter 在面板内进入来源详情；Esc 逐级返回并保留过滤/选中/滚动。
 */
import type {
	ExtensionAPI,
	SlashCommandInfo,
	SlashCommandSource,
} from '@earendil-works/pi-coding-agent';
import { Key, matchesKey, truncateToWidth, type SettingItem } from '@earendil-works/pi-tui';
import { bottomBorder, f1HelpAvailable, topBorder, withPluginHelp } from '@zenone/pi-tui-helpers';
import { commandsCommands, presetListPanel, renderCommandsHelpText } from './command-help.js';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('commands');

const SOURCE_LABEL: Record<SlashCommandSource, string> = {
	extension: '扩展',
	prompt: '提示词',
	skill: '技能',
};

export default function commandsExtension(pi: ExtensionAPI) {
	log.debug('Registering /commands command');
	pi.registerCommand('commands', {
		description: '列出可用的斜杠命令',
		getArgumentCompletions: (prefix) => {
			const sources: Array<SlashCommandSource | 'help'> = [
				'extension',
				'prompt',
				'skill',
				'help',
			];
			const filtered = sources.filter((s) => s.startsWith(prefix));
			return filtered.length > 0 ? filtered.map((s) => ({ value: s, label: s })) : null;
		},
		handler: async (args, ctx) => {
			const rawArg = args.trim();
			if (rawArg === 'help') {
				ctx.ui.notify(renderCommandsHelpText(), 'info');
				return;
			}
			const sourceFilter = rawArg as SlashCommandSource | '';
			const commands = pi.getCommands();
			const filtered = sourceFilter
				? commands.filter((c) => c.source === sourceFilter)
				: commands;
			log.debug(
				'Executed /commands: filter=%s, total=%d, filtered=%d',
				sourceFilter || '(all)',
				commands.length,
				filtered.length,
			);

			if (ctx.mode !== 'tui') {
				if (filtered.length === 0) {
					ctx.ui.notify(
						sourceFilter ? `没有来源为 ${sourceFilter} 的命令` : '没有可用命令',
						'info',
					);
					return;
				}
				const lines = filtered.map(
					(cmd) =>
						`/${cmd.name}  [${SOURCE_LABEL[cmd.source] ?? cmd.source}]${cmd.description ? ` ${cmd.description}` : ''}`,
				);
				ctx.ui.notify(`可用命令（${filtered.length}）：\n${lines.join('\n')}`, 'info');
				return;
			}

			if (filtered.length === 0) {
				ctx.ui.notify(
					sourceFilter ? `没有来源为 ${sourceFilter} 的命令` : '没有可用命令',
					'info',
				);
				return;
			}

			// dialog-source: human 命令/面板入口：仅人类主动调用（ADR-0161 B 类）
			await ctx.ui.custom((tui, theme, keybindings, done) => {
				const items: SettingItem[] = filtered.map((cmd: SlashCommandInfo) => ({
					id: cmd.name,
					label: `/${cmd.name}`,
					description: cmd.description ?? '',
					currentValue: SOURCE_LABEL[cmd.source] ?? cmd.source,
					// values: [''] 让 Enter 触发 onChange（值不变，仅用于「选中执行」语义）
					values: [''],
				}));

				type Detail = {
					name: string;
					description: string;
					source: string;
					path?: string;
				};
				let detail: Detail | null = null;

				const listPanel = presetListPanel({
					title: 'preset · 命令',
					theme,
					items,
					enableSearch: true,
					footer: { action: 'Enter 查看来源', rest: '直接输入过滤 · Esc 关闭' },
					refresh: () => tui.requestRender(),
					onChange: (id) => {
						const cmd = commands.find((c) => c.name === id);
						if (!cmd) return;
						const item = items.find((it) => it.id === id);
						if (item) item.currentValue = SOURCE_LABEL[cmd.source] ?? cmd.source;
						detail = {
							name: cmd.name,
							description: cmd.description ?? '',
							source: SOURCE_LABEL[cmd.source] ?? cmd.source,
							path: cmd.sourceInfo.path,
						};
						tui.requestRender();
					},
					onCancel: () => done(undefined),
				});

				// 详情页固定 9 行；与列表同屏时必须行数一致（§7.3.1 铁律①），不足补空行。
				const DETAIL_ROWS = 9;
				const padBeforeFooter = (lines: readonly string[], target: number): string[] => {
					if (lines.length >= target) return [...lines];
					const head = lines.slice(0, lines.length - 2);
					const tail = lines.slice(lines.length - 2);
					return [
						...head,
						...Array.from({ length: target - lines.length }, () => ''),
						...tail,
					];
				};
				const buildDetailLines = (width: number, d: Detail): string[] => [
					theme.fg('accent', topBorder('── preset · 命令来源 ', width)),
					'',
					`  命令  /${d.name}`,
					// 单行字段：description 来自 registerCommand/SKILL 描述，可能含换行；
					// truncateToWidth 不处理 `\n`，直接内插会撑破固定行数（§7.5 第 5 条）。
					`  说明  ${d.description.replace(/\s*\n+\s*/g, ' · ') || '（无描述）'}`,
					`  来源  ${d.source}`,
					`  路径  ${d.path ?? '（该命令没有来源路径）'}`,
					'',
					// 路径行已在上面显式说明「没有来源路径」时，不再宣称 Enter 能显示路径
					d.path
						? `  ${theme.fg('accent', 'Enter 显示来源路径')}${theme.fg('dim', ' · Esc 返回列表')}`
						: `  ${theme.fg('dim', 'Esc 返回列表')}`,
					theme.fg('accent', bottomBorder(width)),
				];

				const panel = {
					render(width: number): readonly string[] {
						const listLines = listPanel.render(width);
						const base = detail ? buildDetailLines(width, detail) : listLines;
						const rows = Math.max(listLines.length, DETAIL_ROWS);
						return padBeforeFooter(base, rows).map((line) =>
							truncateToWidth(line, width),
						);
					},
					invalidate(): void {
						listPanel.invalidate();
					},
					handleInput(data: string): void {
						// 不开 `q` 别名：启用搜索时 `q` 是过滤文字（SettingsList 会把它送进搜索框）
						if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
							if (detail) {
								detail = null;
								tui.requestRender();
							} else {
								done(undefined);
							}
							return;
						}
						if (detail) {
							if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
								if (detail.path) ctx.ui.notify(detail.path, 'info');
								detail = null;
								tui.requestRender();
							}
							return;
						}
						listPanel.handleInput?.(data);
					},
				};

				// 列表开了 `enableSearch`（输入即搜索）：`?` 是过滤文字，帮助走 `F1`（ADR-0144 D3）
				return withPluginHelp(panel, {
					commands: commandsCommands,
					title: 'preset · 命令',
					input: true,
					inputHelpAvailable: f1HelpAvailable(keybindings),
					rows: () => tui.terminal.rows,
					refresh: () => tui.requestRender(),
					accent: (text) => theme.fg('accent', text),
					hintStyle: (text) => theme.fg('dim', text),
					ui: ctx.ui,
					close: () => done(undefined),
				});
			});
		},
	});
}
