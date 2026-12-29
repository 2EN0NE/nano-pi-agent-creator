/**
 * 面板（ADR-0152 D6）：四分区 master-detail、二级页、边界说明常驻、窄屏截断。
 */
import { describe, expect, it, vi } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';
import { withPluginHelp } from '@zenone/pi-tui-helpers';
import {
	PANEL_ROWS,
	createSubpathPanel,
} from '../../../../extensions/context/project-subpath-context/panel';
import type {
	PanelDeps,
	PanelSnapshot,
} from '../../../../extensions/context/project-subpath-context/panel';

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as PanelDeps['theme'];

function snapshot(overrides: Partial<PanelSnapshot> = {}): PanelSnapshot {
	return {
		enabled: true,
		layer: 'project',
		tools: ['read', 'edit'],
		rules: {
			ancestor: { own: undefined, effective: [], source: 'default' },
			descendant: {
				own: ['AGENTS.md', 'README.md'],
				effective: ['AGENTS.md', 'README.md'],
				source: 'project',
			},
		},
		other: { layer: 'user', ancestor: undefined, descendant: undefined },
		instructions: [
			{ displayPath: 'src/AGENTS.md', mtimeMs: 1_700_000_000_000, size: 1200, sent: true },
			{
				displayPath: 'src/api/README.md',
				mtimeMs: 1_700_000_100_000,
				size: 880,
				sent: false,
			},
			{
				displayPath: 'docs/INDEX.md',
				mtimeMs: 1_700_000_200_000,
				size: 12_000,
				sent: false,
				stale: 'too-large',
			},
		],
		skills: [{ name: 'review-helper', displayPath: 'src/api/.agents/skills/x', sent: true }],
		misses: {
			ancestor: [{ pattern: 'docs/api/**/*.md', ruleIndex: 0, scanned: 3 }],
			descendant: [],
		},
		...overrides,
	};
}

function build(overrides: Partial<PanelDeps> = {}, data: Partial<PanelSnapshot> = {}) {
	const state = { layer: 'project' as PanelSnapshot['layer'] };
	const deps = {
		theme,
		snapshot: () => snapshot({ ...data, layer: state.layer }),
		refresh: vi.fn(),
		close: vi.fn(),
		saveRules: vi.fn(),
		switchLayer: vi.fn(() => {
			state.layer = state.layer === 'project' ? 'user' : 'project';
		}),
		rescan: vi.fn(),
		readPreview: vi.fn(() => 'CANARY-BODY'),
		input: vi.fn(async () => undefined),
		notify: vi.fn(),
		...overrides,
	} satisfies PanelDeps;
	const panel = createSubpathPanel(deps);
	const lines = (width = 80) => panel.render(width);
	return { panel, deps, lines, state };
}

const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '');

