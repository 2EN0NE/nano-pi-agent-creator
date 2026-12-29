/**
 * 钩子接线（ADR-0115 D2/D3）：read 成功才注入、失败不并入、edit/write 需配置且成功才并入、
 * 嵌套结果与关闭状态短路、压缩后重发。
 */
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const configState = {
	current: {
		enabled: true,
		tools: ['read'] as string[],
		maxFileSizeBytes: 65536,
		ancestorFiles: [] as string[],
	},
	saved: undefined as unknown,
};

vi.mock('@zenone/pi-config', () => ({
	createConfigStore: () => ({
		get: () => configState.current,
		reload: () => configState.current,
		save: (config: unknown) => {
			configState.saved = config;
			configState.current = config as typeof configState.current;
			return true;
		},
		getPaths: () => ({
			userFile: '/nonexistent/subctx-hooks-user.json',
			projectFile: '/nonexistent/subctx-hooks-project.json',
		}),
		getDefaults: () => configState.current,
		getActiveSource: () => 'default',
		setSessionId: () => undefined,
	}),
}));

import projectSubpathContext from '../../../../extensions/context/project-subpath-context/index';

type Handler = (event: unknown, ctx: unknown) => unknown;

function buildPi() {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	const pi = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
		},
		registerCommand: (name: string, options: { handler: Handler }) => {
			commands.set(name, options);
		},
	};
	return { pi, handlers, commands };
}

function buildCtx(cwd: string, overrides: Record<string, unknown> = {}) {
	const setStatus = vi.fn();
	const notify = vi.fn();
	return {
		cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		ui: { setStatus, notify },
		...overrides,
	};
}

const readEvent = (path: string, toolCallId = 'call-1') => ({
	toolName: 'read',
	toolCallId,
	input: { path },
});

const resultEvent = (toolCallId = 'call-1', overrides: Record<string, unknown> = {}) => ({
	toolName: 'read',
	toolCallId,
	isError: false,
	content: [{ type: 'text' as const, text: 'file body' }],
	details: {},
	...overrides,
});

let root = '';

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'subctx-hooks-')));
	await mkdir(join(root, 'sub'), { recursive: true });
	await writeFile(join(root, 'sub', 'AGENTS.md'), 'sub rules');
	await writeFile(join(root, 'sub', 'a.ts'), 'x');
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
	configState.current = {
		enabled: true,
		tools: ['read'],
		maxFileSizeBytes: 65536,
		ancestorFiles: [],
	};
	configState.saved = undefined;
	delete (globalThis as Record<string, unknown>).__skillsApi;
});

async function access(
	handlers: Map<string, Handler>,
	ctx: unknown,
	path: string,
	toolName = 'read',
) {
	const toolCall = handlers.get('tool_call')!;
	const toolResult = handlers.get('tool_result')!;
	await toolCall({ ...readEvent(path), toolName }, ctx);
	return toolResult({ ...resultEvent(), toolName }, ctx) as
		{ content: { type: string; text: string }[] } | undefined;
}

