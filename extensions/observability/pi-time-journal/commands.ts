/**
 * `/time` 的公开命令声明表 —— 面板内帮助（`?`）的唯一来源（ADR-0139 D6）。
 * 只列真正的命令；面板键位不伪装成命令。
 */
import type { HelpCommand } from '@zenone/pi-tui-helpers';

export const timeCommands: readonly HelpCommand[] = [
	{ usage: '/time', description: '打开时间账本面板（项目 ⇄ 时间线）' },
	{
		usage: '/time export [--project]',
		// 口径非「当日」：导出走 `exportHorizonDays` 的全 horizon（daily.csv 恒 127 行 = 7/30/90），
		// 与面板当前窗口无关（ADR-0104 全量快照）。写错粒度会让人按错的跨度读产物。
		description:
			'导出四件套快照（7/30/90 窗口 + 日历档，与面板当前窗口无关；默认用户级，--project 写项目级）',
	},
	{
		usage: '/time purge --before <YYYY-MM-DD> | --all',
		description: '删原始分片（需确认；按日期删或全删，删后连内存缓冲一起清）',
	},
	{ usage: '/time registry', description: '查看/维护项目登记表' },
];
