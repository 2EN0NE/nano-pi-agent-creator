/**
 * Commands Extension
 *
 * 通过 /commands 列出当前会话可用的斜杠命令。
 *
 * 用法：
 *   /commands                → 列出全部命令（带搜索过滤）
 *   /commands <source>       → 按来源过滤（extension/prompt/skill）
 *
 * 与 tools/skills 子模块一致：复用 SettingsList（输入即搜索），
 * Enter 查看命令来源路径，Esc/q 关闭。
 */
import type {
	ExtensionAPI,
	SlashCommandInfo,
	SlashCommandSource,
} from '@earendil-works/pi-coding-agent';
import { type SettingItem } from '@earendil-works/pi-tui';
import { f1HelpAvailable, withPluginHelp } from '@zenone/pi-tui-helpers';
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
			const sources: SlashCommandSource[] = ['extension', 'prompt', 'skill'];
			const filtered = sources.filter((s) => s.startsWith(prefix));
			return filtered.length > 0 ? filtered.map((s) => ({ value: s, label: s })) : null;
		},
		handler: async (args, ctx) => {
			const sourceFilter = args.trim() as SlashCommandSource | '';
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
				// 非 TUI 没有面板（`custom` 在 RPC 下是空实现）：直接给与面板 `?` 同源的文本帮助
				ctx.ui.notify(renderCommandsHelpText(), 'info');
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
					description: cmd.description,
					currentValue: SOURCE_LABEL[cmd.source] ?? cmd.source,
					// values: [''] 让 Enter 触发 onChange（值不变，仅用于「选中执行」语义）
					values: [''],
				}));

				const panel = presetListPanel({
					title: 'preset · 命令',
					theme,
					items,
					enableSearch: true,
					footer: { action: 'Enter 查看来源', rest: '直接输入过滤 · Esc 关闭' },
					refresh: () => tui.requestRender(),
					onChange: (id) => {
						const cmd = commands.find((c) => c.name === id);
						done(undefined);
						if (cmd?.sourceInfo.path) {
							void (async () => {
								// dialog-source: human 命令/面板入口：仅人类主动调用（ADR-0161 B 类）
								const showPath = await ctx.ui.confirm(
									cmd.name,
									`View source path?\n${cmd.sourceInfo.path}`,
								);
								if (showPath) ctx.ui.notify(cmd.sourceInfo.path, 'info');
							})();
						}
					},
					onCancel: () => done(undefined),
				});

				// 列表开了 `enableSearch`（输入即搜索）：`?` 是过滤文字，帮助走 `F1`（ADR-0144 D3）
				return withPluginHelp(panel, {
					commands: commandsCommands,
					title: 'preset · 命令',
					input: true,
					inputHelpAvailable: f1HelpAvailable(keybindings),
					rows: () => tui.terminal.rows,
					refresh: () => tui.requestRender(),
					accent: (text: string) => theme.fg('accent', text),
					hintStyle: (text: string) => theme.fg('dim', text),
					ui: ctx.ui,
					close: () => done(undefined),
				});
			});
		},
	});
}
