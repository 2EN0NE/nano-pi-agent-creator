/**
 * `/rewind`、`/checkpoint` 的命令声明表 —— 面板内帮助（`?`）与文本帮助同源（ADR-0139 D6）。
 * 只列真正的命令；面板里的键位不算命令。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const rewindCommands: readonly HelpCommand[] = [
	{ usage: '/rewind', description: '回退到之前的检查点（会话 / 代码 / 两者）' },
	{ usage: '/checkpoint', description: '管理当前目录的检查点存储（查看 / 删除）' },
];

export function renderRewindHelpText(): string {
	return renderHelpText(
		'pi-rewind（检查点回退）',
		rewindCommands,
		'回退选择：`↑↓` 移动  `Enter 选择`  `Esc 取消`；检查点存储：`Tab` 切范围、`Ctrl+S` 排序、`Ctrl+N` 仅命名、`Ctrl+D` 删除存储（与面板 header 显示的键一致）。',
	);
}
