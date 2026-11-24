/**
 * `toolResults` 模式（with-recovery | none）— smart-context 工具结果压缩粒度
 *
 * 背景：工具结果折叠曾经是无指针的有损替换（bash/grep 原文永久丢失，重跑命令
 * 也未必拿回同一份输出）。默认档 `with-recovery` 现在一律登记原文 + 附
 * `recover_context("id")`；需要「工具输出保持逐字原文」的用户可把 `toolResults`
 * 设为 `none`（消息级压缩不受影响 —— 开关粒度必须比总开关细）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { loggerMock } = vi.hoisted(() => ({
	loggerMock: {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		trace: vi.fn(),
	},
}));

vi.mock('@zenone/pi-logger', () => ({ createLogger: () => loggerMock }));

import smartContextExtension from '../../../extensions/context/smart-context/src/index.js';
import {
	clearCache,
	resolveToolResultsMode,
} from '../../../extensions/context/smart-context/src/config.js';

// 压缩是独立子能力（默认关）：本文件测的是压缩管线本身，显式打开
process.env.SMART_CONTEXT_COMPRESSION = '1';

/**
 * 造一个带项目级配置的临时 cwd。
 * 配置路径见 @zenone/pi-config：`<cwd>/.pi/extensions-data/smart-context/config.json`
 */
function tempCwd(config?: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), 'sc-toolresults-'));
	const cfgDir = join(dir, '.pi', 'extensions-data', 'smart-context');
	mkdirSync(cfgDir, { recursive: true });
	if (config) writeFileSync(join(cfgDir, 'config.json'), JSON.stringify(config));
	clearCache();
	return dir;
}

function makeHarness() {
	const handlers: Record<string, (event: any, ctx: any) => Promise<unknown> | unknown> = {};
	const pi = {
		on: (name: string, fn: any) => {
			handlers[name] = fn;
		},
		registerTool: () => {},
		registerCommand: () => {},
		getCommands: () => [],
		setModel: async () => {},
	} as any;
	smartContextExtension(pi);
	return handlers;
}

function ctxFor(cwd: string) {
	return {
		cwd,
		ui: { notify: () => {}, setWorkingMessage: () => {} },
		getModel: () => ({ contextWindow: 1_000_000 }),
		getContextUsage: () => ({ tokens: 0 }),
		sessionManager: { getEntries: () => [], getSessionId: () => 's1' },
		modelRegistry: { find: () => undefined, getAll: () => [] },
	} as any;
}

function noisy(): string {
	return `${Array.from({ length: 120 }, (_, i) => `same line ${i % 3}`).join('\n')}\n`;
}

let dirs: string[] = [];

beforeEach(() => {
	dirs = [];
	loggerMock.warn.mockClear();
});

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

function makeCwd(config?: Record<string, unknown>): string {
	const dir = tempCwd(config);
	dirs.push(dir);
	return dir;
}

describe('resolveToolResultsMode', () => {
	it('默认 with-recovery', () => {
		expect(resolveToolResultsMode(makeCwd())).toBe('with-recovery');
	});

	it('显式 none 生效', () => {
		expect(resolveToolResultsMode(makeCwd({ toolResults: 'none' }))).toBe('none');
	});

	it('非法值回落到 with-recovery（fail-safe 方向是可恢复）并留 warn', () => {
		const cwd = makeCwd({ toolResults: 'lossy' });
		expect(resolveToolResultsMode(cwd)).toBe('with-recovery');
		expect(loggerMock.warn).toHaveBeenCalled();
		expect(String(loggerMock.warn.mock.calls[0][0])).toContain('toolResults');
	});
});

describe('tool_result 钩子', () => {
	it('with-recovery（默认）：折叠但带可用指针', async () => {
		const cwd = makeCwd();
		const handlers = makeHarness();
		await handlers['session_start']({}, ctxFor(cwd));

		const out = (await handlers['tool_result'](
			{ toolName: 'bash', content: [{ type: 'text', text: noisy() }] },
			ctxFor(cwd),
		)) as any;

		expect(out, '默认档应折叠').toBeDefined();
		expect(String(out.content[0].text)).toContain('recover_context("');
	});

	it('none：工具结果保持逐字原文（不折叠、不返回修改）', async () => {
		const cwd = makeCwd({ toolResults: 'none' });
		const handlers = makeHarness();
		await handlers['session_start']({}, ctxFor(cwd));

		const out = await handlers['tool_result'](
			{ toolName: 'bash', content: [{ type: 'text', text: noisy() }] },
			ctxFor(cwd),
		);

		expect(out).toBeUndefined();
	});

	it('none：既有上下文里的历史工具消息也不被折叠', async () => {
		const cwd = makeCwd({ toolResults: 'none' });
		const handlers = makeHarness();
		await handlers['session_start']({}, ctxFor(cwd));

		const toolMsg = {
			role: 'toolResult',
			content: [{ type: 'text', text: noisy() }],
		};
		const msgs: any[] = [
			{ role: 'user', content: 'q0' },
			{ role: 'assistant', content: 'a0' },
			toolMsg,
		];
		for (let i = 1; i < 5; i++) {
			msgs.push({ role: 'user', content: `q${i}` }, { role: 'assistant', content: `a${i}` });
		}

		const out = (await handlers['context']({ messages: msgs }, ctxFor(cwd))) as any;
		expect(out.messages[2].content[0].text).toBe(noisy());
	});
});
