/**
 * `/plannotator-tui` 的公开命令声明表 —— 面板内帮助与文本帮助的唯一来源（ADR-0139 D6）。
 * 只列真正的命令；面板键位不伪装成命令。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const plannotatorCommands: readonly HelpCommand[] = [
	{
		usage: '/plannotator-tui',
		description: '打开菜单：文档 / 文件夹 / 变更 / 提交 / agent 回复 / 终端输出',
	},
	{ usage: '/plannotator-tui <路径>', description: '直接评审某个文件或文件夹' },
	{ usage: '/plannotator-tui open', description: '评审仓库根目录（等于省略参数）' },
	{ usage: '/plannotator-tui last', description: '评审最近一条 agent 回复' },
	{ usage: '/plannotator-tui newest', description: '评审最新的文档' },
	{ usage: '/plannotator-tui terminal', description: '评审当前终端输出' },
];

export function renderPlannotatorHelpText(): string {
	return renderHelpText(
		'/plannotator-tui（Herdr 评审入口）',
		plannotatorCommands,
		[
			'选择器内：直接输入过滤  `Enter 打开`  `Esc 取消`（搜索框里按 `F1` 打开帮助）',
			'评审界面由 Herdr 侧打开，不在本仓；本插件只保证入口一致（herdr TUI 与 herdr app 各走自己的子命令族）。',
			'打开位置（当前面板展开 / 右侧 / 下侧）在菜单里设，写的是 plannotator-tui 的 config.toml。',
		].join('\n'),
	);
}
