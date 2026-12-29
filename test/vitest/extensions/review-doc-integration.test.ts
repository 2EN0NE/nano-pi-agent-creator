/**
 * review × doc-review 融合集成测试（工单 03）
 *
 * 覆盖：
 *   1. 第一屏方案列表新增第 4 项「文稿评审」（顺序 ADR → 代码 → 测试 → 文稿）与光标记忆；
 *   2. 最近使用文稿评审后，代码类 git 目标命令仍路由到最近一次代码类方案；
 *   3. `/review doc [...]` 在非 git 目录可用并进入文稿流程；`/review staged` 在非 git 目录仍被拦；
 *   4. 入口壳注册 `doc-review-report` 渲染器（历史报告可渲染）；
 *   5. 文稿分块配置并入 review 配置的 `doc` 段：双层合并、缺失回退旧 doc-review 配置、
 *      写用户层保留同文件其他字段、畸形值 clamp 不抛错；
 *   6. 文稿管线接入共享的压缩等待与结构化故障日志原语。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolve } from 'node:path';

import reviewExtension from '../../../extensions/verification/review/index.js';
import { buildProfileSelectorItems } from '../../../extensions/verification/review/selectors.js';
import {
	DOC_REVIEW_OPTION_ID,
	resolveInitialProfileIndex,
} from '../../../extensions/verification/review/profiles.js';
import {
	applyReviewSettings,
	getLastCodeProfileId,
	getLastProfileId,
	persistReviewSettings,
	reviewState,
	setLastProfileId,
} from '../../../extensions/verification/review/state.js';
import { resetDocStateForTest } from '../../../extensions/verification/review/doc/state.js';
import { loadConfig, saveConfig } from '../../../extensions/verification/review/doc/config.js';

interface FakePi {
	pi: any;
	commands: Map<string, { handler: (args: string, ctx: any) => Promise<void> }>;
	renderers: string[];
	execCalls: Array<{ cmd: string; args: string[] }>;
}

function makeFakePi(execResult = { code: 1, stdout: '', stderr: 'not a git repo' }): FakePi {
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const renderers: string[] = [];
	const execCalls: Array<{ cmd: string; args: string[] }> = [];
	const pi: any = {
		on() {},
		registerCommand(name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) {
			commands.set(name, def);
		},
		registerEntryRenderer(name: string) {
			renderers.push(name);
		},
		appendEntry() {},
		setLabel() {},
		async exec(cmd: string, args: string[]) {
			execCalls.push({ cmd, args });
			return execResult;
		},
	};
	return { pi, commands, renderers, execCalls };
}

function makeCtx(notifications: Array<{ message: string; type?: string }>): any {
	return {
		hasUI: true,
		mode: 'tui',
		cwd: process.cwd(),
		ui: {
			notify(message: string, type?: string) {
				notifications.push({ message, type });
			},
			setStatus() {},
			setWidget() {},
			getEditorText: () => '',
			setEditorText() {},
		},
		sessionManager: {
			getSessionId: () => 'doc-integration-session',
			getEntries: () => [],
			getBranch: () => [],
			getLeafId: () => undefined,
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		waitForIdle: async () => {},
		navigateTree: async () => ({ cancelled: true }),
	};
}

function resetReviewState(): void {
	reviewState.lastProfileId = undefined;
	reviewState.lastCodeProfileId = undefined;
	reviewState.reviewOriginId = undefined;
	reviewState.reviewLoopInProgress = false;
	reviewState.endReviewInProgress = false;
	resetDocStateForTest();
}

describe('review × doc 融合：第一屏与入口路由', () => {
	beforeEach(() => {
		resetReviewState();
	});

	afterEach(() => {
		resetReviewState();
	});

	it('第一屏方案列表按 ADR → 代码 → 测试 → 文稿 排列，且光标能记住文稿评审', () => {
		const items = buildProfileSelectorItems();
		expect(items.map((i) => i.value)).toEqual([
			'adr-review',
			'code-review',
			'test-analysis',
			DOC_REVIEW_OPTION_ID,
		]);
		expect(items[3]!.label).toBe('文稿评审');
		expect(resolveInitialProfileIndex(DOC_REVIEW_OPTION_ID)).toBe(3);
		// 其他方案索引不受影响
		expect(resolveInitialProfileIndex('adr-review')).toBe(0);
		expect(resolveInitialProfileIndex('code-review')).toBe(1);
		expect(resolveInitialProfileIndex(undefined)).toBe(1);
	});

	it('上次用文稿评审后：光标回落文稿，但代码类 git 目标仍路由到最近一次代码类方案', () => {
		setLastProfileId('adr-review');
		setLastProfileId(DOC_REVIEW_OPTION_ID);
		expect(getLastProfileId()).toBe(DOC_REVIEW_OPTION_ID);
		expect(getLastCodeProfileId()).toBe('adr-review');
	});

	it('文稿评审后重放设置（模拟 /reload）：最近一次代码类方案仍保留', () => {
		const { pi } = makeFakePi();
		const appended: Array<{ customType: string; data: unknown }> = [];
		pi.appendEntry = (customType: string, data: unknown) => {
			appended.push({ customType, data });
		};
		setLastProfileId('adr-review');
		setLastProfileId(DOC_REVIEW_OPTION_ID);
		persistReviewSettings(pi);
		const settingsEntry = appended.find((e) => e.customType === 'review-settings');
		expect(settingsEntry).toBeDefined();

		// 模拟 /reload：内存状态清空后按会话里的设置条目重放
		reviewState.lastProfileId = undefined;
		reviewState.lastCodeProfileId = undefined;
		const ctx = {
			sessionManager: {
				getEntries: () => [
					{
						type: 'custom',
						customType: 'review-settings',
						data: settingsEntry!.data,
					},
				],
				getBranch: () => [],
			},
		};
		applyReviewSettings(ctx as never);
		expect(getLastProfileId()).toBe(DOC_REVIEW_OPTION_ID);
		expect(getLastCodeProfileId()).toBe('adr-review');
	});

	it('入口壳注册 review-loop-report 与 doc-review-report 两个报告渲染器', () => {
		const { pi, renderers } = makeFakePi();
		reviewExtension(pi);
		expect(renderers).toContain('review-loop-report');
		expect(renderers).toContain('doc-review-report');
	});

	it('/review doc --type nope 在非 git 目录进入文稿流程（不报「不是 git 仓库」）', async () => {
		const { pi, commands, execCalls } = makeFakePi({ code: 1, stdout: '', stderr: '' });
		reviewExtension(pi);
		const notifications: Array<{ message: string; type?: string }> = [];
		const ctx = makeCtx(notifications);

		await commands.get('review')!.handler('doc --type nope', ctx);

		const text = notifications.map((n) => n.message).join('\n');
		expect(text).toContain('未知类型 "nope"');
		expect(text).not.toContain('不是 git 仓库');
		// 文稿分支执行前没有触发 git 检查
		expect(execCalls.some((c) => c.args.includes('--git-dir'))).toBe(false);
	});

	it('/review staged 在非 git 目录仍提示「不是 git 仓库」', async () => {
		const { pi, commands, execCalls } = makeFakePi({ code: 1, stdout: '', stderr: '' });
		reviewExtension(pi);
		const notifications: Array<{ message: string; type?: string }> = [];
		const ctx = makeCtx(notifications);

		await commands.get('review')!.handler('staged', ctx);

		const text = notifications.map((n) => n.message).join('\n');
		expect(text).toContain('不是 git 仓库');
		expect(execCalls.some((c) => c.args.includes('--git-dir'))).toBe(true);
	});

	it('文稿管线接入共享压缩等待与结构化故障日志原语', () => {
		const pipelineSource = readFileSync(
			resolve(import.meta.dirname, '../../../extensions/verification/review/doc/pipeline.ts'),
			'utf8',
		);
		expect(pipelineSource).toContain('waitForCompactionToSettle(');
		expect(pipelineSource).toContain('formatTurnSnapshot(');
	});
});

describe('文稿分块配置并入 review 统一配置', () => {
	const dirs: string[] = [];

	function tempDir(): string {
		const dir = mkdtempSync(path.join(tmpdir(), 'review-doc-config-'));
		dirs.push(dir);
		return dir;
	}

	function writeJson(file: string, data: unknown): void {
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
	}

	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it('无任何配置文件时回落默认', () => {
		const homeDir = tempDir();
		const cwd = tempDir();
		const loaded = loadConfig({ cwd, homeDir });
		expect(loaded.config).toEqual({
			splitThresholdChars: 8000,
			defaultStrategy: 'headings',
			maxChunks: 30,
		});
	});

	it('读 review 配置的 doc 段，项目级覆盖用户级', () => {
		const homeDir = tempDir();
		const cwd = tempDir();
		writeJson(path.join(homeDir, '.pi/agent/extensions-data/review/config.json'), {
			doc: { splitThresholdChars: 5000, defaultStrategy: 'equal', maxChunks: 40 },
		});
		let loaded = loadConfig({ cwd, homeDir });
		expect(loaded.config).toEqual({
			splitThresholdChars: 5000,
			defaultStrategy: 'equal',
			maxChunks: 40,
		});
		writeJson(path.join(cwd, '.pi/extensions-data/review/config.json'), {
			doc: { maxChunks: 12 },
		});
		loaded = loadConfig({ cwd, homeDir });
		expect(loaded.config.maxChunks).toBe(12);
		expect(loaded.config.splitThresholdChars).toBe(5000);
	});

	it('review 配置无 doc 段时回退读取旧 doc-review 配置文件', () => {
		const homeDir = tempDir();
		const cwd = tempDir();
		writeJson(path.join(homeDir, '.pi/agent/extensions-data/doc-review/config.json'), {
			splitThresholdChars: 6000,
			defaultStrategy: 'agent',
			maxChunks: 50,
		});
		const loaded = loadConfig({ cwd, homeDir });
		expect(loaded.config).toEqual({
			splitThresholdChars: 6000,
			defaultStrategy: 'agent',
			maxChunks: 50,
		});
	});

	it('saveConfig 写用户层 doc 段并保留同层其他字段（loopFixing）', () => {
		const homeDir = tempDir();
		const cwd = tempDir();
		const userFile = path.join(homeDir, '.pi/agent/extensions-data/review/config.json');
		writeJson(userFile, { loopFixing: { maxPasses: 7 } });
		const ok = saveConfig(
			{ splitThresholdChars: 9000, defaultStrategy: 'headings', maxChunks: 20 },
			{ cwd, homeDir },
		);
		expect(ok).toBe(true);
		const saved = JSON.parse(readFileSync(userFile, 'utf8'));
		expect(saved.loopFixing).toEqual({ maxPasses: 7 });
		expect(saved.doc).toEqual({
			splitThresholdChars: 9000,
			defaultStrategy: 'headings',
			maxChunks: 20,
		});
		expect(loadConfig({ cwd, homeDir }).config.maxChunks).toBe(20);
	});

	it('畸形 doc 配置 clamp 回默认且不抛错', () => {
		const homeDir = tempDir();
		const cwd = tempDir();
		writeJson(path.join(homeDir, '.pi/agent/extensions-data/review/config.json'), {
			doc: { splitThresholdChars: -5, defaultStrategy: 'bogus', maxChunks: 9999 },
		});
		const loaded = loadConfig({ cwd, homeDir });
		expect(loaded.config.splitThresholdChars).toBe(500);
		expect(loaded.config.defaultStrategy).toBe('headings');
		expect(loaded.config.maxChunks).toBe(100);
		expect(loaded.warnings.length).toBeGreaterThanOrEqual(2);
	});
});

describe('/review-end 统一收尾（代码 / 文稿 / 历史 doc-review-session）', () => {
	beforeEach(() => {
		resetReviewState();
	});
	afterEach(() => {
		resetReviewState();
	});

	function makeEndCtx(branch: any[], menuChoice: string | undefined) {
		const notifications: Array<{ message: string; type?: string }> = [];
		const navigateCalls: Array<{ targetId: string; options?: unknown }> = [];
		const ctx: any = {
			hasUI: true,
			mode: 'tui',
			cwd: process.cwd(),
			ui: {
				notify(message: string, type?: string) {
					notifications.push({ message, type });
				},
				setStatus() {},
				setWidget() {},
				getEditorText: () => '',
				setEditorText() {},
				custom: async () => menuChoice,
			},
			sessionManager: {
				getSessionId: () => 'review-end-session',
				getEntries: () => branch,
				getBranch: () => branch,
				getLeafId: () => branch[branch.length - 1]?.id ?? null,
				getLabel: () => undefined,
			},
			isIdle: () => true,
			hasPendingMessages: () => false,
			waitForIdle: async () => {},
			navigateTree: async (targetId: string, options?: unknown) => {
				navigateCalls.push({ targetId, options });
				return { cancelled: false };
			},
		};
		return { ctx, notifications, navigateCalls };
	}

	it('文稿评审活跃分支（含历史 doc-review-session 恢复）：/review-end 走文稿收尾并导航回原处', async () => {
		const { pi, commands } = makeFakePi();
		const appended: Array<{ customType: string; data: unknown }> = [];
		pi.appendEntry = (customType: string, data: unknown) => {
			appended.push({ customType, data });
		};
		reviewExtension(pi);
		const branch = [
			{ id: 'u1', type: 'message', message: { role: 'user', content: 'hi' } },
			{
				id: 'e2',
				type: 'custom',
				customType: 'doc-review-session',
				data: {
					active: true,
					originId: 'u1',
					typeId: 'technical-article',
					path: 'doc.md',
					loop: false,
				},
			},
		];
		const { ctx, notifications, navigateCalls } = makeEndCtx(branch, '仅返回');
		await commands.get('review-end')!.handler('', ctx);
		expect(navigateCalls).toHaveLength(1);
		expect(navigateCalls[0]!.targetId).toBe('u1');
		expect(notifications.some((n) => n.message.includes('已返回原位置'))).toBe(true);
		expect(
			appended.some(
				(e) =>
					e.customType === 'doc-review-session' &&
					(e.data as { active?: boolean }).active === false,
			),
		).toBe(true);
	});

	it('代码类评审活跃时：/review-end 走代码收尾（取消菜单给出 /review-end 重试提示）', async () => {
		const { pi, commands } = makeFakePi();
		reviewExtension(pi);
		const branch = [
			{ id: 'u1', type: 'message', message: { role: 'user', content: 'hi' } },
			{
				id: 'e2',
				type: 'custom',
				customType: 'review-session',
				data: { active: true, originId: 'u1', profileId: 'code-review' },
			},
		];
		const { ctx, notifications, navigateCalls } = makeEndCtx(branch, undefined);
		await commands.get('review-end')!.handler('', ctx);
		expect(navigateCalls).toHaveLength(0);
		expect(
			notifications.some(
				(n) => n.message.includes('已取消') && n.message.includes('/review-end'),
			),
		).toBe(true);
	});

	it('没有任何活跃评审时：提示无需执行 /review-end', async () => {
		const { pi, commands } = makeFakePi();
		reviewExtension(pi);
		const { ctx, notifications } = makeEndCtx([], undefined);
		await commands.get('review-end')!.handler('', ctx);
		expect(
			notifications.some(
				(n) =>
					n.message.includes('当前没有活跃的审查会话') &&
					n.message.includes('/review-end'),
			),
		).toBe(true);
	});
});
