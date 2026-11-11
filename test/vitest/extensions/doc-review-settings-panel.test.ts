import { describe, it, expect } from 'vitest';
import { buildSettingsItems } from '../../../extensions/verification/doc-review/settings-panel.js';
import { CONFIG_DEFAULTS } from '../../../extensions/verification/doc-review/types.js';

describe('设置面板三行', () => {
	const items = buildSettingsItems(CONFIG_DEFAULTS);

	it('三行可编辑项 + 返回', () => {
		expect(items.map((item) => item.value)).toEqual([
			'splitThresholdChars',
			'defaultStrategy',
			'maxChunks',
			'close',
		]);
	});

	it('每行都显示当前值（编辑类输入必显当前值）', () => {
		const [threshold, strategy, maxChunks] = items;
		expect(threshold.label).toContain(String(CONFIG_DEFAULTS.splitThresholdChars));
		expect(strategy.label).toContain('按标题分');
		expect(maxChunks.label).toContain(String(CONFIG_DEFAULTS.maxChunks));
	});

	it('数值项显示合法区间（避免用户填了才被告知越界）', () => {
		expect(items[0].description).toContain('500-200000');
		expect(items[2].description).toContain('1-100');
	});
});
