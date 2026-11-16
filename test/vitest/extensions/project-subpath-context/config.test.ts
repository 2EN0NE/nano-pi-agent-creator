/**
 * 配置面（ADR-0115 D1/D3）：三个键可配，其余钉死；非法值 fail-safe 回默认。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('@zenone/pi-config', () => ({
	createConfigStore: () => ({
		get: () => ({}),
		reload: () => ({}),
		save: () => true,
		getPaths: () => ({}),
		getDefaults: () => ({}),
		getActiveSource: () => 'default',
		setSessionId: () => undefined,
	}),
}));

import {
	DEFAULTS,
	sanitizeConfig,
} from '../../../../extensions/context/project-subpath-context/config';

describe('DEFAULTS', () => {
	it('默认只对 read 触发、后缀技能受 preset 管辖、大小上限 64 KiB', () => {
		expect(DEFAULTS).toEqual({ enabled: true, tools: ['read'], maxFileSizeBytes: 65536 });
	});
});

describe('sanitizeConfig', () => {
	it('保留合法键', () => {
		expect(
			sanitizeConfig({ enabled: false, tools: ['read', 'edit'], maxFileSizeBytes: 1024 }),
		).toEqual({
			enabled: false,
			tools: ['read', 'edit'],
			maxFileSizeBytes: 1024,
		});
	});

	it('丢弃未知触发工具，保留已知的', () => {
		expect(sanitizeConfig({ tools: ['read', 'bash'] })?.tools).toEqual(['read']);
	});

	it('丢弃类型非法的值（fail-safe 回默认由合并层完成）', () => {
		expect(sanitizeConfig({ enabled: 'yes', maxFileSizeBytes: -1, tools: 'read' })).toEqual({});
	});

	it('丢弃非对象层', () => {
		expect(sanitizeConfig('nope')).toBeNull();
		expect(sanitizeConfig(null)).toBeNull();
	});

	it('忽略未知键', () => {
		expect(sanitizeConfig({ boundary: 'any', enabled: true })).toEqual({ enabled: true });
	});
});
