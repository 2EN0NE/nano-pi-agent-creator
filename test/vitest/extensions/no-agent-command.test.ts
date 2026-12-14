/**
 * selector — `/no-agent` 命令接线（ADR-0161 D8）
 *
 * 面板已退役：无参与 `status` 都输出同一份文本（TUI 与非 TUI 同形）。
 * 判据不再依赖 `ctx.mode`——没有 `ctx.ui.custom` 可开，RPC 下也就没有「空实现」的坑。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FLAG, makeCtx, makeFakePi, resetNoAgentState } from '../helpers/no-agent.js';

async function boot(enabled: boolean) {
	const mod = await import('../../../extensions/meta/selector/no-agent');
	const fake = makeFakePi();
	mod.initNoAgent(fake.pi);
	fake.flags[FLAG] = enabled;
	const { ctx, ui } = makeCtx();
	await fake.emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
	return { mod, fake, ctx, notify: ui.notify as unknown as ReturnType<typeof vi.fn> };
}

beforeEach(() => {
	resetNoAgentState();
});

describe('/no-agent — 状态与开关', () => {
	it('无参：输出三态 + 计数 + 影响面', async () => {
		const { fake, ctx, notify } = await boot(true);
		await fake.commands.get('no-agent')?.('', ctx);
		const text = notify.mock.calls[0][0] as string;
		expect(text.split('\n')[0]).toBe('Agent 免确认模式：on（flag=true，suspended=false）');
		expect(text).toContain('本会话已跳过 0 次');
		expect(text).toContain('硬拦截');
		// ADR-0161 D8：无参必须提示可用的子命令（否则用户只能靠猜 /no-agent off）
		expect(text).toContain('子命令：off');
	});

	it('status：只出状态文本，不附子命令提示（与无参可区分）', async () => {
		const { fake, ctx, notify } = await boot(true);
		await fake.commands.get('no-agent')?.('status', ctx);
		const text = notify.mock.calls[0][0] as string;
		expect(text.split('\n')[0]).toBe('Agent 免确认模式：on（flag=true，suspended=false）');
		expect(text).not.toContain('子命令：');
	});

	it('未带 flag：文本指明需要启动参数', async () => {
		const { fake, ctx, notify } = await boot(false);
		await fake.commands.get('no-agent')?.('status', ctx);
		const text = notify.mock.calls[0][0] as string;
		expect(text.split('\n')[0]).toBe('Agent 免确认模式：off（flag=false，suspended=false）');
		expect(text).toContain('--no-agent-confirm');
	});

	it('off：临时关闭并立即反映在状态里', async () => {
		const { mod, fake, ctx } = await boot(true);
		await fake.commands.get('no-agent')?.('off', ctx);
		expect(mod.noAgentStatus().mode).toBe('suspended');
		expect(mod.isEnabled()).toBe(false);
	});

	it('on：撤销临时关闭', async () => {
		const { mod, fake, ctx } = await boot(true);
		await fake.commands.get('no-agent')?.('off', ctx);
		await fake.commands.get('no-agent')?.('on', ctx);
		expect(mod.isEnabled()).toBe(true);
	});

	it('未带 flag 时 off：告知无需关闭，不制造 :off 状态', async () => {
		const { mod, fake, ctx, notify } = await boot(false);
		await fake.commands.get('no-agent')?.('off', ctx);
		expect(mod.noAgentStatus().mode).toBe('off');
		expect(notify.mock.calls[0][0] as string).toContain('无需关闭');
	});

	it('未知子命令：给出用法', async () => {
		const { fake, ctx, notify } = await boot(true);
		await fake.commands.get('no-agent')?.('whatever', ctx);
		expect(notify.mock.calls[0][0] as string).toContain('用法');
	});
});

describe('旧命令已移除（ADR-0161 D9）', () => {
	it('/unattended 不再注册：只保留 /no-agent 一个入口', async () => {
		const { fake } = await boot(true);
		expect(fake.commands.has('no-agent')).toBe(true);
		expect(fake.commands.has('unattended')).toBe(false);
	});
});
