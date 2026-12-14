import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { getRepoDir } from '../engine';
import path from 'node:path';
import { CheckpointSelectorComponent, type SessionListProgress } from './checkpoint-selector';
import { buildCheckpointSessions, deleteCheckpointStorage, fileExists } from './checkpoint-storage';
import { f1HelpAvailable, withPluginHelp } from '@zenone/pi-tui-helpers';
import { renderRewindHelpText, rewindCommands } from '../command-help.js';

async function openCheckpointSelector(ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.ui.custom) {
		// 非交互没有面板：回落到与面板 `?` 同源的文本帮助（ADR-0139 D6）
		ctx.ui.notify(renderRewindHelpText(), 'info');
		const sessions = await buildCheckpointSessions(ctx.cwd, 'current');
		// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
		await ctx.ui.select(
			'检查点存储：',
			sessions.map((session) => session.name ?? session.firstMessage),
		);
		return;
	}

	const currentSessionFile = ctx.sessionManager.getSessionFile();
	const currentRepoDir = getRepoDir(currentSessionFile, ctx.cwd);
	const currentSelectorPath =
		currentSessionFile && (await fileExists(path.join(currentRepoDir, '.git')))
			? currentRepoDir
			: (currentSessionFile ?? currentRepoDir);

	await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
		const selector = new CheckpointSelectorComponent({
			currentLoader: (onProgress?: SessionListProgress) =>
				buildCheckpointSessions(ctx.cwd, 'current', onProgress),
			allLoader: (onProgress?: SessionListProgress) =>
				buildCheckpointSessions(ctx.cwd, 'all', onProgress),
			deleteStorage: (session) =>
				deleteCheckpointStorage(session, ctx.sessionManager.getSessionFile()),
			currentSessionPath: currentSelectorPath,
			requestRender: () => tui.requestRender(),
			onClose: () => done(undefined),
			theme,
			keybindings,
		});

		// `?` 打开命令帮助（与文本帮助同源）；提示注入 header 的提示行。
		// 搜索框常驻且支持 `re:<正则>`：`?` 是正则量词，帮助必须走 `F1`（ADR-0139 D6）。
		return withPluginHelp(selector, {
			commands: rewindCommands,
			title: 'pi-rewind',
			input: true,
			inputHelpAvailable: f1HelpAvailable(keybindings),
			rows: () => tui.terminal.rows,
			refresh: () => tui.requestRender(),
			accent: (text: string) => theme.fg('accent', text),
			hintStyle: (text: string) => theme.fg('muted', text),
			ui: ctx.ui,
			close: () => done(undefined),
			footer: () => selector.footerIndex,
		});
	});
}

export function registerCheckpointStorageCommand(pi: ExtensionAPI): void {
	pi.registerCommand('checkpoint', {
		description: 'Manage checkpoint storage for the current directory',
		handler: async (_args, ctx) => {
			await openCheckpointSelector(ctx);
		},
	});
}
