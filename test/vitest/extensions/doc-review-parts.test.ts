import { describe, expect, it } from 'vitest';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { askParts } from '../../../extensions/verification/review/doc/pipeline.js';

/**
 * 段数屏（`askParts`）的两条交互约定：
 *  1. **回退到本屏时要真的把输入框渲染出来**——否则「模式屏按 Esc 退回段数屏」会被自动确认、
 *     立刻又推回模式屏，用户视角是「Esc 无反应」，段数也再也改不了；
 *  2. **空回车 = 保留当前值**（AGENTS「编辑类输入必显当前值」），不是报错重问，也不是取消。
 */
const TEXT = '# 标题\n\n正文若干。\n'.repeat(20);

function stubCtx(answers: Array<string | undefined>) {
	const prompts: string[] = [];
	const notices: Array<{ message: string; level?: string }> = [];
	const ctx = {
		ui: {
			input: async (title: string) => {
				prompts.push(title);
				return answers.shift();
			},
			notify: (message: string, level?: string) => {
				notices.push({ message, level });
			},
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, prompts, notices };
}

describe('askParts（段数屏）', () => {
	it('回退到已填好的段数屏仍会渲染输入框，空回车保留当前值', async () => {
		const { ctx, prompts } = stubCtx(['']);
		expect(await askParts(ctx, TEXT, 2)).toBe(2);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain('当前 2');
	});

	it('标题带上已确定状态摘要（context 不是死参数）', async () => {
		const { ctx, prompts } = stubCtx(['2']);
		expect(await askParts(ctx, TEXT, 2, '类型：技术文章 · 文稿：/a.md')).toBe(2);
		expect(prompts[0]).toContain('类型：技术文章 · 文稿：/a.md');
	});

	it('输入新值后采用新值', async () => {
		const { ctx, prompts } = stubCtx(['3']);
		expect(await askParts(ctx, TEXT, 2)).toBe(3);
		expect(prompts).toHaveLength(1);
	});

	it('不可行的段数会重问，直到可行', async () => {
		const { ctx, prompts, notices } = stubCtx(['0', '2']);
		expect(await askParts(ctx, TEXT, undefined)).toBe(2);
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toContain('片段数必须是正整数');
		expect(notices).toHaveLength(0);
	});

	it('非数字输入告警后重问', async () => {
		const { ctx, notices } = stubCtx(['abc', '2']);
		expect(await askParts(ctx, TEXT, undefined)).toBe(2);
		expect(notices).toEqual([{ message: '请输入正整数', level: 'warning' }]);
	});

	it('esc（undefined）返回 null = 回退上一屏', async () => {
		const { ctx } = stubCtx([undefined]);
		expect(await askParts(ctx, TEXT, 2)).toBeNull();
	});

	it('三轮都不可行 → 报错返回 null（不静默降级为 1 段）', async () => {
		const { ctx, notices } = stubCtx(['0', '0', '0']);
		expect(await askParts(ctx, TEXT, undefined)).toBeNull();
		expect(notices.at(-1)?.level).toBe('error');
		// 返回 null 只意味着「退回上一屏」，不是命令被取消（第一屏才是取消）
		expect(notices.at(-1)?.message).toContain('已返回上一屏');
		expect(notices.at(-1)?.message).not.toContain('已取消');
	});

	it('调用方传「本次抬高后的上限」：大文稿的段数屏才有可行输入', async () => {
		// 回归：段数屏若按配置值判可行，而 runReview 确认后把上限抬到 minParts，
		// 大文稿就会陷入「填大值超上限、填上限又说至少 N 段」的死路。
		const big = Array.from({ length: 1000 }, () => 'x'.repeat(90)).join('\n');

		const raised = stubCtx(['']);
		expect(await askParts(raised.ctx, big, 2, '', 2)).toBe(2);
		expect(raised.prompts[0]).toContain('至少 2 段');

		// 反证：仍按配置上限 1 判，2 段被当场拒绝 → 用户在本屏无解
		const stale = stubCtx(['0', '0', '0']);
		expect(await askParts(stale.ctx, big, 2, '', 1)).toBeNull();
		expect(stale.prompts[0]).toContain('超过上限 1');
	});

	it('用配置的 maxChunks 判可行（不是写死的 30）', async () => {
		// 配置 maxChunks=2 时，段数 5 在 buildPlan 那里必被拒；本屏也必须当场拒
		const { ctx, prompts } = stubCtx(['2']);
		expect(await askParts(ctx, TEXT, 5, '', 2)).toBe(2);
		expect(prompts[0]).toContain('超过上限 2');
	});
});
