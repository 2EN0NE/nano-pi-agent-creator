/**
 * 层配置读取缓存（P2 回归）：净化（`sanitizeConfig`）对非法键会 `log.warn`，而面板每帧都会问一遍
 * 本层/另一层的声明。若每次重算，一条「忽略未知配置键」就会按帧速率刷屏——这里钉住「按文件版本只喊一次」。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => ({
	info: vi.fn(),
	debug: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
}));

vi.mock('@zenone/pi-logger', () => ({ createLogger: () => log }));

const paths = { userFile: '', projectFile: '', userDir: '', projectDir: '' };
const effective = {
	enabled: true,
	tools: ['read'],
	maxFileSizeBytes: 65536,
	descendantFiles: ['AGENTS.md'],
	ancestorFiles: [],
};

vi.mock('@zenone/pi-config', () => ({
	createConfigStore: () => ({
		get: () => effective,
		reload: () => ({}),
		save: () => true,
		getPaths: () => paths,
		getDefaults: () => effective,
		getActiveSource: () => 'default',
		setSessionId: () => undefined,
	}),
}));

import projectSubpathContext from '../../../../extensions/context/project-subpath-context/index';

/** 面板只需要 fg/bold；这里按「原样返回」实现，避免为测试造一套主题。 */
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

type Handler = (event: unknown, ctx: unknown) => unknown;
type Panel = { render(width: number): string[] };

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

let root = '';

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'subctx-layercache-'));
	paths.userFile = join(root, 'user.json');
	paths.projectFile = join(root, 'project.json');
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

/** 打开面板并把 `ui.custom` 里造出来的组件交回给测试，用于「连渲染多帧」。 */
function openPanel(): { ctx: unknown; render: (frames: number) => void } {
	let panel: Panel | undefined;
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		mode: 'tui',
		isProjectTrusted: () => true,
		ui: {
			setStatus: vi.fn(),
			notify: vi.fn(),
			input: vi.fn(),
			custom: async (factory: (...args: unknown[]) => Panel) => {
				panel = factory(
					{ requestRender: () => undefined },
					theme,
					undefined,
					() => undefined,
				);
			},
		},
	};
	return {
		ctx,
		render: (frames: number) => {
			for (let frame = 0; frame < frames; frame += 1) panel!.render(80);
		},
	};
}

const unknownKeyWarns = () =>
	log.warn.mock.calls.filter(([message]) => String(message).includes('unknown-key')).length;

describe('层配置读取缓存', () => {
	it('净化告警按文件版本只喊一次，不随渲染帧增长', async () => {
		await writeFile(paths.projectFile, JSON.stringify({ unknownKeyA: 1 }), 'utf-8');
		log.warn.mockClear();

		const { pi, commands } = build();
		projectSubpathContext(pi as never);
		const { ctx, render } = openPanel();
		await commands.get('subpath')!('', ctx);

		render(1);
		expect(unknownKeyWarns()).toBe(1);
		render(5);
		expect(unknownKeyWarns()).toBe(1);
	});

	it('文件版本变化后重新净化（缓存按 mtime+size 失效）', async () => {
		// 只留一个未知键：本用例数的是「同一文件版本喊几次」，多键会一次喊多条
		await writeFile(paths.projectFile, JSON.stringify({ unknownKeyA: 1 }), 'utf-8');
		log.warn.mockClear();

		const { pi, commands } = build();
		projectSubpathContext(pi as never);
		const { ctx, render } = openPanel();
		await commands.get('subpath')!('', ctx);

		render(1);
		expect(unknownKeyWarns()).toBe(1);
		// 加一个**合法**键：内容变化（size 变）但未知键仍只有一条，便于按条数断言
		await writeFile(
			paths.projectFile,
			JSON.stringify({ unknownKeyA: 1, enabled: false }),
			'utf-8',
		);
		// mtimeMs 精度有限，等到下一次 stat 必然不同
		await new Promise((resolve) => setTimeout(resolve, 20));
		render(1);
		expect(unknownKeyWarns()).toBe(2);
	});
});
