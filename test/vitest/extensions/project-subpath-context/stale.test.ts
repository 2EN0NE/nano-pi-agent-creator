/**
 * stale 条目（ADR-0152 D5）：读不出时保留旧正文并标记，文件不存在时才移除。
 */
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('@earendil-works/pi-coding-agent', () => ({
	loadSkillsFromDir: () => ({ skills: [], diagnostics: [] }),
}));

import { formatRegistryReport } from '../../../../extensions/context/project-subpath-context/command';
import { discover } from '../../../../extensions/context/project-subpath-context/discovery';
import { Registry } from '../../../../extensions/context/project-subpath-context/registry';
import type { Discovery } from '../../../../extensions/context/project-subpath-context/registry';

const ROOT = '/proj';

function instruction(directory: string, content = 'rule') {
	return {
		path: `${directory}/AGENTS.md`,
		directory,
		content,
		mtimeMs: 1000,
		size: content.length,
	};
}

function discovery(partial: Partial<Discovery> = {}): Discovery {
	return {
		root: ROOT,
		file: `${ROOT}/a.ts`,
		directories: [],
		instructions: [],
		skills: new Map(),
		...partial,
	};
}

describe('Registry.apply + stale', () => {
	it('读不出时保留旧正文并标 stale', () => {
		const registry = new Registry();
		registry.apply(
			discovery({ directories: ['/proj/app'], instructions: [instruction('/proj/app')] }),
		);

		registry.apply(
			discovery({
				directories: ['/proj/app'],
				instructions: [],
				stale: new Map([['/proj/app/AGENTS.md', 'too-large']]),
			}),
		);

		const kept = registry.instructions.get('/proj/app/AGENTS.md');
		expect(kept?.content).toBe('rule');
		expect(kept?.stale).toBe('too-large');
	});

	it('文件不存在（无 stale 标记）时移除条目', () => {
		const registry = new Registry();
		registry.apply(
			discovery({ directories: ['/proj/app'], instructions: [instruction('/proj/app')] }),
		);
		registry.apply(discovery({ directories: ['/proj/app'] }));
		expect(registry.instructions.size).toBe(0);
	});

	it('恢复可读后 stale 标记消失', () => {
		const registry = new Registry();
		registry.apply(
			discovery({ directories: ['/proj/app'], instructions: [instruction('/proj/app')] }),
		);
		registry.apply(
			discovery({
				directories: ['/proj/app'],
				stale: new Map([['/proj/app/AGENTS.md', 'invalid-utf8']]),
			}),
		);
		registry.apply(
			discovery({
				directories: ['/proj/app'],
				instructions: [{ ...instruction('/proj/app'), size: 5, mtimeMs: 2000 }],
			}),
		);
		const restored = registry.instructions.get('/proj/app/AGENTS.md');
		expect(restored?.stale).toBeUndefined();
		expect(restored?.mtimeMs).toBe(2000);
	});

	it('首次读取就失败时不产生幽灵条目', () => {
		const registry = new Registry();
		registry.apply(
			discovery({
				directories: ['/proj/app'],
				stale: new Map([['/proj/app/AGENTS.md', 'too-large']]),
			}),
		);
		expect(registry.instructions.size).toBe(0);
	});
});

describe('报告中的 stale 标记', () => {
	it('未发出且 stale 的行同时显示两个状态', () => {
		const registry = new Registry();
		registry.apply(discovery({ directories: [ROOT], instructions: [instruction(ROOT)] }));
		registry.instructions.set(`${ROOT}/AGENTS.md`, {
			...registry.instructions.get(`${ROOT}/AGENTS.md`)!,
			stale: 'too-large',
		});
		const text = formatRegistryReport({ registry, sent: new Set(), enabled: true });
		expect(text).toContain('AGENTS.md');
		expect(text).toContain('stale [too-large]');
	});
});

describe('discover 上报 stale', () => {
	let root = '';
	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'subctx-stale-')));
	});
	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it('超大文件进入 stale 映射而不是静默消失', async () => {
		await mkdir(join(root, 'big'), { recursive: true });
		await writeFile(join(root, 'big', 'AGENTS.md'), 'x'.repeat(200));
		await writeFile(join(root, 'big', 'a.ts'), 'x');

		const found = await discover({
			cwd: root,
			input: 'big/a.ts',
			allowMissing: false,
			cached: new Map(),
			trusted: true,
			maxFileSizeBytes: 100,
		});
		expect(found?.instructions).toEqual([]);
		expect(found?.stale?.get(join(root, 'big', 'AGENTS.md'))).toBe('too-large');
	});

	it('文件不存在时不上报 stale（无从保留旧正文）', async () => {
		await mkdir(join(root, 'empty'), { recursive: true });
		await writeFile(join(root, 'empty', 'a.ts'), 'x');
		const found = await discover({
			cwd: root,
			input: 'empty/a.ts',
			allowMissing: false,
			cached: new Map(),
			trusted: true,
			maxFileSizeBytes: 65536,
		});
		expect(found?.stale?.size ?? 0).toBe(0);
	});
});
