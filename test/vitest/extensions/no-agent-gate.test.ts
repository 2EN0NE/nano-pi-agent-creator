/**
 * selector — 免确认模式闸门 + UI 收口（ADR-0161）
 *
 * 覆盖：三态（off/on/suspended）、`isAttended`、`showSelect`/`showConfirm` 的跳过语义，
 * 以及收口本身（五方法降级、透传、幂等、复原、报警计数）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { FLAG, makeCtx, makeFakePi, resetNoAgentState } from '../helpers/no-agent.js';

async function boot(initialFlag: boolean, ui?: Record<string, unknown>) {
	const fake = makeFakePi();
	const mod = await import('../../../extensions/meta/selector/no-agent');
	mod.initNoAgent(fake.pi);
	if (initialFlag) fake.flags[FLAG] = true;
	const made = makeCtx({ ui });
	await fake.emit('session_start', { type: 'session_start', reason: 'startup' }, made.ctx);
	return { fake, mod, ctx: made.ctx, ui: made.ui };
}

beforeEach(() => {
	resetNoAgentState();
});

describe('三态', () => {
	it('未带 flag → off，不生效', async () => {
		const { mod } = await boot(false);
		expect(mod.noAgentStatus().mode).toBe('off');
		expect(mod.isEnabled()).toBe(false);
	});

	it('带 flag → on（无需任何插件 arm）', async () => {
		const { mod } = await boot(true);
		expect(mod.noAgentStatus().mode).toBe('on');
		expect(mod.isEnabled()).toBe(true);
	});

	it('契约收缩：模块不再导出 arm()，桥只剩只读 isEnabled()', async () => {
		const { mod } = await boot(false);
		expect((mod as unknown as Record<string, unknown>).arm).toBeUndefined();
		const bridge = (globalThis as unknown as { __noAgentConfirmApi?: Record<string, unknown> })
			.__noAgentConfirmApi;
		expect(Object.keys(bridge ?? {})).toEqual(['isEnabled']);
		expect(mod.isEnabled()).toBe(false);
	});

	it('/no-agent off → suspended，且 on 可恢复', async () => {
		const { mod } = await boot(true);
		expect(mod.suspend()).toBe(true);
		expect(mod.noAgentStatus().mode).toBe('suspended');
		expect(mod.isEnabled()).toBe(false);
		expect(mod.resume()).toBe(true);
		expect(mod.isEnabled()).toBe(true);
	});

	it('未带 flag 时 suspend() 是 no-op（不能让状态栏出现 :off）', async () => {
		const { mod } = await boot(false);
		expect(mod.suspend()).toBe(false);
		expect(mod.noAgentStatus().mode).toBe('off');
	});

	// 边界：`isEnabled()` 在收口热路径上（每次 `ctx.ui.*` 与每次 `isAttended`），而它要调
	// `pi.getFlag()`——loader 的 `getFlag` 第一行是 `assertActive()`，runner `invalidate()`
	// （`/reload`、会话替换）之后会抛。许可只由启动 flag 授予、运行期不可变，所以允许沿旧值，
	// 但不得把异常冒给每个扩展的 `await ctx.ui.confirm(...)`（那会把降级变成硬失败）。
	it('getFlag 抛错（runner 已失效）→ 不抛，沿用上次回读的许可值', async () => {
		const { fake, mod, ctx } = await boot(true);
		expect(mod.isEnabled()).toBe(true);

		// 模拟 runner invalidate：getFlag 开始 `assertActive()` 抛错
		(fake.pi as unknown as { getFlag: () => never }).getFlag = () => {
			throw new Error('extension runner is no longer active');
		};

		expect(mod.isEnabled()).toBe(true); // 沿用旧真值，不降级为 off
		expect(mod.noAgentStatus().mode).toBe('on');
		// 收口同样不得抛：生效期仍然返回降级值
		await expect(ctx.ui.confirm('t', 'm')).resolves.toBe(false);
	});

	it('suspended 跨 session_start 不复活', async () => {
		const { fake: f, mod, ctx } = await boot(true);
		mod.suspend();
		await f.emit('session_start', { type: 'session_start', reason: 'new' }, ctx);
		expect(mod.isEnabled()).toBe(false);
	});
});

describe('在场判定', () => {
	it('生效期恒为 false', async () => {
		const { mod } = await boot(true);
		expect(mod.isAttended({ hasUI: true })).toBe(false);
	});

	it('未生效时 = hasUI', async () => {
		const { mod } = await boot(false);
		expect(mod.isAttended({ hasUI: true })).toBe(true);
		expect(mod.isAttended({ hasUI: false })).toBe(false);
	});
});

describe('showSelect / showConfirm 闸门', () => {
	it('off：照常弹（真走到 custom）', async () => {
		let called = 0;
		const { ctx, mod } = await boot(false, {
			custom: async () => {
				called++;
				return { value: 'go', label: '继续' };
			},
		});
		const selector = await import('../../../extensions/meta/selector/index');
		const result = await selector.showSelect(ctx, '要继续吗？', [
			{ value: 'go', label: '继续' },
		]);
		expect(result?.value).toBe('go');
		expect(called).toBe(1);
		expect(mod.noAgentStatus().skipped).toBe(0);
	});

	it('on + 声明 noAgentDefault → 不弹、返回默认值', async () => {
		let customCalls = 0;
		const { ctx } = await boot(true, {
			custom: async () => {
				customCalls++;
				return null;
			},
		});
		const selector = await import('../../../extensions/meta/selector/index');
		const result = await selector.showSelect(
			ctx,
			'要继续吗？',
			[
				{ value: 'go', label: '继续' },
				{ value: 'stop', label: '停下' },
			],
			{ noAgentDefault: 'go' },
		);
		expect(result?.value).toBe('go');
		expect(customCalls).toBe(0);
	});

	it('on + 未声明 → 按取消（fail-closed）', async () => {
		const { ctx } = await boot(true);
		const selector = await import('../../../extensions/meta/selector/index');
		const result = await selector.showSelect(ctx, '要继续吗？', [
			{ value: 'go', label: '继续' },
		]);
		expect(result).toBeNull();
		expect(await selector.showConfirm(ctx, '继续？', '详情')).toBe(false);
	});

	it('on + 默认值不在选项内 → 按取消并留痕', async () => {
		const { ctx, mod } = await boot(true);
		const selector = await import('../../../extensions/meta/selector/index');
		const result = await selector.showSelect(
			ctx,
			'要继续吗？',
			[{ value: 'go', label: '继续' }],
			{
				noAgentDefault: 'nope',
			},
		);
		expect(result).toBeNull();
		expect(mod.noAgentStatus().skipped).toBe(1);
	});

	it('showConfirm 声明 true → 返回 true（放行语义）', async () => {
		const { ctx } = await boot(true);
		const selector = await import('../../../extensions/meta/selector/index');
		expect(
			await selector.showConfirm(ctx, '清除会话？', '详情', 'danger', {
				noAgentDefault: true,
			}),
		).toBe(true);
	});
});

describe('UI 收口（ADR-0161 D3）', () => {
	it('on：五个方法都立即返回降级值', async () => {
		const { ctx } = await boot(true);
		expect(await ctx.ui.select('t', ['a'])).toBeUndefined();
		expect(await ctx.ui.confirm('t', 'm')).toBe(false);
		expect(await ctx.ui.input('t', 'p')).toBeUndefined();
		expect(await ctx.ui.editor('t', 'prefill')).toBeUndefined();
		expect(await ctx.ui.custom(() => ({}) as never)).toBeUndefined();
	});

	it('suspended：透传到原实现（判据在调用时求值）', async () => {
		const { mod, ctx } = await boot(true);
		mod.suspend();
		// 原实现返回 true；收口降级会返回 false，两者可区分
		expect(await ctx.ui.confirm('t', 'm')).toBe(true);
	});

	it('幂等：重复 session_start 不叠加包装', async () => {
		const { fake: f, ctx } = await boot(true);
		const funnel = await import('../../../extensions/meta/selector/ui-funnel');
		const shared = ctx.ui as unknown as Record<string, unknown>;
		expect(funnel.isFunnelInstalled(shared)).toBe(true);
		await f.emit('session_start', { type: 'session_start', reason: 'reload' }, ctx);
		expect(funnel.isFunnelInstalled(shared)).toBe(true);
	});

	it('uninstall 后方法复原', async () => {
		const { ctx } = await boot(true);
		const funnel = await import('../../../extensions/meta/selector/ui-funnel');
		const shared = ctx.ui as unknown as Record<string, unknown>;
		expect(funnel.uninstallUiFunnel(ctx)).toBe(true);
		expect(funnel.isFunnelInstalled(shared)).toBe(false);
	});

	// ADR-0161 D3 约束 3：透传期零差异——`signal` / `timeout` / `allowOther` 必须原样到达原实现，
	// 收口不能因为「包了一层」把它们吃掉（吃掉就等于偷偷改了外部取消与超时语义）。
	it('off：opts（signal / timeout）原样透传给原实现', async () => {
		const seen: unknown[][] = [];
		const { ctx } = await boot(false, {
			select: async (...args: unknown[]) => {
				seen.push(args);
				return 'a';
			},
		});
		const controller = new AbortController();
		const opts = { signal: controller.signal, timeout: 5000, allowOther: true };
		expect(await ctx.ui.select('t', ['a'], opts)).toBe('a');
		expect(seen).toHaveLength(1);
		expect(seen[0][2]).toBe(opts);
	});

	it('suspended：同样透传（判据在调用时求值，不是挂载时）', async () => {
		const seen: unknown[][] = [];
		const { mod, ctx } = await boot(true, {
			select: async (...args: unknown[]) => {
				seen.push(args);
				return 'a';
			},
		});
		mod.suspend();
		const controller = new AbortController();
		const opts = { signal: controller.signal, timeout: 0 };
		await ctx.ui.select('t', ['a'], opts);
		expect(seen[0][2]).toBe(opts);
	});

	it('每次降级都计数（状态栏与 /no-agent status 的数据来源）', async () => {
		const { mod, ctx } = await boot(true);
		await ctx.ui.confirm('t', 'm');
		await ctx.ui.select('t', ['a']);
		expect(mod.noAgentStatus().skipped).toBe(2);
	});
});

describe('运行期报警（ADR-0161 D6）', () => {
	it('生效期 ui_prompt_start → escape 计数 + 状态栏降级为 !', async () => {
		const { fake: f, mod, ui } = await boot(true);
		const setStatus = ui.setStatus as unknown as {
			mock: { calls: [string, string | undefined][] };
		};
		await f.emit('ui_prompt_start', {
			type: 'ui_prompt_start',
			reason: 'ui_prompt',
			kind: 'confirm',
			title: '逃逸',
		});
		expect(mod.noAgentStatus().escapes).toBe(1);
		expect(mod.noAgentStatus().lastEscape?.kind).toBe('confirm');
		// 收口本身不触发该事件；这里钉住「传感器是真的把状态栏降级了」，
		// 只断言 mock 存在（`toBeDefined()`）等于什么都没验（评审 P2）。
		expect(setStatus.mock.calls).toContainEqual(['no-agent', '| no-agent!']);
	});

	it('未生效时的 ui_prompt_start 不计为逃逸（人类自己的对话框）', async () => {
		const { fake: f, mod } = await boot(false);
		await f.emit('ui_prompt_start', {
			type: 'ui_prompt_start',
			reason: 'ui_prompt',
			kind: 'select',
		});
		expect(mod.noAgentStatus().escapes).toBe(0);
	});

	it('session_start 重置本会话计数', async () => {
		const { fake: f, mod, ctx } = await boot(true);
		await ctx.ui.confirm('t', 'm');
		expect(mod.noAgentStatus().skipped).toBe(1);
		await f.emit('session_start', { type: 'session_start', reason: 'new' }, ctx);
		expect(mod.noAgentStatus().skipped).toBe(0);
	});
});
