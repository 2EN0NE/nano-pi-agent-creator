/**
 * org 成员路由的能力位标签（SPEC-0003 C7 / ADR-0140 D4）
 *
 * 判据：按**生效档位**判定，不直接采用配置档位——
 * 派活链路缺工具时顾问按 ADR-0132 D7 降级为只记录，配置写着 `remind` 也不得显示「模型接管」。
 */
import { describe, expect, it } from 'vitest';
import {
	DISPATCH_CHAIN_TOOLS,
	takeoverCause,
	takeoverStatus,
	TAKEOVER_CAUSE_WORDS,
} from '../../../extensions/auto/org/advisor.js';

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

describe('takeoverCause：把笼统的「本地关闭」拆成可区分原因', () => {
	it('八种原因互不混淆（判序：未上岗 → 档位关 → 非负责人 → 仅记录 → 缺工具 → 模型）', () => {
		expect(takeoverCause({ ...base, onDuty: false })).toBe('off-duty');
		expect(takeoverCause({ ...base, memberRoute: 'off' })).toBe('route-off');
		expect(takeoverCause({ ...base, isChief: false })).toBe('not-chief');
		expect(takeoverCause({ ...base, memberRoute: 'observe' })).toBe('observe');
		expect(takeoverCause({ ...base, missingTools: ['dispatch_task'] })).toBe('missing-tools');
		expect(takeoverCause({ ...base, modelConfigured: false })).toBe('no-model');
		expect(takeoverCause({ ...base, modelAvailable: false })).toBe('model-unavailable');
		expect(takeoverCause(base)).toBe('takeover');
	});

	it('非负责人优先于仅记录：默认档位下非负责人会话报真实原因', () => {
		// 非负责人会话根本不跑顾问，报「仅记录」会把人引去改本机档位
		expect(takeoverCause({ ...base, isChief: false, memberRoute: 'observe' })).toBe(
			'not-chief',
		);
		// 而对应的共享标签也随之是「本地关闭」（不是「仅记录」）
		expect(takeoverStatus({ ...base, isChief: false, memberRoute: 'observe' })).toBe(
			'本地关闭',
		);
	});

	it('未上岗优先于档位：离岗时不报 route-off（先解决上岗再说）', () => {
		expect(takeoverCause({ ...base, onDuty: false, memberRoute: 'off' })).toBe('off-duty');
	});

	it('每条原因都有中文说法（看板运行态直接取用）', () => {
		for (const cause of [
			'off-duty',
			'route-off',
			'not-chief',
			'observe',
			'route-disabled',
			'missing-tools',
			'no-model',
			'model-unavailable',
			'takeover',
		] as const) {
			expect(TAKEOVER_CAUSE_WORDS[cause]).toBeTruthy();
		}
		// 总控禁用有独立说法（不由 takeoverCause 返回，由调用方短路）
		expect(TAKEOVER_CAUSE_WORDS['route-disabled']).toContain('ui-decision');
		// 看板不出现「模型接管」字样（ADR-0140 D4：接管标签属于消费方自身界面）
		expect(TAKEOVER_CAUSE_WORDS.takeover).not.toContain('接管');
	});

	it('takeoverStatus 仍由同一判序映射（行为不变）', () => {
		expect(takeoverStatus({ ...base, onDuty: false })).toBe('本地关闭');
		expect(takeoverStatus({ ...base, isChief: false })).toBe('本地关闭');
		expect(takeoverStatus({ ...base, memberRoute: 'off' })).toBe('本地关闭');
		expect(takeoverStatus({ ...base, memberRoute: 'observe' })).toBe('仅记录');
	});
});
