/**
 * resources-tree widget — headless 窄宽度回归测试
 *
 * 回归：renderCollapsed 的 footer 行（"Ctrl+Shift+Z toggle · /resource-tree settings"）
 * 曾是固定文本无 truncateToWidth 兜底，在 24 列窄终端下超宽崩溃
 * （Rendered line exceeds terminal width: 48 > 24）。修复后验证窄宽度下每行不超宽。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { assertWithinWidth, makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import type { CompositionSnapshot } from '../../../extensions/context/resources-tree/composition.js';
import { renderCollapsed } from '../../../extensions/context/resources-tree/widget/core.js';
import {
	buildSkillsLines,
	SKILLS_SUBSET_MARK,
} from '../../../extensions/context/resources-tree/widget/skills.js';
import { state } from '../../../extensions/context/resources-tree/state.js';

/** 最小 composition 夹具：只覆盖本文件用得到的字段，其余给「无结构增量」默认值。 */
function compositionWith(overrides: Partial<CompositionSnapshot> = {}): CompositionSnapshot {
	return {
		available: true,
		sections: [],
		files: [],
		tokens: 0,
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
		...overrides,
	};
}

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

	it('Skills 单元格带上技能清单成本，且带「已含在 Context 内」的从属标记', () => {
		state.composition = compositionWith({
			sections: [
				{ name: 'preamble', chars: 40, tokens: 10 },
				{ name: 'skills', chars: 4800, tokens: 1200 },
			],
			tokens: 1210,
		});

		const [skillsCell, contextCell] = renderCollapsed(120, makeMockTheme() as never)
			.map(stripAnsi)[0]
			.split('\u2502')
			.slice(1);

		expect(skillsCell).toContain(`Skills 5/3 ~1.2k${SKILLS_SUBSET_MARK}`);
		// 从属：Context 合计保持全量（含 skills），不做减法（ADR-0124 D7）
		expect(contextCell).toContain('Context 2 ~1.2k');
	});

	it('拿不到结构时 Skills 只报个数，不猜成本', () => {
		const [skillsCell] = renderCollapsed(120, makeMockTheme() as never)
			.map(stripAnsi)[0]
			.split('\u2502')
			.slice(1);

		expect(skillsCell).toContain('Skills 5/3');
		expect(skillsCell).not.toContain('~');
		expect(skillsCell).not.toContain(SKILLS_SUBSET_MARK);
	});

	it('结构可用但没有 skills section 时只报个数（无技能不生成该段）', () => {
		state.composition = compositionWith({
			sections: [{ name: 'preamble', chars: 40, tokens: 10 }],
			tokens: 10,
		});

		const [skillsCell] = renderCollapsed(120, makeMockTheme() as never)
			.map(stripAnsi)[0]
			.split('\u2502')
			.slice(1);

		expect(skillsCell).toContain('Skills 5/3');
		expect(skillsCell).not.toContain('~');
		expect(skillsCell).not.toContain(SKILLS_SUBSET_MARK);
	});

	it('整段接管且 skills 被替换时不给成本（否则与同屏的「已被替换」互相矛盾）', () => {
		state.composition = compositionWith({
			sections: [{ name: 'skills', chars: 4800, tokens: 1200 }],
			tokens: 1200,
			forced: 'opaque',
			droppedSections: ['skills'],
		});

		const [skillsCell] = renderCollapsed(120, makeMockTheme() as never)
			.map(stripAnsi)[0]
			.split('\u2502')
			.slice(1);

		expect(skillsCell).toContain('Skills 5/3');
		expect(skillsCell).not.toContain('~');
		expect(skillsCell).not.toContain(SKILLS_SUBSET_MARK);
	});

	it('窄宽度截断时标记与数字不分离：要么同现，要么都不出场', () => {
		state.xmlSkillCount = 12;
		state.fsSkillCount = 45;
		state.composition = compositionWith({
			sections: [{ name: 'skills', chars: 492000, tokens: 123000 }],
			tokens: 123000,
		});
		// `Skills 12/45 ~123k⊂` = 20 字符，在 5..60 列（单元格 1..19 格）里全部超宽
		const cellAt = (width: number): string => {
			const lines = renderCollapsed(width, makeMockTheme() as never);
			assertWithinWidth(lines, width);
			return lines.map(stripAnsi)[0].split('\u2502')[1];
		};

		// 50 列 → cw 16：数字被截成 `~…`（`…` 已声明「不全」）但仍在场，标记跟随
		expect(cellAt(50)).toBe(`Skills 12/45 ~\u2026${SKILLS_SUBSET_MARK}`);
		// 47 列 → cw 15：留出标记预算后 `~` 被截掉 → 标记不出场（只剩孤标记即误读）；
		// 此时回落到「整标签截断」，数字残片 `~…` 仍在，读者不会被引向加总结论
		expect(cellAt(47)).not.toContain(SKILLS_SUBSET_MARK);
		// 35 列 → cw 11：连计数都截不全，自然也没有标记
		expect(cellAt(35)).not.toContain(SKILLS_SUBSET_MARK);

		// 全区间不变量：标记出现 ⇒ 同一格里有 `~`（17–47 列是孤标记的风险区）
		for (let width = 5; width <= 60; width += 1) {
			const cell = cellAt(width);
			if (cell.includes(SKILLS_SUBSET_MARK)) expect(cell).toContain('~');
		}
	});
});

describe('resources-tree 展开视图 Skills 列', () => {
	beforeEach(resetState);

	const fakeCtx = (): never => ({ ui: { theme: makeMockTheme() } }) as unknown as never;

	it('标题带成本与从属标记，并给出标记释义', () => {
		state.loadedSkills = [];
		state.composition = compositionWith({
			sections: [{ name: 'skills', chars: 4800, tokens: 1200 }],
			tokens: 1200,
		});

		const lines = buildSkillsLines(fakeCtx()).map(stripAnsi);

		expect(lines[0]).toContain(`Skills 5/3 ~1.2k${SKILLS_SUBSET_MARK}`);
		expect(lines[1]).toContain(`${SKILLS_SUBSET_MARK} = 已含在 Context 列`);
	});

	it('没有结构时不给成本，也不给释义行（不解释不存在的标记）', () => {
		state.loadedSkills = [];

		const lines = buildSkillsLines(fakeCtx()).map(stripAnsi);

		expect(lines[0]).toContain('Skills 5/3');
		expect(lines[0]).not.toContain('~');
		expect(lines.join('\n')).not.toContain(SKILLS_SUBSET_MARK);
	});
});