describe('read 触发面', () => {
	it('成功读取后代文件后注入上下文', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);

		const result = await access(handlers, ctx, 'sub/a.ts');
		expect(result?.content).toHaveLength(2);
		expect(result?.content[1].text).toContain(
			'<instruction path="sub/AGENTS.md" scope="sub/**">',
		);
		expect(result?.content[1].text).toContain('sub rules');
		expect(ctx.ui.setStatus).toHaveBeenCalledWith('subpath', '| subctx:0/1');
	});

	it('读取失败不注入（成功才并入）', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);

		await handlers.get('tool_call')!({ ...readEvent('sub/a.ts') }, ctx);
		const result = handlers.get('tool_result')!(
			{ ...resultEvent('call-1', { isError: true }) },
			ctx,
		) as { content: unknown[] } | undefined;
		expect(result).toBeUndefined();
	});

	it('同一版本第二次访问不重复注入', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);

		expect(await access(handlers, ctx, 'sub/a.ts')).toBeDefined();
		expect(await access(handlers, ctx, 'sub/a.ts')).toBeUndefined();
	});

	it('压缩后重发全部在用指令', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);

		expect(await access(handlers, ctx, 'sub/a.ts')).toBeDefined();
		handlers.get('session_compact')!({}, ctx);
		const again = await access(handlers, ctx, 'sub/a.ts');
		expect(again?.content[1].text).toContain('sub rules');
	});

	it('turn_end 无中断边界压缩（不派发 session_compact）也重置并重发', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		let branch: Array<{ type: string; id: string }> = [];
		const ctx = buildCtx(root, {
			sessionManager: { getBranch: () => branch },
		});

		expect(await access(handlers, ctx, 'sub/a.ts')).toBeDefined();
		expect(await access(handlers, ctx, 'sub/a.ts')).toBeUndefined();

		// 模拟 turn_end 边界压缩提交：分支追加 compaction 条目，但不派发 session_compact
		branch = [{ type: 'compaction', id: 'comp-1' }];
		await handlers.get('before_agent_start')!(
			{ systemPromptOptions: { contextFiles: [] } },
			ctx,
		);
		const again = await access(handlers, ctx, 'sub/a.ts');
		expect(again?.content[1].text).toContain('sub rules');
	});

	it('同 run 内 turn_end 压缩（不经 before_agent_start）在后续工具调用时重置并重发', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		let branch: Array<{ type: string; id: string }> = [];
		const ctx = buildCtx(root, {
			sessionManager: { getBranch: () => branch },
		});

		expect(await access(handlers, ctx, 'sub/a.ts')).toBeDefined();
		expect(await access(handlers, ctx, 'sub/a.ts')).toBeUndefined();

		// 模拟 run 中途 turn_end 边界压缩：分支追加 compaction，但不派发 session_compact、
		// 也不触发 before_agent_start（pi 只在每次 _startRun 开头发一次）。
		branch = [{ type: 'compaction', id: 'comp-mid' }];
		const again = await access(handlers, ctx, 'sub/a.ts');
		expect(again?.content[1].text).toContain('sub rules');
	});

	it('tool_call 与 tool_result 之间检测到新压缩条目时，不误清当前工具的 discovery', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		let branch: Array<{ type: string; id: string }> = [];
		let leaf = 'leaf-1';
		const ctx = buildCtx(root, {
			sessionManager: {
				getBranch: () => branch,
				getLeafId: () => leaf,
			},
		});

		// tool_call 阶段尚未发生压缩，发现 sub/AGENTS.md 并存入 pending
		await handlers.get('tool_call')!({ ...readEvent('sub/a.ts', 'call-mid') }, ctx);

		// tool_call 与 tool_result 之间分支新增了 compaction 条目
		branch = [{ type: 'compaction', id: 'comp-between' }];
		leaf = 'leaf-2';

		// tool_result 先消费本次 discovery，再同步压缩状态：规范必须成功入表并注入
		const res = handlers.get('tool_result')!({ ...resultEvent('call-mid') }, ctx) as
			{ content: { type: string; text: string }[] } | undefined;
		expect(res?.content[1]?.text).toContain('sub rules');
	});

	it('会话树导航后重发（session_tree 只发自己，不发 session_start）', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);

		expect(await access(handlers, ctx, 'sub/a.ts')).toBeDefined();
		expect(await access(handlers, ctx, 'sub/a.ts')).toBeUndefined();
		handlers.get('session_tree')!({ newLeafId: 'x', oldLeafId: 'y' }, ctx);
		const again = await access(handlers, ctx, 'sub/a.ts');
		expect(again?.content[1].text).toContain('sub rules');
	});

	it('输入里没有 path 时不触发', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);
		await handlers.get('tool_call')!({ toolName: 'read', toolCallId: 'x', input: {} }, ctx);
		expect(handlers.get('tool_result')!({ ...resultEvent('x') }, ctx)).toBeUndefined();
	});
});

describe('触发工具面（ADR-0115 D3）', () => {
	it('未配置 edit 时 edit 不触发', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);
		expect(await access(handlers, ctx, 'sub/a.ts', 'edit')).toBeUndefined();
	});

	it('配置 edit 后成功操作会注入', async () => {
		configState.current = { ...configState.current, tools: ['read', 'edit'] };
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);
		const result = await access(handlers, ctx, 'sub/a.ts', 'edit');
		expect(result?.content[1].text).toContain('sub rules');
	});

	it('配置 write 后失败的写入不并入（不注入）', async () => {
		configState.current = { ...configState.current, tools: ['read', 'write'] };
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);

		await handlers.get('tool_call')!(
			{ toolName: 'write', toolCallId: 'call-1', input: { path: 'sub/new.ts' } },
			ctx,
		);
		const failed = handlers.get('tool_result')!(
			{ ...resultEvent('call-1', { toolName: 'write', isError: true }) },
			ctx,
		);
		expect(failed).toBeUndefined();

		// 成功时（新建文件路径尚不存在，allowMissing 生效）才注入
		const ok = await access(handlers, ctx, 'sub/another-new.ts', 'write');
		expect(ok?.content[1].text).toContain('sub rules');
	});
});

describe('短路条件', () => {
	it('enabled=false 时完全不动作', async () => {
		configState.current = { ...configState.current, enabled: false };
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);
		expect(await access(handlers, ctx, 'sub/a.ts')).toBeUndefined();
		expect(ctx.ui.setStatus).not.toHaveBeenCalled();
	});

	it('嵌套工具结果（parentToolCallId）不注入', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);
		await handlers.get('tool_call')!({ ...readEvent('sub/a.ts') }, ctx);
		const nested = handlers.get('tool_result')!(
			{ ...resultEvent('call-1', { parentToolCallId: 'parent-1' }) },
			ctx,
		);
		expect(nested).toBeUndefined();
	});

	it('无 UI 时设置状态栏被跳过（不抛错）', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root, { hasUI: false });
		await access(handlers, ctx, 'sub/a.ts');
		expect(ctx.ui.setStatus).not.toHaveBeenCalled();
	});
});

