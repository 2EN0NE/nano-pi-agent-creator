/**
 * 落空规则可见（ADR-0152 D4）：配了却没命中的规则必须出现在报告里。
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

let root = '';

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'subctx-misses-')));
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

describe('discover 上报落空规则', () => {
	it('一条都没命中的规则进入 misses，命中的不进', async () => {
		await mkdir(join(root, 'miss', 'app'), { recursive: true });
		await writeFile(join(root, 'miss', 'app', 'AGENTS.md'), 'rules');
		await writeFile(join(root, 'miss', 'app', 'a.ts'), 'x');

		const found = await discover({
			cwd: join(root, 'miss'),
			input: 'app/a.ts',
			allowMissing: false,
			cached: new Map(),
			trusted: true,
			maxFileSizeBytes: 65536,
			rules: ['AGENTS.md', 'docs/**/*.md'],
		});
		expect(found?.misses).toEqual([{ pattern: 'docs/**/*.md', ruleIndex: 1, scanned: 1 }]);
	});
});

describe('报告中的落空规则', () => {
	it('按段分组列出，且空注册表也照样报告', () => {
		const text = formatRegistryReport({
			registry: new Registry(),
			sent: new Set(),
			enabled: true,
			misses: {
				ancestor: [{ pattern: 'docs/api/**/*.md', ruleIndex: 0, scanned: 3 }],
				descendant: [{ pattern: 'README.md', ruleIndex: 1, scanned: 2 }],
			},
		});
		expect(text).toContain('落空规则（后代段，配了但从未命中）');
		expect(text).toContain('README.md  扫描 2 个目录');
		expect(text).toContain('落空规则（祖先段，配了但从未命中）');
		expect(text).toContain('docs/api/**/*.md  扫描 3 个目录');
	});
});
