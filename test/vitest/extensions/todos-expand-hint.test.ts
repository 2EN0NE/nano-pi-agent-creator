/**
 * todos renderResult — 展开提示行（键盘提示）contract tests
 *
 * 覆盖 pi ≥1.5.0 的契约（ADR-0075 的变更面）：
 *   键名**只**取 render context 注入的 `context.keyHint`（宿主键位），不直接 import `keyHint`。
 *   - 有 `keyHint` → 折叠态（expanded=false）末尾渲染 `(键名)` 提示行
 *   - 无 `keyHint`（旧宿主/未注入） → 不渲染提示行，也不抛错
 *   - 展开态（expanded=true） → 两种情况下都不渲染提示行
 *
 * 为什么要有这条测试：注入路径一旦失效，提示行会**静默消失**（页面看着一切正常），
 * 只能靠人眼 UAT 发现 —— 与「消灭不可观测断言」的口径冲突。
 */
import { describe, it, expect } from 'vitest';
import { makeMockTheme } from '../../../src/tui-testing/index.js';
import type { registerTool as RegisterToolFn } from '../../../extensions/accuracy/todos/tool-registration.js';

type ToolDef = {
	name: string;
	renderResult: (
		result: unknown,
		opts: { expanded: boolean; isPartial?: boolean },
		theme: unknown,
		context?: { keyHint?: (keybinding: string, description: string) => string },
	) => { text?: string; render?: (width: number) => string[] };
};

const mockTheme: any = makeMockTheme();

/** 用假的 ExtensionAPI 捕获 `todo` 工具定义（只用到 registerTool 一个方法）。 */
async function captureTodoTool(): Promise<ToolDef> {
	// 动态 import：jiti/tsx 下扩展模块自带 `@zenone/pi-logger` 依赖，静态 import 也可以，
	// 但动态 import 让「模块顶层有副作用」的情况显式失败在这里而不是整个测试文件。
	const mod = await import('../../../extensions/accuracy/todos/tool-registration.js');
	const registerTool = (mod as { registerTool: typeof RegisterToolFn }).registerTool;
	let captured: ToolDef | undefined;
	const fakePi = {
		registerTool(def: ToolDef) {
			captured = def;
		},
	};
	registerTool(fakePi as any);
	if (!captured) throw new Error('registerTool 未注册 todo 工具');
	return captured;
}

function renderLines(node: { text?: string; render?: (width: number) => string[] }): string {
	if (typeof node.text === 'string') return node.text;
	return (node.render?.(80) ?? []).join('\n');
}

const result = {
	content: [{ type: 'text', text: 'ok' }],
	details: {
		action: 'create',
		todo: {
			id: 'aabbccdd',
			title: '测试任务',
			tags: ['bug'],
			status: 'open',
			created_at: '2024-01-01T00:00:00Z',
			project_id: 'project',
			body: '正文',
		},
	},
};

describe('todos renderResult — 展开提示行', () => {
	it('折叠态 + context.keyHint → 渲染 `(键名)` 提示行', async () => {
		const tool = await captureTodoTool();
		const out = renderLines(
			tool.renderResult(result, { expanded: false }, mockTheme, {
				keyHint: (binding: string) => (binding === 'app.tools.expand' ? 'ctrl+o' : ''),
			}) as any,
		);
		expect(out).toContain('(ctrl+o)');
	});

	it('折叠态 + 无 keyHint → 不渲染提示行（且不抛错）', async () => {
		const tool = await captureTodoTool();
		const out = renderLines(
			tool.renderResult(result, { expanded: false }, mockTheme, {}) as any,
		);
		expect(out).not.toContain('(展开)');
		expect(out.trim().length).toBeGreaterThan(0);
	});

	it('折叠态 + keyHint 返回空串 → 不渲染空提示行 `()`', async () => {
		const tool = await captureTodoTool();
		const out = renderLines(
			tool.renderResult(result, { expanded: false }, mockTheme, {
				keyHint: () => '',
			}) as any,
		);
		expect(out).not.toContain('()');
	});

	it('展开态 + context.keyHint → 不渲染提示行', async () => {
		const tool = await captureTodoTool();
		const out = renderLines(
			tool.renderResult(result, { expanded: true }, mockTheme, {
				keyHint: () => 'ctrl+o',
			}) as any,
		);
		expect(out).not.toContain('(ctrl+o)');
	});
});