describe('/subpath 命令', () => {
	it('查询输出当前注册表', async () => {
		const { pi, handlers, commands } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);
		await access(handlers, ctx, 'sub/a.ts');

		await commands.get('subpath')!.handler('', ctx);
		const text = (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
		expect(text).toContain('已启用');
		expect(text).toContain('sub/AGENTS.md');
		expect(text).toContain('已发');
	});

	it('/subpath off 写用户级配置并回显关闭', async () => {
		const { pi, commands } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);

		await commands.get('subpath')!.handler('off', ctx);
		expect((configState.saved as { enabled: boolean }).enabled).toBe(false);
		const text = (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
		expect(text).toContain('已关闭');
		expect(ctx.ui.setStatus).toHaveBeenCalledWith('subpath', undefined);
	});

	it('/subpath on 按注册表重建状态栏（不是一清了之）', async () => {
		const { pi, handlers, commands } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root);
		await access(handlers, ctx, 'sub/a.ts');
		(ctx.ui.setStatus as ReturnType<typeof vi.fn>).mockClear();

		await commands.get('subpath')!.handler('on', ctx);
		expect(configState.current.enabled).toBe(true);
		expect(ctx.ui.setStatus).toHaveBeenCalledWith('subpath', '| subctx:0/1');
	});
});

/**
 * 状态栏 `| subctx:P↑/D`（ADR-0152「修订」）。
 *
 * 三条判据：① `P`/`D` 是两组独立读数；② 箭头只出现在**相对上一次渲染**变化的那一次，下一次自动回落；
 * ③ 首次读数只是基线，不显箭头（否则每次启动都误报一次变化）。
 */
describe('状态栏读数与箭头', () => {
	const runStart = async (
		handlers: Map<string, Handler>,
		ctx: unknown,
		contextFiles: { path: string; content: string }[],
	) => handlers.get('before_agent_start')!({ systemPromptOptions: { contextFiles } }, ctx);

	const ancestors = (n: number) =>
		Array.from({ length: n }, (_, i) => ({ path: `/anc/${i}/AGENTS.md`, content: 'x' }));

	it('父级读数来自 system prompt 的 contextFiles，后代段加载后给出 ↑', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root) as ReturnType<typeof buildCtx>;

		// 基线：只显示读数，不带箭头。
		await runStart(handlers, ctx, ancestors(2));
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:2/0');

		const setStatus = ctx.ui.setStatus as ReturnType<typeof vi.fn>;
		setStatus.mockClear();
		await access(handlers, ctx, 'sub/a.ts');
		// D 增：箭头跟着后代段数字，父级数字不动。
		expect(setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:2/1↑');
	});

	it('启动后的首条真实请求不误报 ↑（session_start 不建立 P 基线）', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root) as ReturnType<typeof buildCtx>;
		const setStatus = ctx.ui.setStatus as ReturnType<typeof vi.fn>;

		// 真实时序：pi 先发 `session_start`（此刻还没有 system prompt，P 只能是占位 0），再发首条请求。
		await handlers.get('session_start')!({}, ctx);
		expect(setStatus).toHaveBeenLastCalledWith('subpath', undefined);

		setStatus.mockClear();
		await runStart(handlers, ctx, ancestors(2));
		// 首条请求才是基线：读数进屏幕，不带箭头（ADR-0152「修订」判据 ①）。
		expect(setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:2/0');
	});

	it('箭头持续到下一轮请求开始，随后回落纯数字', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root) as ReturnType<typeof buildCtx>;
		const setStatus = ctx.ui.setStatus as ReturnType<typeof vi.fn>;

		await runStart(handlers, ctx, ancestors(2));
		await access(handlers, ctx, 'sub/a.ts');
		// 同一条 tool_result 里「加载」与「注入」各渲染一次，箭头必须撑到最后一次。
		expect(setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:2/1↑');

		setStatus.mockClear();
		// 下一轮请求开始 = 箭头回落点（唯一一次「读数没变但文本变了」的写入）。
		await runStart(handlers, ctx, ancestors(2));
		expect(setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:2/1');

		setStatus.mockClear();
		// 读数与文本都没变 → 不写屏幕。
		await runStart(handlers, ctx, ancestors(2));
		expect(setStatus).not.toHaveBeenCalled();
	});

	it('父级减少时显示 ↓', async () => {
		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root) as ReturnType<typeof buildCtx>;

		await runStart(handlers, ctx, ancestors(2));
		await runStart(handlers, ctx, ancestors(1));
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:1↓/0');
	});

	it('关闭后清空状态栏，重新打开按读数重建', async () => {
		const { pi, handlers, commands } = buildPi();
		projectSubpathContext(pi as never);
		const ctx = buildCtx(root) as ReturnType<typeof buildCtx>;

		await runStart(handlers, ctx, ancestors(2));
		await access(handlers, ctx, 'sub/a.ts');
		await commands.get('subpath')!.handler('off', ctx);
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('subpath', undefined);

		await commands.get('subpath')!.handler('on', ctx);
		// P 在关闭时被丢弃（enabled=false 会清读数），重新打开需等下一轮 before_agent_start 才回来。
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:0/1');
	});
});
