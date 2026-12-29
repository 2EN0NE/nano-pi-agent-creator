/**
 * pi-logger — 工具钩子链开销告警（作品单 05）
 *
 * 覆盖：默认阈值 300ms、边界不误报、超阈值字段齐全、并发批标记、阈值可配置。
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupLifecycleCapture } from '../../../extensions/meta/pi-logger/lifecycle-capture';
import { loadConfiguration } from '../../../extensions/meta/pi-logger/config';
import { noteAttendedWait } from '../../../extensions/meta/pi-logger/api';
import { LOG_EVENT_CHANNEL, type LogEvent } from '../../../extensions/meta/pi-logger/types';

type Handler = (...args: unknown[]) => unknown;

function boot() {
	const handlers = new Map<string, Handler[]>();
	const events: LogEvent[] = [];
	const fakePi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		events: {
			emit(channel: string, event: LogEvent) {
				if (channel === LOG_EVENT_CHANNEL) events.push(event);
			},
		},
	};
	const ctx = {
		sessionManager: { getSessionId: () => 's-logger' },
	};
	setupLifecycleCapture(fakePi as never, ctx as never, 'startup');
	const emit = (event: string, payload: unknown) => {
		for (const h of handlers.get(event) ?? []) h(payload);
	};
	return { emit, events };
}

describe('pi-logger 工具钩子链开销告警', () => {
	const nowSpy = vi.spyOn(performance, 'now');

	afterAll(() => {
		nowSpy.mockRestore();
	});

	it('阈值内不告警；等于阈值也不告警（严格大于）', () => {
		nowSpy.mockReturnValue(1000);
		const { emit, events } = boot();
		emit('tool_execution_start', { toolCallId: 't1', toolName: 'bash', args: {} });
		nowSpy.mockReturnValue(1300); // wall=300, exec=0 → overhead=300（等于阈值）
		emit('tool_execution_end', {
			toolCallId: 't1',
			toolName: 'bash',
			result: {},
			isError: false,
			durationMs: 0,
		});
		expect(events.filter((e) => e.level === 'warn')).toHaveLength(0);
	});

	it('超阈值打 warn，字段齐全（工具名/wall/exec/overhead/并发=false）', () => {
		nowSpy.mockReturnValue(2000);
		const { emit, events } = boot();
		emit('tool_execution_start', { toolCallId: 't2', toolName: 'bash', args: {} });
		nowSpy.mockReturnValue(2500); // wall=500, exec=100 → overhead=400 > 300
		emit('tool_execution_end', {
			toolCallId: 't2',
			toolName: 'bash',
			result: {},
			isError: false,
			durationMs: 100,
		});
		const warns = events.filter((e) => e.level === 'warn');
		expect(warns).toHaveLength(1);
		expect(warns[0]?.message).toContain('hook overhead');
		expect(warns[0]?.details).toMatchObject({
			toolCallId: 't2',
			toolName: 'bash',
			wallMs: 500,
			execMs: 100,
			hookOverheadMs: 400,
			thresholdMs: 300,
			concurrent: false,
		});
	});

	it('并发批中的调用标注 concurrent=true', () => {
		nowSpy.mockReturnValue(3000);
		const { emit, events } = boot();
		emit('tool_execution_start', { toolCallId: 'a', toolName: 'bash', args: {} });
		emit('tool_execution_start', { toolCallId: 'b', toolName: 'read', args: {} });
		nowSpy.mockReturnValue(3500);
		emit('tool_execution_end', {
			toolCallId: 'a',
			toolName: 'bash',
			result: {},
			isError: false,
			durationMs: 50,
		});
		const warn = events.find((e) => e.level === 'warn');
		expect(warn?.details).toMatchObject({ concurrent: true });

		// 批内最后一个结束的调用也属于并发批
		nowSpy.mockReturnValue(3600);
		emit('tool_execution_end', {
			toolCallId: 'b',
			toolName: 'read',
			result: {},
			isError: false,
			durationMs: 50,
		});
		const secondWarn = events.find(
			(e) => e.level === 'warn' && (e.details as { toolCallId?: string })?.toolCallId === 'b',
		);
		expect(secondWarn?.details).toMatchObject({ concurrent: true });
	});

	it('缺少 durationMs 时不告警（无法拆分钩子开销）', () => {
		nowSpy.mockReturnValue(4000);
		const { emit, events } = boot();
		emit('tool_execution_start', { toolCallId: 't4', toolName: 'bash', args: {} });
		nowSpy.mockReturnValue(5000);
		emit('tool_execution_end', {
			toolCallId: 't4',
			toolName: 'bash',
			result: {},
			isError: false,
		});
		expect(events.filter((e) => e.level === 'warn')).toHaveLength(0);
	});

	it('配置阈值可覆盖（project 级 config.json）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'pi-logger-hook-'));
		try {
			mkdirSync(join(dir, '.pi', 'extensions-data', 'pi-logger'), { recursive: true });
			writeFileSync(
				join(dir, '.pi', 'extensions-data', 'pi-logger', 'config.json'),
				JSON.stringify({ lifecycle: { hookOverheadWarnMs: 50 } }),
				'utf8',
			);
			loadConfiguration(dir);

			nowSpy.mockReturnValue(6000);
			const { emit, events } = boot();
			emit('tool_execution_start', { toolCallId: 't5', toolName: 'bash', args: {} });
			nowSpy.mockReturnValue(6080); // wall=80, exec=10 → overhead=70 > 50
			emit('tool_execution_end', {
				toolCallId: 't5',
				toolName: 'bash',
				result: {},
				isError: false,
				durationMs: 10,
			});
			const warn = events.find((e) => e.level === 'warn');
			expect(warn?.details).toMatchObject({ hookOverheadMs: 70, thresholdMs: 50 });
		} finally {
			loadConfiguration(process.cwd());
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('人工确认框 / 模型背书的等待（attended）从钩子开销中扣除，不误报', () => {
		nowSpy.mockReturnValue(7000);
		const { emit, events } = boot();
		emit('tool_execution_start', { toolCallId: 't6', toolName: 'bash', args: {} });
		noteAttendedWait('t6', 900); // 人在确认框里等 900ms
		nowSpy.mockReturnValue(8000); // wall=1000, exec=50, attended=900 → 钩子开销=50
		emit('tool_execution_end', {
			toolCallId: 't6',
			toolName: 'bash',
			result: {},
			isError: false,
			durationMs: 50,
		});
		expect(events.filter((e) => e.level === 'warn')).toHaveLength(0);
	});

	it('扣除 attended 后仍超阈值时告警，并在 details 标注 attendedMs', () => {
		nowSpy.mockReturnValue(9000);
		const { emit, events } = boot();
		emit('tool_execution_start', { toolCallId: 't7', toolName: 'bash', args: {} });
		noteAttendedWait('t7', 200);
		nowSpy.mockReturnValue(10000); // wall=1000, exec=50, attended=200 → 钩子开销=750 > 300
		emit('tool_execution_end', {
			toolCallId: 't7',
			toolName: 'bash',
			result: {},
			isError: false,
			durationMs: 50,
		});
		const warn = events.find((e) => e.level === 'warn');
		expect(warn?.details).toMatchObject({
			wallMs: 1000,
			execMs: 50,
			attendedMs: 200,
			hookOverheadMs: 750,
		});
		expect(warn?.message).toContain('attended=200ms');
	});

	it('session_shutdown 清空残留的并发批状态（避免后续调用恒为 concurrent）', () => {
		nowSpy.mockReturnValue(11000);
		const { emit, events } = boot();
		// 模拟一条没有 end 就断掉的调用残留
		emit('tool_execution_start', { toolCallId: 'orphan', toolName: 'bash', args: {} });
		emit('session_shutdown', { reason: 'reload' });

		emit('tool_execution_start', { toolCallId: 't8', toolName: 'bash', args: {} });
		nowSpy.mockReturnValue(11500);
		emit('tool_execution_end', {
			toolCallId: 't8',
			toolName: 'bash',
			result: {},
			isError: false,
			durationMs: 100,
		});
		const warn = events.find((e) => e.level === 'warn' && e.message.includes('hook overhead'));
		expect(warn?.details).toMatchObject({ concurrent: false, hookOverheadMs: 400 });
	});
});
