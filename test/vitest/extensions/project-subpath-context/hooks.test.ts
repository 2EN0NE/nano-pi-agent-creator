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
	configState.current = { enabled: true, tools: ['read'], maxFileSizeBytes: 65536 };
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
		expect(ctx.ui.setStatus).toHaveBeenCalledWith('subpath', '| subctx:1');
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
		expect(ctx.ui.setStatus).toHaveBeenCalledWith('subpath', '| subctx:1');
	});
});
