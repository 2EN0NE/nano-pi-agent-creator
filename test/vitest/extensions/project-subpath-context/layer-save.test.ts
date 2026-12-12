/**
 * 分层写入（ADR-0152 D6）：只写本层已有的键 + 本次改动，不把生效值固化成显式键。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const paths = { userFile: '', projectFile: '', userDir: '', projectDir: '' };
const saved: Array<{ config: Record<string, unknown>; scope: string }> = [];
/** 模拟 pi-config 的层级叠加：project 覆盖 user，再覆盖内置默认。 */
const layers: Record<string, Record<string, unknown>> = {};

vi.mock('@zenone/pi-config', () => ({
	createConfigStore: () => ({
		// 真实 store 的 `get()` 是「默认 + user + project」的合并；写死常量会让
		// `saveRules` 的「生效值 vs 盘上值」无法区分，保存后的回读也全变成空。
		get: () => ({
			enabled: true,
			tools: ['read'],
			maxFileSizeBytes: 65536,
			descendantFiles: ['AGENTS.md'],
			ancestorFiles: [],
			...layers.user,
			...layers.project,
		}),
		reload: () => ({}),
		save: (config: Record<string, unknown>, scope: string) => {
			saved.push({ config, scope });
			layers[scope] = config;
			// 真实 store 会落盘（整文件替换）——不写就测不到「保存后回读本层」这条路径。
			writeFileSync(
				scope === 'project' ? paths.projectFile : paths.userFile,
				JSON.stringify(config),
			);
			return true;
		},
		getPaths: () => paths,
		getDefaults: () => ({}),
		getActiveSource: () => 'default',
		setSessionId: () => undefined,
	}),
}));

import projectSubpathContext from '../../../../extensions/context/project-subpath-context/index';

type Handler = (event: unknown, ctx: unknown) => unknown;

function build() {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, Handler>();
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerCommand: (name: string, options: { handler: Handler }) =>
			commands.set(name, options.handler),
	};
	return { pi, commands };
}

const ctx = () => ({
	cwd: process.cwd(),
	hasUI: true,
	mode: 'print',
	isProjectTrusted: () => true,
	ui: { setStatus: vi.fn(), notify: vi.fn(), input: vi.fn() },
});

/** 清空 mock store 的记录与层级状态（层级状态不清会跨用例串味）。 */
const resetStore = () => {
	saved.length = 0;
	for (const key of Object.keys(layers)) delete layers[key];
};

let root = '';

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'subctx-layer-'));
	paths.userFile = join(root, 'user.json');
	paths.projectFile = join(root, 'project.json');
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

describe('/subpath on|off 的分层写入', () => {
	it('用户层已有其它键时，只改 enabled；不把生效值写进文件', async () => {
		await writeFile(paths.userFile, JSON.stringify({ tools: ['read', 'edit'] }), 'utf-8');
		const { pi, commands } = build();
		projectSubpathContext(pi as never);

		await commands.get('subpath')!('off', ctx());
		await commands.get('subpath')!('on', ctx());

		// 写回内容 = 该层已有的键 + 本次改动；绝不带上生效但本层未声明的键（tools 由本层声明，故保留）
		expect(saved.at(-2)).toEqual({
			config: { tools: ['read', 'edit'], enabled: false },
			scope: 'user',
		});
		expect(saved.at(-1)).toEqual({
			config: { tools: ['read', 'edit'], enabled: true },
			scope: 'user',
		});
		expect(saved.every((entry) => entry.scope === 'user')).toBe(true);
	});

	it('该层还没有文件时，只写本次改动的那一个键', async () => {
		await rm(paths.userFile, { force: true });
		resetStore();
		const { pi, commands } = build();
		projectSubpathContext(pi as never);

		await commands.get('subpath')!('off', ctx());
		expect(saved.at(-1)).toEqual({ config: { enabled: false }, scope: 'user' });
	});

	it('该层文件不可解析时拒绝写入（fail-fast，不按空层覆盖）', async () => {
		// 回归：把「读不出」当「未声明」会整文件覆盖，抹掉 tools / maxFileSizeBytes / enabled
		await writeFile(paths.userFile, '{not json', 'utf-8');
		resetStore();
		const { pi, commands } = build();
		projectSubpathContext(pi as never);

		const commandCtx = ctx();
		await commands.get('subpath')!('on', commandCtx);

		expect(saved).toHaveLength(0);
		expect(commandCtx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('已拒绝写入'),
			'warning',
		);
	});
});

describe('面板保存规则：写入前先过净化', () => {
	/** 打开 TUI 面板并把 `ui.custom` 造出来的组件交回，用于驱动按键。 */
	function openPanel(inputValue: string | undefined) {
		let panel: { handleInput(data: string): void } | undefined;
		const notify = vi.fn();
		const commandCtx = {
			cwd: process.cwd(),
			hasUI: true,
			mode: 'tui',
			isProjectTrusted: () => true,
			ui: {
				setStatus: vi.fn(),
				notify,
				input: vi.fn(async () => inputValue),
				custom: async (factory: (...args: unknown[]) => unknown) => {
					panel = factory(
						{ requestRender: () => undefined },
						{ fg: (_c: string, t: string) => t, bold: (t: string) => t },
						undefined,
						() => undefined,
					) as { handleInput(data: string): void };
				},
			},
		};
		return { commandCtx, notify, panel: () => panel! };
	}

	it('全部规则非法时拒绝写入（不写空数组），提示说的是「未写入」而不是「已丢弃」', async () => {
		await rm(paths.userFile, { force: true });
		resetStore();
		const { pi, commands } = build();
		projectSubpathContext(pi as never);
		const { commandCtx, notify, panel } = openPanel('/etc/passwd');

		await commands.get('subpath')!('', commandCtx);
		// 一级 → 规则 → 后代段 → a 新增
		panel().handleInput('\x1b[B');
		panel().handleInput('\r');
		panel().handleInput('\x1b[C');
		panel().handleInput('a');
		await vi.waitFor(() => expect(notify).toHaveBeenCalled());

		// 净化先于写盘：非法条目既不落进文件，也不被写成「声明为空」（那会静默关掉这一段匹配）
		expect(saved).toHaveLength(0);
		expect(JSON.stringify(saved)).not.toContain('/etc/passwd');
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('全部未通过校验'), 'warning');
		// P2 回归：写入被拒时不得再发「已在本层新建列表」——两条提示互斥，同时出现即假成功
		expect(notify).not.toHaveBeenCalledWith(
			expect.stringContaining('已在本层新建列表'),
			'warning',
		);
	});

	it('未声明层新增成功时说一次「已在本层新建列表」', async () => {
		await rm(paths.userFile, { force: true });
		await rm(paths.projectFile, { force: true });
		resetStore();
		const { pi, commands } = build();
		projectSubpathContext(pi as never);
		const { commandCtx, notify, panel } = openPanel('docs/**/*.md');

		await commands.get('subpath')!('', commandCtx);
		panel().handleInput('\x1b[B');
		panel().handleInput('\r');
		panel().handleInput('\x1b[C');
		panel().handleInput('a');
		await vi.waitFor(() => expect(saved.length).toBeGreaterThan(0));

		const notified = notify.mock.calls.map(([message]) => String(message));
		expect(notified.some((m) => m.includes('已在本层新建列表'))).toBe(true);
		// 只喊一次：saveRules 是唯一发言者，面板不得重复
		expect(notified.filter((m) => m.includes('已在本层新建列表'))).toHaveLength(1);
	});
});
