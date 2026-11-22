/**
 * resources-tree widget — headless 窄宽度回归测试
 *
 * 回归：renderCollapsed 的 footer 行（"Ctrl+Shift+Z toggle · /resource-tree settings"）
 * 曾是固定文本无 truncateToWidth 兜底，在 24 列窄终端下超宽崩溃
 * （Rendered line exceeds terminal width: 48 > 24）。修复后验证窄宽度下每行不超宽。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { assertWithinWidth, makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import { renderCollapsed } from '../../../extensions/context/resources-tree/widget/core.js';
import { state } from '../../../extensions/context/resources-tree/state.js';

function resetState(): void {
	state.pi = null;
	state.loadedContextFiles = null;
	state.xmlSkillCount = 5;
	state.fsSkillCount = 3;
	state.recentToolNames = [];
	state.recentSkillNames = [];
	state.toolUsageCounts.clear();
	state.skillUsageCounts.clear();
	state.totalToolCalls = 0;
	state.totalSkillLoads = 0;
	state.composition = null;
	state.compositionPrev = null;
}

describe('resources-tree renderCollapsed', () => {
	beforeEach(resetState);

	it('24 列窄宽度下每行不超宽（footer 行 truncate 兜底回归）', () => {
		const lines = renderCollapsed(24, makeMockTheme() as never);
		expect(lines.length).toBeLessThanOrEqual(3);
		assertWithinWidth(lines, 24);
	});

	it('不再提示固定开关键位（键位由 shortcut hub 决定）', () => {
		state.hasContextCommand = true;
		const text = renderCollapsed(140, makeMockTheme() as never).join('\n');
		expect(text).not.toContain('Ctrl+Shift+Z');
		expect(text).not.toContain('/resource-tree 设置');
	});

	it('80 列正常宽度下每行不超宽', () => {
		assertWithinWidth(renderCollapsed(80, makeMockTheme() as never), 80);
	});

	it('Prompt 单元格用 section 数与 ~k，不再报文件个数', () => {
		state.composition = {
			available: true,
			sections: [
				{ name: 'preamble', chars: 40, tokens: 10 },
				{ name: 'project_context', chars: 800, tokens: 200 },
			],
			files: [],
			tokens: 210,
			toolCount: 2,
			toolTokens: 30,
			historyCount: 0,
			historyTokens: 0,
			additions: [],
			additionSources: 0,
			additionsAvailable: false,
			forced: 'none',
			droppedSections: [],
			locatedCount: 0,
			requestTokens: null,
		};

		const lines = renderCollapsed(120, makeMockTheme() as never).map(stripAnsi);

		expect(lines[0]).toContain('Context 2 ~210');
		expect(lines[0]).not.toContain('file(s)');
		expect(lines[1]).toContain('project_context ~200');
	});

	it('没有结构时显示 — 与等待态，不伪造 0', () => {
		const lines = renderCollapsed(120, makeMockTheme() as never).map(stripAnsi);

		expect(lines[0]).toContain('Context \u2014');
		expect(lines[1]).toContain('(等待首个请求)');
	});

	it('Tools 单元格带上声明成本 ~k（来源 toolsAdded）', () => {
		state.pi = {
			getActiveTools: () => [{ name: 'read' }, { name: 'bash' }],
			getAllTools: () => [{ name: 'read' }, { name: 'bash' }, { name: 'grep' }],
		} as never;
		state.composition = {
			available: true,
			sections: [{ name: 'preamble', chars: 40, tokens: 10 }],
			files: [],
			tokens: 10,
			toolCount: 3,
			toolTokens: 14000,
			historyCount: 0,
			historyTokens: 0,
			additions: [],
			additionSources: 0,
			additionsAvailable: false,
			forced: 'none',
			droppedSections: [],
			locatedCount: 0,
			requestTokens: null,
		};

		const line = renderCollapsed(120, makeMockTheme() as never).map(stripAnsi)[0];

		expect(line).toContain('Tools 2/3 ~14k');
	});

	it('工具声明不可得时只报个数，不猜成本', () => {
		state.pi = {
			getActiveTools: () => [{ name: 'read' }],
			getAllTools: () => [{ name: 'read' }, { name: 'bash' }],
		} as never;
		state.composition = {
			available: true,
			sections: [{ name: 'preamble', chars: 40, tokens: 10 }],
			files: [],
			tokens: 10,
			toolCount: null,
			toolTokens: null,
			historyCount: 0,
			historyTokens: 0,
			additions: [],
			additionSources: 0,
			additionsAvailable: false,
			forced: 'none',
			droppedSections: [],
			locatedCount: 0,
			requestTokens: null,
		};

		const [toolsCell] = renderCollapsed(120, makeMockTheme() as never)
			.map(stripAnsi)[0]
			.split('\u2502');

		expect(toolsCell).toContain('Tools 1/2');
		expect(toolsCell).not.toContain('~');
	});
});