describe('面板一级', () => {
	it('顶框嵌英文名、底框纯横线、四分区齐备', () => {
		const { lines } = build();
		const rendered = lines().map(strip);
		expect(rendered[0]).toContain('project-subpath-context');
		expect(rendered.at(-1)).toMatch(/^─+$/);
		for (const name of ['状态', '规则', '已加载', '跳过 · 落空']) {
			expect(rendered.some((line) => line.includes(name))).toBe(true);
		}
	});

	it('首屏常驻已做边界说明', () => {
		const rendered = build().lines().map(strip);
		expect(rendered.some((line) => line.includes('AGENTS.md 的祖先加载归 pi 原生'))).toBe(true);
		expect(rendered.some((line) => line.includes('prompts/themes 属注册类资源'))).toBe(true);
	});

	it('无竖线与方角（ADR-0084）', () => {
		const rendered = build().lines().map(strip);
		const joined = rendered.join('\n');
		expect(joined).not.toMatch(/[│┌┐└┘╭╮╰╯]/);
	});

	it('窄屏每行不超宽（60 与 40 列）', () => {
		const { lines } = build();
		for (const width of [60, 40]) {
			for (const line of lines(width).map(strip)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});

	it('状态区显示已注入/未发与 stale 计数（已注入 = 已发份数，不是总数）', () => {
		// 回归：旧实现把 instructions.length 当「已注入」，渲染成「3 已注入 · 2 未发」
		const rendered = build().lines().map(strip);
		expect(
			rendered.some((line) => line.includes('subctx:3 已加载 · 1 已注入 · 2 未发 · 1 stale')),
		).toBe(true);
	});

	it('空注册表用设计稿的空态措辞，而不是「0 已注入 · 0 未发」', () => {
		const rendered = build({}, { instructions: [], skills: [] }).lines().map(strip);
		expect(rendered.some((line) => line.includes('subctx:0 · 尚无子路径上下文'))).toBe(true);
	});

	it('enabled off 时首行标注', () => {
		const rendered = build({}, { enabled: false }).lines().map(strip);
		expect(rendered.some((line) => line.includes('enabled off'))).toBe(true);
	});
});

describe('面板二级', () => {
	it('enter 进入规则页并列出后代规则', () => {
		const { panel, lines } = build();
		panel.handleInput('\x1b[B'); // down → 规则
		panel.handleInput('\r'); // enter
		panel.handleInput('\x1b[C'); // right → 后代段
		const rendered = lines().map(strip);
		expect(rendered.some((line) => line.includes('AGENTS.md'))).toBe(true);
		expect(rendered.some((line) => line.includes('README.md'))).toBe(true);
	});

	it('规则页同时显示本层/另层/生效来源（ADR-0152 D6）', () => {
		const { panel, lines } = build({}, {});
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('\x1b[C'); // 后代段
		const rendered = lines().map(strip);
		const line = rendered.find((text) => text.includes('本层'));
		expect(line).toBeDefined();
		// 本层 project 声明了 2 条；另层 user 未声明；生效值来自 project
		expect(line).toContain('本层 2 条');
		expect(line).toContain('user 未声明');
		expect(line).toContain('生效自 project');
	});

	it('本层未声明时列表展示生效值并标注来源', () => {
		const { panel, lines } = build(
			{},
			{
				layer: 'user',
				rules: {
					ancestor: { own: undefined, effective: [], source: 'default' },
					descendant: {
						own: undefined,
						effective: ['AGENTS.md'],
						source: 'project',
					},
				},
				other: { layer: 'project', ancestor: undefined, descendant: ['AGENTS.md'] },
			},
		);
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('\x1b[C');
		const rendered = lines().map(strip);
		expect(rendered.some((line) => line.includes('AGENTS.md'))).toBe(true);
		const line = rendered.find((text) => text.includes('本层'));
		expect(line).toContain('本层 未声明');
		expect(line).toContain('project 1 条');
		expect(line).toContain('生效自 project');
	});

	it('落空规则标注所在层（ADR-0152 D8）', () => {
		const { panel, lines } = build();
		panel.handleInput('\x1b[B');
		panel.handleInput('\x1b[B');
		panel.handleInput('\x1b[B'); // 跳过 · 落空
		panel.handleInput('\r');
		panel.handleInput('\x1b[C'); // 落空
		const rendered = lines().map(strip);
		const row = rendered.find((text) => text.includes('docs/api/**/*.md'));
		expect(row).toBeDefined();
		expect(row).toContain('祖先段');
		expect(row).toContain('来自 default');
	});

	it('已加载页默认列出文件，右切换到技能', () => {
		const { panel, lines } = build();
		panel.handleInput('\x1b[B');
		panel.handleInput('\x1b[B'); // 已加载
		panel.handleInput('\r');
		expect(
			lines()
				.map(strip)
				.some((line) => line.includes('src/AGENTS.md')),
		).toBe(true);
		panel.handleInput('\x1b[C');
		expect(
			lines()
				.map(strip)
				.some((line) => line.includes('review-helper')),
		).toBe(true);
	});

	it('p 预览显示正文，再按一次收起', () => {
		const { panel, lines, deps } = build();
		panel.handleInput('\x1b[B');
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('p');
		expect(
			lines()
				.map(strip)
				.some((line) => line.includes('CANARY-BODY')),
		).toBe(true);
		expect(deps.readPreview).toHaveBeenCalledWith('src/AGENTS.md');
	});

	it('d 删除规则并写回当前层', () => {
		const { panel, deps } = build();
		panel.handleInput('\x1b[B');
		panel.handleInput('\r'); // 规则页，祖先段（默认 sub=0）
		panel.handleInput('\x1b[C'); // 后代段
		panel.handleInput('d');
		expect(deps.saveRules).toHaveBeenCalledWith('descendant', ['README.md']);
	});

	it('过滤态下 d 删的是高亮那一行（不是过滤前的第 N 条）', () => {
		// 回归：过滤只改变可见集合，光标 index 指向可见行；旧实现拿它当下标去 index 未过滤全集。
		const { panel, deps, lines } = build();
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('\x1b[C'); // 后代段：AGENTS.md / README.md
		panel.handleInput('/');
		for (const char of 'README') panel.handleInput(char);
		panel.handleInput('\r');
		// 面板此时只剩 README.md 这一条规则行（AGENTS.md 的规则行被过滤掉）
		const ruleRows = lines()
			.map(strip)
			.filter((line) => /\d\s{2}(AGENTS|README)\.md/.test(line));
		expect(ruleRows).toHaveLength(1);
		expect(ruleRows[0]).toContain('README.md');
		panel.handleInput('d');
		// 删掉的必须是 README.md，而不是 AGENTS.md
		expect(deps.saveRules).toHaveBeenCalledWith('descendant', ['AGENTS.md']);
	});

	it('a 新增规则（输入为空时不写）', () => {
		const { panel, deps } = build();
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('\x1b[C');
		panel.handleInput('a');
		expect(deps.input).toHaveBeenCalled();
		expect(deps.saveRules).not.toHaveBeenCalled();
	});

	// ── 写操作的层边界（回归：把另一层的生效值搬进本层）──────────────────────────
	// 本层未声明该键时列表显示的是**另一层**的生效值；把它整段写回本层会把别人的声明
	// 固化成自己的显式键（数组整段替换，`user` 层还是全局的）。
	const undeclared = {
		layer: 'user' as const,
		rules: {
			ancestor: { own: undefined, effective: [], source: 'default' as const },
			descendant: {
				own: undefined,
				effective: ['AGENTS.md', 'README.md'],
				source: 'project' as const,
			},
		},
		other: {
			layer: 'project' as const,
			ancestor: undefined,
			descendant: ['AGENTS.md', 'README.md'],
		},
	};

	it('a 在本层未声明时只写这一条，不把另一层的列表搬进本层', async () => {
		const { panel, deps } = build({ input: vi.fn(async () => 'docs/**/*.md') }, undeclared);
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('\x1b[C');
		panel.handleInput('a');
		await Promise.resolve();
		await Promise.resolve();
		expect(deps.saveRules).toHaveBeenCalledWith('descendant', ['docs/**/*.md']);
		// 「本层此前未声明」由 saveRules 发（只有它知道写入是否成功）——
		// 面板在这里无条件发，失败时也会说「已在本层新建列表」（P2 回归）。
		expect(deps.notify).not.toHaveBeenCalledWith(
			expect.stringContaining('本层此前未声明该键'),
			'warning',
		);
	});

	it('切子页后光标回到第一行，enter/d 仍指到真实条目', () => {
		// 回归：祖先段 7 条走到末行（index=6）→ 右切到只有 1 条的后代段，旧实现沿用 index=6，
		// 越界后渲染不出光标，enter/d 静默变成空操作。
		const many = ['a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md', 'a6.md', 'a7.md'];
		const { panel, deps, lines } = build(
			{},
			{
				rules: {
					ancestor: { own: many, effective: many, source: 'project' },
					descendant: { own: ['d1.md'], effective: ['d1.md'], source: 'project' },
				},
			},
		);
		panel.handleInput('\x1b[B'); // 规则
		panel.handleInput('\r');
		for (let step = 0; step < 6; step += 1) panel.handleInput('\x1b[B'); // 祖先段末行
		panel.handleInput('\x1b[C'); // 切后代段（只有 1 条）
		expect(
			lines()
				.map(strip)
				.some((line) => line.includes('›')),
		).toBe(true);
		panel.handleInput('d');
		expect(deps.saveRules).toHaveBeenCalledWith('descendant', []);
	});

	it('d 在本层未声明时拒绝（列表里的是另一层的规则），不写盘', () => {
		const { panel, deps } = build({}, undeclared);
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('\x1b[C');
		panel.handleInput('d');
		expect(deps.saveRules).not.toHaveBeenCalled();
		expect(deps.notify).toHaveBeenCalledWith(
			expect.stringContaining('无法在本层删除'),
			'warning',
		);
	});

	it('enter 编辑在本层未声明时拒绝，不弹输入框', () => {
		const { panel, deps } = build({}, undeclared);
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('\x1b[C');
		panel.handleInput('\r');
		expect(deps.input).not.toHaveBeenCalled();
		expect(deps.notify).toHaveBeenCalledWith(
			expect.stringContaining('无法在本层修改'),
			'warning',
		);
	});
});

describe('面板行数恒定（ADR-0084 / AGENTS.md 7.3.1 铁律①）', () => {
	it('所有视图 render() 行数相同，且不超视口预算', () => {
		const { panel } = build();
		const heights = new Set<number>();
		heights.add(panel.render(80).length); // 一级
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		heights.add(panel.render(80).length); // 规则二级
		panel.handleInput('\x1b[B');
		panel.handleInput('\x1b[B');
		heights.add(panel.render(80).length); // 已加载二级（10 行列表 + 范围行）
		panel.handleInput('p');
		heights.add(panel.render(80).length); // 预览
		panel.handleInput('p');
		panel.handleInput('/');
		heights.add(panel.render(80).length); // 过滤态
		panel.handleInput('\x1b');
		panel.handleInput('\x1b');
		heights.add(panel.render(80).length); // 退回一级

		expect([...heights]).toEqual([PANEL_ROWS]);
		// 铁律① 的验收要求：≤ 视口高度 - 6（header/状态栏/输入框）。e2e harness 用 rows 24。
		expect(PANEL_ROWS).toBeLessThanOrEqual(24 - 6);
	});

	it('空列表与空注册表不会改变行数', () => {
		const empty = build(
			{},
			{
				instructions: [],
				skills: [],
				misses: { ancestor: [], descendant: [] },
				rules: {
					ancestor: { own: [], effective: [], source: 'default' },
					descendant: { own: [], effective: [], source: 'default' },
				},
			},
		);
		const heights = new Set<number>([empty.panel.render(80).length]);
		empty.panel.handleInput('\x1b[B');
		empty.panel.handleInput('\r');
		heights.add(empty.panel.render(80).length);
		expect([...heights]).toEqual([PANEL_ROWS]);
	});
});

describe('面板层切换与关闭', () => {
	it('l 切层后首行显示新层', () => {
		const { panel, lines, deps } = build();
		panel.handleInput('l');
		expect(deps.switchLayer).toHaveBeenCalled();
		expect(
			lines()
				.map(strip)
				.some((line) => line.includes('层 user')),
		).toBe(true);
	});

	it('esc 在二级返回一级，一级再 esc 关闭', () => {
		const { panel, deps } = build();
		panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		panel.handleInput('\x1b');
		expect(deps.close).not.toHaveBeenCalled();
		panel.handleInput('\x1b');
		expect(deps.close).toHaveBeenCalled();
	});

	it('q 在一级关闭面板', () => {
		const { panel, deps } = build();
		panel.handleInput('q');
		expect(deps.close).toHaveBeenCalled();
	});

	it('r 触发重扫', () => {
		const { panel, deps } = build();
		panel.handleInput('r');
		expect(deps.rescan).toHaveBeenCalled();
	});
});

describe('? 帮助接线（票 10 / 票 04）', () => {
	function wrap() {
		const { panel } = build();
		const closed = vi.fn();
		const wrapped = withPluginHelp(panel, {
			commands: [{ usage: '/subpath', description: '打开项目子路径上下文面板' }],
			rows: () => 30,
			refresh: () => {},
			accent: (s) => s,
			hintStyle: (s) => s,
			ui: {
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			},
			close: closed,
			canOpenWhen: () => panel.canOpenHelp(),
		});
		return { wrapped, closed };
	}

	it('非过滤态 `?` 打开帮助并列出 /subpath，Esc 返回面板', () => {
		const { wrapped, closed } = wrap();
		wrapped.handleInput('?');
		const help = wrapped.render(80).map(strip).join('\n');
		expect(help).toContain('帮助');
		expect(help).toContain('/subpath');
		expect(closed).not.toHaveBeenCalled();
		wrapped.handleInput('\u001b');
		expect(wrapped.render(80).map(strip).join('\n')).toContain('project-subpath-context');
		expect(closed).not.toHaveBeenCalled();
	});

	it('过滤输入态 `?` 让给过滤文字，不打开帮助', () => {
		const { wrapped } = wrap();
		wrapped.handleInput('/');
		wrapped.handleInput('?');
		const view = wrapped.render(80).map(strip).join('\n');
		expect(view).not.toContain('帮助');
		expect(view).toContain('/?');
	});
});
