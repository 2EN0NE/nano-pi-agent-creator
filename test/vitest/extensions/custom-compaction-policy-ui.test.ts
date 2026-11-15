/**
 * custom-compaction 策略面板（U1）headless snapshot 测试
 *
 * 覆盖：
 *   - 3 种宽度下不超宽、不崩溃（80 / 60 / 40）
 *   - 决策表：选中行、被遮蔽标记、滚动视口（条目数 > 视口上限）
 *   - 方法库：候选标记与画像列
 *   - 按键：←/→ 切 tab、J/K 触发调序动作、Enter 触发编辑动作
 */
import { describe, expect, it } from 'vitest';
import {
	MockTerminal,
	TuiMainScreen,
	assertWithinWidth,
	makeMockTheme,
	stripAnsi,
} from '../../../src/tui-testing/index.js';
import {
	PANEL_ROWS,
	PolicyPanelComponent,
	type PolicyAction,
	type PolicyPanelData,
	type PolicyPanelView,
} from '../../../extensions/context/custom-compaction/policy-ui.js';

function fixture(over: Partial<PolicyPanelData> = {}): PolicyPanelData {
	return {
		preview:
			'用量 82% → 命中第 1 行（用量 ≥ 60% -> smart-compact） → 压缩方式 Smart 压缩 → 默认摘要｜判定模型 关闭｜门 通过',
		rows: [
			{
				index: 0,
				text: '用量 ≥ 60% → Smart 压缩',
				masked: false,
				use: 'smart-compact',
				when: { minPercent: 60 },
			},
			{
				index: 1,
				text: '用量 ≥ 35% → 默认摘要',
				masked: false,
				use: 'default',
				when: { minPercent: 35 },
			},
			{ index: 2, text: '任意 → 不压缩', masked: true, use: 'wait' },
			{ index: 3, text: '任意 -> passthrough', masked: true, use: 'passthrough' },
			{ index: 4, text: '任意 -> passthrough', masked: true, use: 'passthrough' },
			{ index: 5, text: '任意 -> passthrough', masked: true, use: 'passthrough' },
			{ index: 6, text: '任意 -> passthrough', masked: true, use: 'passthrough' },
			{ index: 7, text: '任意 -> passthrough', masked: true, use: 'passthrough' },
			{ index: 8, text: '任意 -> passthrough', masked: true, use: 'passthrough' },
			{ index: 9, text: '任意 -> passthrough', masked: true, use: 'passthrough' },
		],
		fallback: 'wait',
		methods: [
			{
				id: 'default',
				label: '默认摘要',
				executor: '自建摘要',
				loss: 'summarize',
				cost: 'cheap',
				candidate: true,
				desc: '内置 LLM 摘要：把旧上下文压成摘要，pi 原生能力',
				usedBy: 1,
				kind: 'llm',
			},
			{
				id: 'smart-compact',
				label: 'Smart',
				executor: '外部(smart_compact)',
				loss: 'unknown',
				cost: 'expensive',
				candidate: true,
				desc: '外部方法：交给 smart_compact 适配器执行（需装对应扩展，否则压不了）',
				usedBy: 1,
				kind: 'external',
			},
		],
		settings: [
			{ key: 'enabled', label: '自动压缩', value: '开' },
			{ key: 'frequency', label: '评估频率', value: 'agent_turn' },
			{ key: 'advisor', label: '判定模型', value: '关' },
		],
		advisorSummary: '关闭（Enter 进入二级页开启，会做一次真实冲烟）',
		enabled: true,
		adapterSkill: { name: 'compaction-adapter', available: true },
		...over,
	};
}

function mount(
	data: PolicyPanelData = fixture(),
	initial?: PolicyPanelView,
): {
	comp: PolicyPanelComponent;
	actions: PolicyAction[];
} {
	const actions: PolicyAction[] = [];
	const comp = new PolicyPanelComponent(data, (a) => actions.push(a), makeMockTheme(), initial);
	return { comp, actions };
}

function render(comp: PolicyPanelComponent, width = 80): string[] {
	return comp.render(width).map(stripAnsi);
}

