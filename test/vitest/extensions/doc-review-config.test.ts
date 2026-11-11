import { describe, it, expect } from 'vitest';
import { normalizeConfig } from '../../../extensions/verification/doc-review/config.js';
import { CONFIG_DEFAULTS } from '../../../extensions/verification/doc-review/types.js';
import { planChunks } from '../../../extensions/verification/doc-review/chunking.js';

/**
 * 畸形配置不得让插件不可用（ADR-0078 决策 4）：
 * 每种非法输入都必须回落成一份「能产出合法分块计划」的配置。
 */
const malformed: Array<[string, unknown]> = [
	['负数字符', { splitThresholdChars: -5 }],
	['字符串数字', { splitThresholdChars: '8000', maxChunks: '20' }],
	['越界过大', { splitThresholdChars: 10_000_000, maxChunks: 9999 }],
	['null', { splitThresholdChars: null, defaultStrategy: null, maxChunks: null }],
	['缺字段', {}],
	['未知策略', { defaultStrategy: 'magic' }],
];

describe('normalizeConfig', () => {
	for (const [label, raw] of malformed) {
		it(`畸形配置（${label}）回落且仍能出合法分块计划`, () => {
			const { config, warnings } = normalizeConfig(raw);
			expect(config.splitThresholdChars).toBeGreaterThan(0);
			expect(config.maxChunks).toBeGreaterThan(0);
			expect(['headings', 'equal', 'agent']).toContain(config.defaultStrategy);
			if (label !== '缺字段') expect(warnings.length).toBeGreaterThan(0);

			const text = Array.from({ length: 40 }, (_, i) => `第 ${i} 行内容`).join('\n');
			const plan = planChunks({ text, strategy: 'headings', maxChunks: config.maxChunks });
			expect(plan.chunks[0].start).toBe(1);
		});
	}

	it('损坏的配置对象整体为 undefined 时用默认值', () => {
		const { config, warnings } = normalizeConfig(undefined);
		expect(config).toEqual(CONFIG_DEFAULTS);
		expect(warnings).toEqual([]);
	});

	it('合法值原样保留（四舍五入取整）', () => {
		const { config, warnings } = normalizeConfig({
			splitThresholdChars: 5000.6,
			defaultStrategy: 'equal',
			maxChunks: 12,
		});
		expect(config.splitThresholdChars).toBe(5001);
		expect(config.defaultStrategy).toBe('equal');
		expect(config.maxChunks).toBe(12);
		expect(warnings).toEqual([]);
	});
});
