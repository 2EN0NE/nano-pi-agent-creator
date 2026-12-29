/**
 * selector — 免确认模式的文案层（ADR-0161 D6/D8）
 *
 * 面板退役后，「文案单一来源」只剩一处需要守：命令输出（无参 / `status`）与
 * `statusHeadline`/`statusDetailLines` 必须用同一份常量，否则必然漂移成
 * 「命令解释了、别名没解释」。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { FLAG, makeCtx, makeFakePi, resetNoAgentState } from '../helpers/no-agent.js';

async function boot(enabled: boolean) {
	const mod = await import('../../../extensions/meta/selector/no-agent');
	const fake = makeFakePi();
	mod.initNoAgent(fake.pi);
	fake.flags[FLAG] = enabled;
	const { ctx } = makeCtx();
	await fake.emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
	return { mod, fake, ctx };
}

beforeEach(() => {
	resetNoAgentState();
});

describe('statusHeadline — 首行给三态与来源', () => {
	it('on / suspended / off 三态各一行', async () => {
		const { mod } = await boot(true);
		expect(mod.statusHeadline(mod.noAgentStatus())).toBe(
			'Agent 免确认模式：on（flag=true，suspended=false）',
		);
		mod.suspend();
		expect(mod.statusHeadline(mod.noAgentStatus())).toBe(
			'Agent 免确认模式：suspended（flag=true，suspended=true）',
		);
	});

	it('未带 flag：headline 说 off，detail 说怎么开启', async () => {
		const { mod } = await boot(false);
		const s = mod.noAgentStatus();
		expect(mod.statusHeadline(s)).toContain('off');
		expect(mod.statusDetailLines(s).join('\n')).toContain('--no-agent-confirm');
	});
});

describe('statusDetailLines — 计数 + 影响面', () => {
	it('覆盖三条事实：跳过的范围、硬拦截、日志位置', async () => {
		const { mod } = await boot(true);
		const lines = mod.statusDetailLines(mod.noAgentStatus()).join('\n');
		expect(lines).toContain('按取消');
		expect(lines).toContain('硬拦截');
		expect(lines).toContain('no-agent_');
	});

	it('计数口径：跳过与收口失效分开，逃逸时追加警告行', async () => {
		const { mod, fake } = await boot(true);
		await fake.emit('ui_prompt_start', {
			type: 'ui_prompt_start',
			reason: 'ui_prompt',
			kind: 'confirm',
		});
		const lines = mod.statusDetailLines(mod.noAgentStatus());
		expect(lines[0]).toBe('本会话已跳过 0 次 / 收口失效 1 次');
		expect(lines.some((l) => l.includes('真的弹出'))).toBe(true);
	});
});

describe('NO_AGENT_ACTIONS — 命令与文本共用的动作说明', () => {
	it('两项标签齐全（面板退役后只剩关闭与边界）', async () => {
		const { mod } = await boot(true);
		expect(mod.NO_AGENT_ACTIONS.suspend.label).toBe('临时关闭');
		expect(mod.NO_AGENT_ACTIONS.scope.label).toBe('影响与边界');
	});

	it('关闭说明写明「不自动恢复」与「不可补弹」', async () => {
		const { mod } = await boot(true);
		const text = mod.NO_AGENT_ACTIONS.suspend.lines.join('');
		expect(text).toContain('不会自行恢复');
		expect(text).toContain('不会补弹');
	});
});
