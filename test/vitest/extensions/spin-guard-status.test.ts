/**
 * spin-guard — `/spin-guard status` 渲染（seam：纯文本渲染函数）
 *
 * 断言用字面量片段，不重算实现里的字符串拼接。
 */
import { describe, it, expect } from 'vitest';
import { renderStatus } from '../../../extensions/auto/spin-guard/render.js';
import { DEFAULT_SPIN_GUARD_CONFIG } from '../../../extensions/auto/spin-guard/config.js';
import type { CounterSnapshot } from '../../../extensions/auto/spin-guard/counters.js';

const empty: CounterSnapshot = {
	repeatStreak: 0,
	coverageRepeat: 0,
	coverageBabystep: 0,
	lastBlock: undefined,
	stallStreak: 0,
	blockCount: 0,
};

describe('renderStatus', () => {
	it('says explicitly when nothing has been blocked yet', () => {
		const text = renderStatus(empty, DEFAULT_SPIN_GUARD_CONFIG, 'default');
		expect(text).toContain('本会话累计拦截：0');
		expect(text).toContain('最近拦截：(none)');
	});

	it('shows the three counters and the effective thresholds', () => {
		const text = renderStatus(empty, DEFAULT_SPIN_GUARD_CONFIG, 'project');
		expect(text).toContain('repeat 连续相同结果：0');
		expect(text).toContain('coverage 最大连续次数：重复 0 / 碎步 0');
		expect(text).toContain('stall 连续无工具轮：0');
		expect(text).toContain('repeat>3');
		expect(text).toContain('stall>=3');
		expect(text).toContain('配置来源：project');
	});

	it('reports the last block with its counter, fingerprint and count', () => {
		const text = renderStatus(
			{
				repeatStreak: 2,
				coverageRepeat: 1,
				coverageBabystep: 4,
				stallStreak: 1,
				blockCount: 3,
				lastBlock: {
					counter: 'coverage:babystep',
					toolName: 'read',
					fingerprint: 'a'.repeat(64),
					shape: 'C',
					count: 5,
					threshold: 5,
				},
			},
			DEFAULT_SPIN_GUARD_CONFIG,
			'user',
		);
		expect(text).toContain('本会话累计拦截：3');
		expect(text).toContain('coverage:babystep');
		expect(text).toContain('a'.repeat(64));
		expect(text).toContain('repeat 连续相同结果：2');
		expect(text).toContain('coverage 最大连续次数：重复 1 / 碎步 4');
		expect(text).toContain('5/5');
	});

	it('shows zero thresholds as individually disabled', () => {
		const text = renderStatus(
			empty,
			{
				enabled: true,
				repeat: { threshold: 0 },
				coverage: { repeatThreshold: 0, babystepCalls: 0, babystepMaxNewLines: 3 },
				stall: { threshold: 0 },
			},
			'project',
		);
		for (const name of ['repeat', 'coverage.repeat', 'coverage.babystep', 'stall']) {
			expect(text).toContain(`${name}：关闭`);
		}
	});

	it('marks a disabled config as disabled', () => {
		const text = renderStatus(
			empty,
			{ ...DEFAULT_SPIN_GUARD_CONFIG, enabled: false },
			'default',
		);
		expect(text).toContain('启用：no');
	});
});
