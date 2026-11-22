/**
 * resources-tree Context 列渲染（ADR-0124 D7/D8，列名见修订记录）
 *
 * 断言折叠口径与展开行；不碰 state 单例，直接喂快照。
 */
import { describe, it, expect } from 'vitest';
import { homedir } from 'node:os';
import { makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import type { CompositionSnapshot } from '../../../extensions/context/resources-tree/composition.js';
import {
	contextHeaderLabel,
	contextSummary,
	renderContextColumn,
} from '../../../extensions/context/resources-tree/widget/context.js';

type Theme = Parameters<typeof renderContextColumn>[1];

function snapshot(overrides: Partial<CompositionSnapshot> = {}): CompositionSnapshot {
	return {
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
		...overrides,
	};
}

function render(comp: CompositionSnapshot | null, prev?: CompositionSnapshot | null): string[] {
	return renderContextColumn(comp, makeMockTheme() as unknown as Theme, prev).map(stripAnsi);
}

describe('contextHeaderLabel', () => {
	it('折叠口径：section 数 + ~k', () => {
		expect(contextHeaderLabel(snapshot())).toBe('Context 2 ~210');
	});

	it('拿不到结构时显示 — 而不是 0', () => {
		expect(contextHeaderLabel(null)).toBe('Context \u2014');
		expect(contextHeaderLabel(snapshot({ available: false, sections: [] }))).toBe(
			'Context \u2014',
		);
	});
});

describe('renderContextColumn', () => {
	it('逐 section 一行，带 name 与 ~k', () => {
		const lines = render(snapshot());

		expect(lines[0]).toBe('Context');
		expect(lines).toContain('  preamble  ~10');
		expect(lines).toContain('  project_context  ~200');
	});

	it('project_context 下挂上下文文件行，$HOME 收成 ~', () => {
		const lines = render(
			snapshot({
				files: [
					{ path: `${homedir()}/.pi/agent/AGENTS.md`, chars: 400, tokens: 100 },
					{ path: '/repo/AGENTS.md', chars: 80, tokens: 20 },
				],
			}),
		);

		expect(lines).toContain('    ~/.pi/agent/AGENTS.md  ~100');
		expect(lines).toContain('    /repo/AGENTS.md  ~20');
	});

	it('等待首个请求时给可执行指引，而不是空白', () => {
		expect(render(null)).toEqual(['Context', '  (等待首个请求)']);
	});

	it('结构不可得时说明原因（— 的展开形态）', () => {
		expect(render(snapshot({ available: false, sections: [] }))).toEqual([
			'Context',
			'  (无结构：未检测)',
		]);
	});
});

describe('外部追加（ADR-0124 D6/D7）', () => {
	it('折叠行带上来源数：Context 8+2 ~k（追加只计数不计量）', () => {
		const label = contextHeaderLabel(
			snapshot({
				additions: [
					{ label: 'claude-rules', blocks: 1, tokens: 30 },
					{ label: '?', blocks: 2, tokens: 20 },
				],
				additionSources: 2,
				additionsAvailable: true,
			}),
		);

		expect(label).toBe('Context 2+2 ~210');
	});

	it('展开视图列出追加来源，未归因显示中文说明', () => {
		const lines = render(
			snapshot({
				additions: [
					{ label: 'claude-rules', blocks: 1, tokens: 30 },
					{ label: '?', blocks: 2, tokens: 20 },
				],
				additionSources: 2,
				additionsAvailable: true,
			}),
		);

		expect(lines).toContain('  -- 外部追加 2 --');
		expect(lines).toContain('  claude-rules  ~30');
		expect(lines).toContain('  ? 未归因 2 块  ~20');
	});

	it('无追加时不出现分隔行（不显示 +0）', () => {
		const lines = render(snapshot({ additionsAvailable: true }));

		expect(lines.some((l) => l.includes('外部追加'))).toBe(false);
	});
});

describe('forced 标记（ADR-0124 D5）', () => {
	it('markers：折叠行为 Context 2+1*，展开首行说明整段被接管', () => {
		const comp = snapshot({
			additions: [{ label: 'claude-rules', blocks: 1, tokens: 30 }],
			additionSources: 1,
			additionsAvailable: true,
			forced: 'markers',
		});

		expect(contextHeaderLabel(comp)).toBe('Context 2+1* ~210');
		expect(render(comp)).toContain('  * 整段被接管（可定位）');
	});

	it('opaque 全丢：折叠行 Context F* ~k，正文只有一行说明', () => {
		const comp = snapshot({
			forced: 'opaque',
			locatedCount: 0,
			droppedSections: ['preamble', 'project_context'],
			requestTokens: 900,
			additionsAvailable: false,
		});

		expect(contextHeaderLabel(comp)).toBe('Context F* ~900');
		expect(render(comp)).toEqual(['Context', '  (整段被替换，无法归因)']);
	});

	it('opaque 部分定位：给计数、保留已定位段、未定位段标 ~0', () => {
		const comp = snapshot({
			forced: 'opaque',
			locatedCount: 1,
			droppedSections: ['project_context'],
			requestTokens: 900,
			additionsAvailable: false,
		});
		const lines = render(comp);

		expect(lines).toContain('  (结构未完整定位：1/2 段在请求中)');
		expect(lines).toContain('  preamble  ~10');
		expect(lines).toContain('  project_context  ~0  (已被替换)');
		expect(lines.some((l) => l.includes('claude-rules'))).toBe(false);
	});
});

describe('per-part diff 标记（ADR-0124 D3）', () => {
	it('首轮（无上一轮）不出标记', () => {
		expect(render(snapshot()).some((l) => /\s[+\-!]$/.test(l) || l.includes('本轮移除'))).toBe(
			false,
		);
	});

	it('内容变化 → !；新增 → +；消失 → - 移除行', () => {
		const prev = snapshot({
			sections: [
				{ name: 'preamble', chars: 40, tokens: 10 },
				{ name: 'skills', chars: 80, tokens: 20 },
			],
			tokens: 30,
		});
		const next = snapshot({
			sections: [
				{ name: 'preamble', chars: 400, tokens: 100 },
				{ name: 'docs', chars: 20, tokens: 5 },
			],
			tokens: 105,
		});
		const lines = render(next, prev);

		expect(lines).toContain('  preamble  ~100  !');
		expect(lines).toContain('  docs  ~5  +');
		expect(lines).toContain('  skills  -  (本轮移除)');
	});

	it('折叠行不出现标记（数字永远是最新值）', () => {
		const label = contextHeaderLabel(snapshot());
		expect(label).not.toMatch(/[+\-!*]$/);
	});
});

describe('section 显示名（ADR-0124 修订记录 ④：tools 与 Tools 列消歧）', () => {
	it('展开行给 tools 加（清单）后缀', () => {
		const lines = render(
			snapshot({
				sections: [
					{ name: 'tools', chars: 40000, tokens: 10000 },
					{ name: 'preamble', chars: 40, tokens: 10 },
				],
				tokens: 10010,
			}),
		);

		expect(lines).toContain('  tools（清单）  ~10k');
	});

	it('折叠行第二行用同一个显示名（同一段不在两处叫两个名）', () => {
		const comp = snapshot({
			sections: [
				{ name: 'tools', chars: 40000, tokens: 10000 },
				{ name: 'preamble', chars: 40, tokens: 10 },
			],
			tokens: 10010,
		});

		expect(contextSummary(comp)).toBe('tools（清单） ~10k');
	});

	it('非 tools 的 section 名原样保留（不改写 pi 的权威结构 id）', () => {
		expect(contextSummary(snapshot())).toBe('project_context ~200');
	});
});

describe('`!` 的 ±15% 阈值（D3）', () => {
	it('字符数变化在估算误差内不打 `!`', () => {
		const prev = snapshot({
			sections: [{ name: 'preamble', chars: 1000, tokens: 250 }],
			tokens: 250,
		});
		const next = snapshot({
			sections: [{ name: 'preamble', chars: 1100, tokens: 275 }],
			tokens: 275,
		});

		expect(render(next, prev)).toContain('  preamble  ~275');
	});

	it('超出 ±15% 才打 `!`', () => {
		const prev = snapshot({
			sections: [{ name: 'preamble', chars: 1000, tokens: 250 }],
			tokens: 250,
		});
		const next = snapshot({
			sections: [{ name: 'preamble', chars: 1200, tokens: 300 }],
			tokens: 300,
		});

		expect(render(next, prev)).toContain('  preamble  ~300  !');
	});
});
