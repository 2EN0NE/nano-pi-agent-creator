/**
 * org 成员路由的能力位标签（SPEC-0003 C7 / ADR-0140 D4）
 *
 * 判据：按**生效档位**判定，不直接采用配置档位——
 * 派活链路缺工具时顾问按 ADR-0132 D7 降级为只记录，配置写着 `remind` 也不得显示「模型接管」。
 */
import { describe, expect, it } from 'vitest';
import { DISPATCH_CHAIN_TOOLS, takeoverStatus } from '../../../extensions/auto/org/advisor.js';

const base = {
	onDuty: true,
	memberRoute: 'remind' as const,
	missingTools: [] as string[],
	isChief: true,
	modelConfigured: true,
	modelAvailable: true,
};

describe('takeoverStatus：只有真正接管才报「模型接管」', () => {
	it('四层条件全真 → 模型接管', () => {
		expect(takeoverStatus(base)).toBe('模型接管');
	});

	it('离岗或本地关闭 → 本地关闭', () => {
		expect(takeoverStatus({ ...base, onDuty: false })).toBe('本地关闭');
		expect(takeoverStatus({ ...base, memberRoute: 'off' })).toBe('本地关闭');
	});

	it('本地 observe → 仅记录（不是接管）', () => {
		expect(takeoverStatus({ ...base, memberRoute: 'observe' })).toBe('仅记录');
	});

	it('派活链路缺工具 → 降级，即使配置是 remind', () => {
		for (const tool of DISPATCH_CHAIN_TOOLS) {
			expect(takeoverStatus({ ...base, missingTools: [tool] })).toBe('降级：派活链路缺工具');
		}
		// 只缺唤醒（org_wake）不降级：它不影响「该派给谁」
		expect(takeoverStatus({ ...base, missingTools: ['org_wake'] })).toBe('模型接管');
	});

	it('非负责人 → 本地关闭（顾问只在岗负责人跑）', () => {
		expect(takeoverStatus({ ...base, isChief: false })).toBe('本地关闭');
		// 顺序：非负责人先于「派活链路缺工具」——否则会让人去查工具白名单
		expect(takeoverStatus({ ...base, isChief: false, missingTools: ['dispatch_task'] })).toBe(
			'本地关闭',
		);
	});

	it('没选模型与模型不可用不是同一件事', () => {
		expect(takeoverStatus({ ...base, modelConfigured: false })).toBe('未选择判定模型');
		expect(takeoverStatus({ ...base, modelAvailable: false })).toBe('模型不可用');
	});
});
