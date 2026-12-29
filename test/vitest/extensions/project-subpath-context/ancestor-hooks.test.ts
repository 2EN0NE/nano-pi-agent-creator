/**
 * 祖先段钩子接线（ADR-0152 D1/D4/D7）：写进 `systemPromptOptions.contextFiles`、
 * 每轮先摘掉自己上一轮的条目、集合变化才通知、首次不通知。
 */
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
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
		descendantFiles: ['AGENTS.md'] as string[],
		ancestorFiles: [] as string[],
	},
};

vi.mock('@zenone/pi-config', () => ({
	createConfigStore: () => ({
		get: () => configState.current,
		reload: () => configState.current,
		save: () => true,
		getPaths: () => ({}),
		getDefaults: () => configState.current,
		getActiveSource: () => 'default',
		setSessionId: () => undefined,
	}),
}));

import projectSubpathContext from '../../../../extensions/context/project-subpath-context/index';

type Handler = (event: unknown, ctx: unknown) => unknown;

function buildPi() {
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
		},
		registerCommand: () => undefined,
	};
	return { pi, handlers };
}

function buildCtx(cwd: string) {
	return {
		cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		ui: { setStatus: vi.fn(), notify: vi.fn() },
	};
}

let root = '';

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'subctx-ancestor-hooks-')));
	// 祖先段会把 `~/.pi/agent` 当一级扫描（ADR-0152 D4），测试必须隔离 HOME，
	// 否则会读到真实用户目录里的规则文件。
	vi.stubEnv('HOME', root);
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
	configState.current = {
		enabled: true,
		tools: ['read'],
		maxFileSizeBytes: 65536,
		descendantFiles: ['AGENTS.md'],
		ancestorFiles: [],
	};
});

async function write(path: string, content: string) {
	await mkdir(join(path, '..'), { recursive: true });
	await writeFile(path, content);
}

describe('before_agent_start（祖先段）', () => {
	it('ancestorFiles 为空时不碰 contextFiles', async () => {
		const repo = join(root, 'a1');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'README.md'), 'readme');

		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const options = { contextFiles: [] as { path: string; content: string }[] };
		await handlers.get('before_agent_start')!({ systemPromptOptions: options }, buildCtx(repo));

		expect(options.contextFiles).toEqual([]);
	});

	it('命中祖先段规则时写进 contextFiles', async () => {
		const repo = join(root, 'a2');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'README.md'), 'repo readme');
		configState.current.ancestorFiles = ['README.md'];

		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const options = { contextFiles: [] as { path: string; content: string }[] };
		await handlers.get('before_agent_start')!({ systemPromptOptions: options }, buildCtx(repo));

		expect(options.contextFiles.map((file) => file.content)).toEqual(['repo readme']);
	});

	it('与 pi 已加载的同路径文件去重（AGENTS.md 归 pi）', async () => {
		const repo = join(root, 'a3');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'AGENTS.md'), 'native');
		configState.current.ancestorFiles = ['AGENTS.md'];

		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const native = { path: join(repo, 'AGENTS.md'), content: 'native' };
		const options = { contextFiles: [native] };
		await handlers.get('before_agent_start')!({ systemPromptOptions: options }, buildCtx(repo));

		expect(options.contextFiles).toEqual([native]);
	});

	it('重复调用不累加重复条目', async () => {
		const repo = join(root, 'a4');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'README.md'), 'readme');
		configState.current.ancestorFiles = ['README.md'];

		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const options = { contextFiles: [] as { path: string; content: string }[] };
		const ctx = buildCtx(repo);
		await handlers.get('before_agent_start')!({ systemPromptOptions: options }, ctx);
		await handlers.get('before_agent_start')!({ systemPromptOptions: options }, ctx);

		expect(options.contextFiles).toHaveLength(1);
	});

	it('集合变化时通知一次；首次不通知', async () => {
		const repo = join(root, 'a5');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'README.md'), 'readme');
		configState.current.ancestorFiles = ['README.md'];

		const { pi, handlers } = buildPi();
		projectSubpathContext(pi as never);
		const options = { contextFiles: [] as { path: string; content: string }[] };
		const ctx = buildCtx(repo);
		const run = () =>
			handlers.get('before_agent_start')!({ systemPromptOptions: options }, ctx);

		await run();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		// 首轮只是基线：读数进状态栏但不带箭头（否则每次启动都误报一次「变了」）。
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:1/0');

		await write(join(repo, 'README2.md'), 'readme2');
		configState.current.ancestorFiles = ['README.md', 'README2.md'];
		await run();
		// 祖先段变化不再弹通知（ADR-0152「修订」）：同一件事只由状态栏的 `↑` 说一次。
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('subpath', '| subctx:2↑/0');
	});
});