describe('PolicyPanelComponent', () => {
	it('三种宽度下都不超宽', () => {
		for (const width of [80, 60, 40]) {
			const comp = new PolicyPanelComponent(fixture(), () => {}, makeMockTheme());
			assertWithinWidth(comp.render(width), width);
		}
	});

	it('决策表显示命中行、遮蔽标记与兜底', () => {
		const { comp } = mount();
		const text = render(comp).join('\n');
		expect(text).toContain('决策表');
		expect(text).toContain('用量 ≥ 60% -> smart-compact');
		expect(text).toContain('[被遮蔽]');
		expect(text).toContain('没命中任何行时：不压缩');
		// 预览行固定在最上方
		expect(text.split('\n')[1]).toContain('预览');
	});

	it('铁律①：三个 tab 的 render() 行数完全相同（固定高度）', () => {
		const { comp } = mount();
		const counts = new Set<number>();
		for (let i = 0; i < 3; i++) {
			counts.add(comp.render(80).length);
			comp.handleInput('\x1b[C'); // → 切 tab
		}
		expect(counts.size).toBe(1);
		expect([...counts][0]).toBe(PANEL_ROWS);
	});

	it('铁律①：条目数变化不影响行数（0 行 / 满视口 / 超过视口）', () => {
		const counts = new Set<number>();
		for (const n of [0, 3, 8, 32]) {
			const rows = Array.from({ length: n }, (_, i) => ({
				index: i,
				text: `行 ${i + 1}`,
				masked: i > 1,
				use: 'default',
			}));
			const { comp } = mount(fixture({ rows }));
			counts.add(comp.render(80).length);
		}
		expect(counts.size).toBe(1);
		expect([...counts][0]).toBe(PANEL_ROWS);
	});

	it('←/→ 切换 tab，方法库展示候选与画像', () => {
		const { comp } = mount();
		comp.handleInput('\x1b[C'); // →
		const methods = render(comp).join('\n');
		expect(methods).toContain('方法库');
		expect(methods).toContain('损失=摘要');
		expect(methods).toContain('[x]');
	});

	it('a 触发 add-row（删光行后仍有恢复路径）', () => {
		const { comp, actions } = mount();
		comp.handleInput('a');
		expect(actions).toContainEqual({ type: 'add-row' });
	});

	it('K 触发上移动作、Enter 触发编辑动作', () => {
		const { comp, actions } = mount();
		comp.handleInput('\x1b[B'); // ↓ 选中第二行
		comp.handleInput('K');
		expect(actions).toContainEqual({ type: 'reorder-row', index: 1, delta: -1 });
		comp.handleInput('\r'); // Enter → 进该行详情页（ADR-0112 D6）
		expect(comp.inDetail()).toBe(true);
		expect(comp.getView().stack?.[0]).toEqual({ kind: 'row-detail', index: 1, selected: 0 });
		// Enter 不得退化成"直接改值"：此时不该产出任何 action
		expect(actions.filter((a) => a.type !== 'reorder-row')).toEqual([]);
	});

	it('键位语义：Enter 只进入/编辑，Space 才切换状态（方法库）', () => {
		const { comp, actions } = mount();
		comp.handleInput('\x1b[C'); // → 方法库 tab
		comp.handleInput('\r'); // Enter
		expect(actions).toEqual([{ type: 'edit-method', methodId: 'default' }]);
		// Enter 不得改变候选状态
		expect(actions).not.toContainEqual(expect.objectContaining({ type: 'toggle-candidate' }));
	});

	it('键位语义：Space 在方法库切换候选，在设置页切换总开关', () => {
		const { comp, actions } = mount();
		comp.handleInput('\x1b[C'); // → 方法库
		comp.handleInput(' ');
		expect(actions).toContainEqual({ type: 'toggle-candidate', methodId: 'default' });

		// 设置页首行是「自动压缩」，Space 切换
		const second = mount();
		second.comp.handleInput('\x1b[C');
		second.comp.handleInput('\x1b[C'); // → 设置
		second.comp.handleInput(' ');
		expect(second.actions).toContainEqual({ type: 'toggle-enabled' });
	});

	it('键位语义：设置页 Enter 只进入二级页（判定模型），不拨开关', () => {
		const { comp, actions } = mount();
		comp.handleInput('\x1b[C');
		comp.handleInput('\x1b[C'); // → 设置 tab
		// 选中「判定模型」行（settings 表最后一行）
		for (let i = 0; i < 20; i++) comp.handleInput('\x1b[B');
		comp.handleInput('\r');
		expect(actions).toContainEqual({ type: 'advisor' });
		expect(actions).not.toContainEqual(expect.objectContaining({ type: 'toggle-enabled' }));
	});

	it('§3.7 重入保持视图：按动作后不跳回第一个 tab（view 原样带回来）', () => {
		const { comp, actions } = mount();
		comp.handleInput('\x1b[C'); // → 方法库
		comp.handleInput('\x1b[B'); // ↓ 选第二个方法
		comp.handleInput(' ');
		expect(actions).toContainEqual({ type: 'toggle-candidate', methodId: 'smart-compact' });
		// 调用方拿到的视图就是"方法库 + 第 2 项"，下一次构造原样传回
		const v1 = comp.getView();
		expect(v1.tab).toBe('methods');
		expect(v1.selected).toEqual({ table: 0, methods: 1, settings: 0 });
		const reopened = mount(fixture(), comp.getView());
		const text = render(reopened.comp).join('\n');
		expect(text).toContain('方法库');
	});

	it('§3.7 每个 tab 各记各的选中项（切回来不归零）', () => {
		const { comp } = mount();
		comp.handleInput('\x1b[B'); // 决策表 → 第 2 行
		comp.handleInput('\x1b[C'); // → 方法库（从头开始）
		expect(comp.getView().selected.methods).toBe(0);
		comp.handleInput('\x1b[D'); // ← 回决策表
		const v2 = comp.getView();
		expect(v2.tab).toBe('table');
		expect(v2.selected).toEqual({ table: 1, methods: 0, settings: 0 });
	});

	it('§3.7 条目变少时进入面板先夹紧选中项（删行后不越界）', () => {
		const view = {
			tab: 'table' as const,
			selected: { table: 9, methods: 0, settings: 0 },
			stack: [],
		};
		const { comp } = mount(fixture(), view);
		expect(comp.getView().selected.table).toBe(fixture().rows.length - 1);
		expect(render(comp).join('\n')).toContain('→');
	});

	it('自解释页脚：每页三行（说明 / 选中项 / 键位），且不空着', () => {
		const { comp } = mount();
		const table = render(comp).join('\n');
		expect(table).toContain('说明');
		expect(table).toContain('选中  第 1 行');
		expect(table).toContain('J/K 调序');

		comp.handleInput('\x1b[C'); // → 方法库
		comp.handleInput('\x1b[B'); // ↓ 选中外部方法（Smart 压缩）
		const methods = render(comp).join('\n');
		expect(methods).toContain('这里定义"用什么压"');
		expect(methods).toContain('Enter 看/写 adapter');
		expect(methods).toContain('Enter 编辑');

		comp.handleInput('\x1b[C'); // → 设置
		const settings = render(comp).join('\n');
		expect(settings).toContain('保存后提示落盘路径');
		expect(settings).toContain('自动压缩');
		expect(settings).toContain('Enter 编辑/进入');
	});

	it('tab 间关联可见：方法库说明选中方法是啥、决策表指向方法库', () => {
		const { comp } = mount();
		const table = render(comp).join('\n');
		expect(table).toContain('定义在「方法库」');

		comp.handleInput('\x1b[C'); // → 方法库
		comp.handleInput('\x1b[B'); // ↓ 选中 Smart 压缩
		const methods = render(comp).join('\n');
		expect(methods).toContain('外部方法：交给 smart_compact 适配器执行'); // 汇总行回答"这个方法是什么"
		expect(methods).toContain('用于'); // 与方法库互链：显示被多少条规则引用
	});

	it('决策表标出"引用了没启用方法"的哑弹规则', () => {
		const data = fixture();
		data.rows = [
			...(data.rows ?? []).slice(0, 1),
			{
				index: 1,
				text: '用量 ≥ 35% → 默认摘要',
				masked: false,
				missing: true,
				use: 'default',
			},
		];
		const { comp } = mount(data);
		expect(render(comp).join('\n')).toContain('方法库未启用');
	});

	it('空态给可执行指引：没有条件行时提示按 a 新增', () => {
		const { comp } = mount({ ...fixture(), rows: [] });
		const text = render(comp).join('\n');
		expect(text).toContain('当前没有条件行');
		expect(text).toContain('a 新增一行');
	});

	it('页脚三行不会挤掉内容（总行数仍等于 PANEL_ROWS）', () => {
		for (const tab of ['table', 'methods', 'settings'] as const) {
			const { comp } = mount(fixture(), {
				tab,
				selected: { table: 0, methods: 0, settings: 0 },
			});
			expect(comp.render(80)).toHaveLength(PANEL_ROWS);
		}
	});

	it('行详情页：光标能落到"目标方法"行（索引必须与选中项对齐）', () => {
		const { comp } = mount();
		comp.handleInput('\r'); // 进第 1 行详情
		for (let i = 0; i < 8; i++) comp.handleInput('\x1b[B'); // ↓ 走到第 9 项（目标方法）
		const lines = render(comp);
		const methodLine = lines.find((l) => l.includes('目标方法'));
		expect(methodLine).toBeDefined();
		// 回归：曾经因为中间插了一行空行，判定用 content.length 导致箭头永远不出现
		expect(methodLine?.trimStart().startsWith('>')).toBe(true);
	});

	it('行详情页：目标方法 Enter 走方法选择动作（不是再次改阈值）', () => {
		const { comp, actions } = mount();
		comp.handleInput('\r');
		for (let i = 0; i < 8; i++) comp.handleInput('\x1b[B');
		comp.handleInput('\r');
		expect(actions).toEqual([{ type: 'edit-target', index: 0 }]);
	});

	it('Esc 触发关闭', () => {
		const { comp, actions } = mount();
		comp.handleInput('\x1b');
		expect(actions).toContainEqual({ type: 'close' });
	});
});
