/**
 * 对话历史一行 + 详情指路（ADR-0124 D8 / 06-ticket）
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import { renderCollapsed } from '../../../extensions/context/resources-tree/widget/core.js';
import { detailHint } from '../../../extensions/context/resources-tree/widget/detail.js';
import { renderContextColumn } from '../../../extensions/context/resources-tree/widget/context.js';
import { state } from '../../../extensions/context/resources-tree/state.js';
import type { CompositionSnapshot } from '../../../extensions/context/resources-tree/composition.js';

type Theme = Parameters<typeof renderContextColumn>[1];

function snapshot(overrides: Partial<CompositionSnapshot> = {}): CompositionSnapshot {
	return {
		available: true,
		sections: [{ name: 'preamble', chars: 40, tokens: 10 }],
		files: [],
		tokens: 10,
		toolCount: null,
		toolTokens: null,
		additions: [],
		additionSources: 0,
		additionsAvailable: false,
		forced: 'none',
		droppedSections: [],
		locatedCount: 0,
		requestTokens: null,
		historyCount: 42,
		historyTokens: 18000,
		...overrides,
	};
}

describe('对话历史行', () => {
	it('展开视图给条数与 ~k', () => {
		const lines = renderContextColumn(snapshot(), makeMockTheme() as unknown as Theme).map(
			stripAnsi,
		);
		expect(lines).toContain('  对话历史 42 条 ~18k');
	});

	it('空会话显示 0 条', () => {
		const lines = renderContextColumn(
			snapshot({ historyCount: 0, historyTokens: 0 }),
			makeMockTheme() as unknown as Theme,
		).map(stripAnsi);
		expect(lines).toContain('  对话历史 0 条');
	});
});

describe('详情指路', () => {
	beforeEach(() => {
		state.hasContextCommand = null;
		state.composition = snapshot();
		state.compositionPrev = null;
	});

	it('/context 存在时给提示', () => {
		expect(detailHint(true)).toBe('详情 /context injections');
	});

	it('不存在或未探测时不提示（不猜安装建议）', () => {
		expect(detailHint(false)).toBe('');
		expect(detailHint(null)).toBe('');
	});

	it('折叠 footer 读缓存状态，不自己探测', () => {
		state.hasContextCommand = true;
		const withHint = renderCollapsed(140, makeMockTheme() as never).map(stripAnsi);
		state.hasContextCommand = false;
		const without = renderCollapsed(140, makeMockTheme() as never).map(stripAnsi);

		expect(withHint.join('\n')).toContain('详情 /context injections');
		expect(without.join('\n')).not.toContain('/context injections');
		expect(withHint.every((l) => l.length <= 140)).toBe(true);
		// 无指路目标时不留空 footer 行，也不提示开关键位（键位由 shortcut hub 决定）
		expect(without).toHaveLength(2);
		expect(withHint.join('\n')).not.toContain('Ctrl+Shift+Z');
	});
});
