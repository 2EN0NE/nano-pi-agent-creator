/**
 * review — 启动期轻量化与方案资源按需懒加载（工单 01）
 *
 * 契约：
 *   1. 加载入口壳 + 注册插件 + session_start 恢复期间，**不读取任何方案的 prompt.md / verdict.json**
 *      （最多读取轻量 config.json 元数据）；
 *   2. 入口壳不含对 runtime.js / selectors.js 等执行管线的静态值导入；
 *   3. 首次执行命令才动态加载 runtime（即便命令因非 TUI 提前返回，也不读 prompt）；
 *   4. 方案资源按需水合一次后缓存，重复 hydrate 不再读盘。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REVIEW_DIR = resolve(HERE, '../../../extensions/verification/review');

function isPromptOrVerdictRead(p: string): boolean {
	return p.endsWith('prompt.md') || p.endsWith('verdict.json');
}

describe('review 启动期轻量化与按需懒加载', () => {
	beforeEach(() => {
		vi.resetModules();
	});

	it('入口壳源码不含对执行管线/选择器的静态值导入（仅允许 import type）', () => {
		const src = readFileSync(resolve(REVIEW_DIR, 'index.ts'), 'utf8');
		const staticValueImports = [
			...src.matchAll(/^import\s+(?!type\b)[^;]*from\s+['"]([^'"]+)['"]/gm),
		].map((m) => m[1]);
		expect(staticValueImports).not.toContain('./runtime.js');
		expect(staticValueImports).not.toContain('./selectors.js');
		expect(staticValueImports).not.toContain('./targets.js');
		// 只允许轻量壳依赖
		expect(
			staticValueImports.every((m) =>
				[
					'./report.js',
					'./state.js',
					'./compaction.js',
					'./doc/report.js',
					'./doc/state.js',
				].includes(m),
			),
		).toBe(true);
	});

	it('加载入口壳 + 注册插件 + session_start：不读任何 prompt.md / verdict.json', async () => {
		const profiles = await import('../../../extensions/verification/review/profiles.js');
		const readSpy = vi.spyOn(profiles.profileFsOps, 'readFileSync');

		const indexMod = await import('../../../extensions/verification/review/index.js');
		const commands = new Map<
			string,
			{ handler: (args: string, ctx: unknown) => Promise<void> }
		>();
		const events = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const pi = {
			registerEntryRenderer: vi.fn(),
			on: vi.fn((name: string, cb: (e: unknown, c: unknown) => unknown) => {
				events.set(name, cb);
			}),
			registerCommand: vi.fn(
				(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
					commands.set(name, def);
				},
			),
			appendEntry: vi.fn(),
			exec: vi.fn(),
		};

		indexMod.default(pi as never);
		expect(commands.has('review')).toBe(true);
		expect(commands.has('review-end')).toBe(true);
		expect(commands.has('end-review')).toBe(false);
		expect(commands.has('doc-review')).toBe(false);
		expect(commands.has('end-doc-review')).toBe(false);

		// 插件注册阶段零读盘
		expect(readSpy).not.toHaveBeenCalled();

		// session_start 恢复：最多读 config.json（轻量方案元数据），绝不碰 prompt/verdict
		const ctx = {
			hasUI: false,
			cwd: process.cwd(),
			mode: 'tui',
			sessionManager: {
				getSessionId: () => 's-lazy',
				getEntries: () => [],
				getBranch: () => [],
				getLeafId: () => undefined,
			},
			ui: { notify: vi.fn(), setStatus: vi.fn(), setWidget: vi.fn() },
		};
		await events.get('session_start')!({ reason: 'startup' }, ctx);
		const readPaths = readSpy.mock.calls.map((c) => String(c[0]));
		expect(readPaths.filter(isPromptOrVerdictRead)).toEqual([]);
	});

	it('首次执行命令才动态加载 runtime；命令非 TUI 早退仍不读 prompt', async () => {
		const profiles = await import('../../../extensions/verification/review/profiles.js');
		const readSpy = vi.spyOn(profiles.profileFsOps, 'readFileSync');
		const indexMod = await import('../../../extensions/verification/review/index.js');

		const commands = new Map<
			string,
			{ handler: (args: string, ctx: unknown) => Promise<void> }
		>();
		const pi = {
			registerEntryRenderer: vi.fn(),
			on: vi.fn(),
			registerCommand: vi.fn(
				(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
					commands.set(name, def);
				},
			),
			appendEntry: vi.fn(),
		};
		indexMod.default(pi as never);

		const notify = vi.fn();
		const ctx = {
			hasUI: false,
			ui: { notify, setStatus: vi.fn(), setWidget: vi.fn() },
			sessionManager: { getEntries: () => [], getBranch: () => [] },
		};
		await commands.get('review')!.handler('', ctx);
		expect(notify).toHaveBeenCalled();
		expect(String(notify.mock.calls[0]![0])).toContain('审查需要交互模式');
		// 加载 runtime 后仍无 prompt / verdict 读盘（尚未进入任何方案执行）
		expect(readSpy.mock.calls.map((c) => String(c[0])).filter(isPromptOrVerdictRead)).toEqual(
			[],
		);
	});

	it('按需水合：getProfileMetas 只读 config.json；hydrate 一次后缓存命中零 IO', async () => {
		const profiles = await import('../../../extensions/verification/review/profiles.js');
		profiles.resetProfileCachesForTest();
		const readSpy = vi.spyOn(profiles.profileFsOps, 'readFileSync');

		const metas = profiles.getProfileMetas();
		expect(metas.length).toBeGreaterThanOrEqual(3);
		expect(
			readSpy.mock.calls.map((c) => String(c[0])).every((p) => p.endsWith('config.json')),
		).toBe(true);
		expect(readSpy.mock.calls.length).toBeGreaterThan(0);

		const callsAfterConfigOnly = readSpy.mock.calls.length;
		const target = profiles.getProfile('code-review');
		const hydrated = profiles.hydrateProfile(target);
		expect(hydrated.prompts.size).toBeGreaterThan(0);
		expect(hydrated.verdict).toBeDefined();
		const newPaths = readSpy.mock.calls.slice(callsAfterConfigOnly).map((c) => String(c[0]));
		expect(newPaths.some((p) => p.endsWith('prompt.md'))).toBe(true);
		expect(newPaths.some((p) => p.endsWith('verdict.json'))).toBe(true);
		// 其他方案的资源未被读取
		expect(
			newPaths.some((p) => p.includes('/adr-review/') || p.includes('/test-analysis/')),
		).toBe(false);

		const afterHydrate = readSpy.mock.calls.length;
		const again = profiles.hydrateProfile(target);
		expect(again.prompts.size).toBeGreaterThan(0);
		expect(readSpy.mock.calls.length).toBe(afterHydrate); // 缓存命中，零新增 IO
	});
});
