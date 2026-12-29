import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import * as sched from './api.js';
import { openSchedulePanel } from './ui.ts';

const log = createLogger('pi-schedule');

export default function (pi: ExtensionAPI) {
	pi.registerCommand('schedule', {
		description: '定时任务总控：查看/暂停/注册/注销各插件接入的系统定时任务',
		handler: async (args, ctx) => {
			const parts = String(args || '')
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			// 只读子命令：巡检指定目录（默认当前工作目录）是否存在未接入总控的自定义调度。
			if (parts[0] === 'audit') {
				const target = parts[1] || (ctx as { cwd?: string }).cwd || process.cwd();
				try {
					const result = sched.runAudit(target);
					ctx.ui?.notify?.(
						sched.formatAuditReport(result),
						result.errorCount > 0 ? 'error' : 'info',
					);
					log.info(
						'schedule audit target=%s errors=%d warns=%d files=%d',
						target,
						result.errorCount,
						result.warnCount,
						result.scannedFiles,
					);
				} catch (error) {
					log.warn(
						'schedule audit failed: %s',
						error instanceof Error ? error.message : 'unknown',
					);
					ctx.ui?.notify?.('执行 schedule 审计失败，请查看日志', 'error');
				}
				return;
			}
			const isTui = ctx.mode === 'tui' && typeof ctx.ui?.custom === 'function';
			if (!isTui) {
				const root = sched.defaultRoot();
				const gate = sched.readGate(root);
				const registry = sched.readRegistry(root);
				const tasks = Object.values(registry.tasks);
				ctx.ui?.notify?.(
					`调度总闸：${!gate.readable ? '不可读取（按禁止处理）' : gate.global ? '开' : '关'}；登记任务 ${tasks.length} 个${
						tasks.length
							? `：${tasks.map((task) => `${task.label}(${task.taskId})`).join('、')}`
							: ''
					}`,
					'info',
				);
				return;
			}
			try {
				await openSchedulePanel({ ctx, pi });
			} catch (error) {
				log.warn('panel failed: %s', error instanceof Error ? error.message : 'unknown');
				ctx.ui?.notify?.('打开定时任务总控面板失败，请查看日志', 'error');
			}
		},
	});
}
