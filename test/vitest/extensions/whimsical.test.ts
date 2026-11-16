/**
 * whimsical：事件驱动的 working 提示（ADR-0114）。
 *
 * 分三层验证：
 *   1. 纯函数层——工具调用 → 相 + 对象（表驱动，含脏 args）
 *   2. 文案池不变量——覆盖 / 槽位 / 宽度 / 字符白名单
 *   3. 状态机——用假时钟驱动 fake pi，断言「相变化才换句、同族不闪、慢相按真实耗时切换」
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';

import {
	OBJECT_MAX_WIDTH,
	PHASE_KEYS,
	baseName,
	clipObject,
	describeTool,
	firstCommandToken,
	isSamePhase,
	phaseForDelta,
} from '../../../extensions/tui/whimsical/activity.js';
import {
	MESSAGES,
	MESSAGE_MAX_WIDTH,
	pickMessage,
	renderMessage,
} from '../../../extensions/tui/whimsical/messages.js';
import whimsicalExtension from '../../../extensions/tui/whimsical/index.js';

// ── 1. 纯函数层 ──────────────────────────────────────────────────────────────

describe('describeTool：工具调用 → 相 + 收敛对象', () => {
	it('bash 只取命令首 token，不泄漏参数', () => {
		expect(describeTool('bash', { command: 'npm test -- --grep secret' })).toEqual({
			phase: 'tool.bash',
			object: 'npm',
		});
	});

	it('bash 跳过 VAR=value 前缀（本仓常见 CI=true bash ...）', () => {
		expect(
			describeTool('bash', { command: 'CI=true bash test/e2e/scripts/run-e2e.sh' }),
		).toEqual({
			phase: 'tool.bash',
			object: 'bash',
		});
	});

	it('文件类工具只留 basename', () => {
		const deep = '/Users/jojo/Projects/x/extensions/tui/whimsical/index.ts';
		expect(describeTool('read', { path: deep })).toEqual({
			phase: 'tool.read',
			object: 'index.ts',
		});
		expect(describeTool('edit', { path: deep })).toEqual({
			phase: 'tool.edit',
			object: 'index.ts',
		});
		expect(describeTool('write', { path: deep })).toEqual({
			phase: 'tool.edit',
			object: 'index.ts',
		});
	});

	it('检索类工具优先用 basename，其次模式', () => {
		expect(describeTool('grep', { pattern: 'foo', path: 'src/a/b.ts' })).toEqual({
			phase: 'tool.search',
			object: 'b.ts',
		});
		expect(describeTool('grep', { pattern: 'foo' })).toEqual({
			phase: 'tool.search',
			object: 'foo',
		});
	});

	it('workflow 取其模式名，没有名字时对象为 null（交给兜底词）', () => {
		expect(describeTool('workflow', { name: 'code-review' })).toEqual({
			phase: 'delegate',
			object: 'code-review',
		});
		expect(describeTool('workflow', { script: 'export const meta = {}' })).toEqual({
			phase: 'delegate',
			object: null,
		});
	});

	it('未知工具走 tool.other，用工具名当对象（超宽按宽度裁）', () => {
		const shown = describeTool('mcp__mytool', {});
		expect(shown.phase).toBe('tool.other');
		expect(shown.object).toBe('mcp__mytool');
		const clipped = describeTool('mcp__foo__bar__tool', {});
		expect(clipped.phase).toBe('tool.other');
		expect(visibleWidth(clipped.object!)).toBeLessThanOrEqual(OBJECT_MAX_WIDTH);
	});

	it('超长工具名被裁到对象宽度上限', () => {
		const { object } = describeTool('mcp__' + 'x'.repeat(60), {});
		expect(object).not.toBeNull();
		expect(visibleWidth(object!)).toBeLessThanOrEqual(OBJECT_MAX_WIDTH);
	});

	it.each([
		['null args', null],
		['undefined args', undefined],
		['数字 args', 42],
		['字符串 args', 'not-an-object'],
		['空对象', {}],
		['args 字段为数字', { command: 42, path: 0 }],
		['args 字段为对象', { command: { nested: true }, name: ['x'] }],
	])('脏 args 不抛异常：%s', (_label, args) => {
		expect(() => describeTool('bash', args)).not.toThrow();
		expect(() => describeTool('read', args)).not.toThrow();
		expect(() => describeTool('workflow', args)).not.toThrow();
	});
});

describe('辅助函数', () => {
	it('baseName 处理绝对路径、尾随斜杠、Windows 分隔符', () => {
		expect(baseName('/a/b/c.ts')).toBe('c.ts');
		expect(baseName('/a/b/')).toBe('b');
		expect(baseName('C:\\x\\y.ts')).toBe('y.ts');
		expect(baseName('plain.ts')).toBe('plain.ts');
	});

	it('firstCommandToken 跳过赋值前缀并容忍多余空白', () => {
		expect(firstCommandToken('  git status ')).toBe('git');
		expect(firstCommandToken('FOO=1 BAR=2 node x.js')).toBe('node');
		expect(firstCommandToken('   ')).toBeNull();
	});

	it('clipObject 不含裸 ANSI 且不超宽', () => {
		const clipped = clipObject('一个非常长的中文文件名.ts');
		expect(clipped).not.toBeNull();
		expect(clipped).not.toContain('\u001b');
		expect(visibleWidth(clipped!)).toBeLessThanOrEqual(OBJECT_MAX_WIDTH);
	});

	it('phaseForDelta 只认三种前缀', () => {
		expect(phaseForDelta('thinking_start')).toBe('think');
		expect(phaseForDelta('thinking_delta')).toBe('think');
		expect(phaseForDelta('text_delta')).toBe('speak');
		expect(phaseForDelta('toolcall_start')).toBe('ready');
		expect(phaseForDelta('done')).toBeNull();
		expect(phaseForDelta('error')).toBeNull();
	});

	it('isSamePhase 只比相，不比对象', () => {
		expect(
			isSamePhase(
				{ phase: 'tool.read', object: 'a.ts' },
				{ phase: 'tool.read', object: 'b.ts' },
			),
		).toBe(true);
		expect(isSamePhase(null, { phase: 'think', object: null })).toBe(false);
	});
});

// ── 2. 文案池不变量 ──────────────────────────────────────────────────────────

describe('messages：池不变量', () => {
	const widestObject = clipObject('一个非常长的中文文件名.ts')!;

	it('每个相都有 ≥4 句，且池里没有孤儿 key', () => {
		expect(Object.keys(MESSAGES).sort()).toEqual([...PHASE_KEYS].sort());
		for (const phase of PHASE_KEYS) {
			expect(MESSAGES[phase].length, `${phase} 句数不足`).toBeGreaterThanOrEqual(4);
		}
	});

	it('每句至少含一个占位符（消灭「正在努力…」式零信息句）', () => {
		for (const phase of PHASE_KEYS) {
			for (const template of MESSAGES[phase]) {
				expect(template, `${phase}: ${template}`).toMatch(/\{(obj|n|s)\}/);
			}
		}
	});

	it('最宽对象下渲染不超宽（超出的部分会被 pi 单行截断吞掉）', () => {
		for (const phase of PHASE_KEYS) {
			for (const template of MESSAGES[phase]) {
				const rendered = renderMessage(template, phase, {
					object: widestObject,
					turn: 99,
					seconds: 99,
				});
				expect(visibleWidth(rendered), `${phase}: ${rendered}`).toBeLessThanOrEqual(
					MESSAGE_MAX_WIDTH,
				);
			}
		}
	});

	it('无双宽 emoji / 勾叉 / 方角图标（TUI 字符白名单）', () => {
		const banned = ['✅', '❌', '✓', '✗', '★', '⚙', '✎', '☑', '☐', '▼', '▊', '📋', '🔍', '⭐'];
		for (const phase of PHASE_KEYS) {
			for (const template of MESSAGES[phase]) {
				for (const char of banned) {
					expect(template.includes(char), `${phase} 含禁用字符 ${char}`).toBe(false);
				}
				for (const char of template) {
					// 只放行单宽箭头 ↑↓←→，其余 ≥U+1F000 的双宽 emoji 一律不放行
					if (char.codePointAt(0)! >= 0x1f000) {
						throw new Error(`${phase} 含 emoji：${char}`);
					}
				}
			}
		}
	});

	it('对象缺省时用兜底词，不留裸 {obj}', () => {
		const rendered = renderMessage('正在跑 {obj}', 'tool.bash', {
			object: null,
			turn: 1,
			seconds: 0,
		});
		expect(rendered).toBe('正在跑 命令');
	});

	it('pickMessage 不连撞同一句', () => {
		const args = { object: 'npm', turn: 3, seconds: 0 };
		const first = pickMessage('tool.bash', args, null, () => 0);
		const second = pickMessage('tool.bash', args, first, () => 0);
		expect(second).not.toBe(first);
	});
});

// ── 3. 状态机（fake pi + 假时钟） ────────────────────────────────────────────

interface FakeCtx {
	ui: { setWorkingMessage: ReturnType<typeof vi.fn> };
}

function makeHarness() {
	const ctx: FakeCtx = { ui: { setWorkingMessage: vi.fn() } };
	const handlers: Record<string, Array<(event: unknown, context: unknown) => unknown>> = {};
	const pi = {
		on(name: string, handler: (event: unknown, context: unknown) => unknown) {
			(handlers[name] ??= []).push(handler);
		},
	};

	whimsicalExtension(pi as never);

	const fire = (name: string, event: unknown = {}, context: unknown = ctx): void => {
		for (const handler of handlers[name] ?? []) handler(event, context);
	};

	const messages = (): string[] =>
		ctx.ui.setWorkingMessage.mock.calls.map(
			(call) => (call[0] as string | undefined) ?? '<reset>',
		);

	return { ctx, fire, messages };
}

describe('状态机：相变化才换句', () => {
	beforeEach(() => {
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('turn_start 立即给出「消化」相，且此时还没有任何工具', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 2 });
		expect(messages()).toHaveLength(1);
		expect(messages()[0]).toContain('第 3 轮');
	});

	it('thinking 的 start 与 delta 不重复换句（同相不刷）', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		fire('message_update', { assistantMessageEvent: { type: 'thinking_start' } });
		fire('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'x' } });
		fire('message_update', { assistantMessageEvent: { type: 'thinking_end' } });
		// digest + think，delta/end 不再触发
		expect(messages()).toHaveLength(2);
	});

	it('一轮里连跑同族多个 read 不逐次闪（key 不变不刷）', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		const before = messages().length;

		for (const path of ['a.ts', 'b.ts', 'c.ts']) {
			fire('tool_execution_start', { toolName: 'read', args: { path } });
			fire('tool_execution_end', { toolName: 'read', isError: false });
		}

		// 只有第一次进入了 tool.read 相；后续同族调用与成功结束都不刷
		expect(messages().length - before).toBe(1);
		expect(messages().at(-1)).toContain('a.ts');
	});

	it('换族才急换（read → bash 立刻反映）', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		fire('tool_execution_start', { toolName: 'read', args: { path: 'a.ts' } });
		fire('tool_execution_end', { toolName: 'read', isError: false });
		fire('tool_execution_start', { toolName: 'bash', args: { command: 'npm test' } });
		expect(messages().at(-1)).toContain('npm');
	});

	it('bash 显示命令首 token，不显示参数', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		fire('tool_execution_start', {
			toolName: 'bash',
			args: { command: 'npm test -- --secret=x' },
		});
		expect(messages().at(-1)).toContain('npm');
		expect(messages().at(-1)).not.toContain('secret');
	});

	it('工具失败切 failed 并带工具名', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		fire('tool_execution_start', { toolName: 'bash', args: { command: 'exit 1' } });
		fire('tool_execution_end', { toolName: 'bash', isError: true });
		expect(messages().at(-1)).toContain('bash');
	});

	it('执行满 20 秒切慢相并带真实秒数，工具结束后不再停留慢相', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		fire('tool_execution_start', { toolName: 'bash', args: { command: 'sleep 60' } });

		vi.advanceTimersByTime(20_000);
		expect(messages().at(-1)).toMatch(/20s|20 秒|磨|跑/);
		expect(messages().at(-1)).toContain('20s');

		vi.advanceTimersByTime(5_000);
		expect(messages().at(-1)).toContain('25s');

		fire('tool_execution_end', { toolName: 'bash', isError: false });
		expect(messages().at(-1)).not.toContain('25s');
	});

	it('派活跑很久也不切慢相（磨 20 秒对派活无信息量）', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		fire('tool_execution_start', { toolName: 'workflow', args: { name: 'deep-research' } });
		const before = messages().length;

		vi.advanceTimersByTime(30_000);

		// 慢换会刷新句子，但绝不能变成「磨了 N 秒」
		expect(messages().length).toBeGreaterThan(before);
		expect(messages().at(-1)).not.toMatch(/\d+s/);
	});

	it('workflow 走派活相，说得出模式名', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		fire('tool_execution_start', { toolName: 'workflow', args: { name: 'code-review' } });
		expect(messages().at(-1)).toContain('code-review');
	});

	it('turn_end 交还默认文案并清空定时器', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		fire('tool_execution_start', { toolName: 'bash', args: { command: 'sleep 60' } });
		fire('turn_end', {});

		expect(messages().at(-1)).toBe('<reset>');
		expect(vi.getTimerCount()).toBe(0);

		// 定时器已清，推进时间不应再产生任何渲染
		const before = messages().length;
		vi.advanceTimersByTime(60_000);
		expect(messages()).toHaveLength(before);
	});

	it('非 interactive 的 input 不切相（pi 自己注入的消息不算「你在问」）', () => {
		const { fire, messages } = makeHarness();
		fire('turn_start', { turnIndex: 0 });
		const before = messages().length;
		fire('input', { source: 'extension' });
		expect(messages()).toHaveLength(before);
	});
});
