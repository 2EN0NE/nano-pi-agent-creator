/**
 * 多规则接线（ADR-0152 D2/D3）：`discover` 接受有序规则列表，同目录多份按规则序返回，
 * 同一文件被多条规则命中时先命中者胜。
 */
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('@earendil-works/pi-coding-agent', () => ({
	loadSkillsFromDir: () => ({ skills: [], diagnostics: [] }),
}));

import { discover } from '../../../../extensions/context/project-subpath-context/discovery';

let root = '';

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'subctx-rules-')));
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

const base = {
	allowMissing: false,
	cached: new Map(),
	trusted: true,
	maxFileSizeBytes: 65536,
};

async function write(path: string, content: string) {
	await mkdir(join(path, '..'), { recursive: true });
	await writeFile(path, content);
}

describe('discover + 规则列表', () => {
	it('同目录多份按规则顺序返回，并带上规则序号', async () => {
		await write(join(root, 'multi', 'AGENTS.md'), 'agents rules');
		await write(join(root, 'multi', 'README.md'), 'readme rules');
		await write(join(root, 'multi', 'a.ts'), 'x');

		const discovery = await discover({
			...base,
			cwd: root,
			input: 'multi/a.ts',
			rules: ['README.md', 'AGENTS.md'],
		});
		expect(discovery?.instructions.map((i) => [i.content, i.ruleIndex])).toEqual([
			['readme rules', 0],
			['agents rules', 1],
		]);
	});

	it('通配符规则命中的文件排在字面量规则之后（规则序优先于路径字典序）', async () => {
		await write(join(root, 'glob', 'AGENTS.md'), 'agents rules');
		await write(join(root, 'glob', 'docs', 'a.md'), 'doc a');
		await write(join(root, 'glob', 'docs', 'b.md'), 'doc b');
		await write(join(root, 'glob', 'a.ts'), 'x');

		const discovery = await discover({
			...base,
			cwd: root,
			input: 'glob/a.ts',
			rules: ['AGENTS.md', 'docs/*.md'],
		});
		expect(discovery?.instructions.map((i) => i.content)).toEqual([
			'agents rules',
			'doc a',
			'doc b',
		]);
	});

	it('同一文件被两条规则命中时只出现一次（先命中者胜）', async () => {
		await write(join(root, 'dedupe', 'AGENTS.md'), 'agents rules');
		await write(join(root, 'dedupe', 'a.ts'), 'x');

		const discovery = await discover({
			...base,
			cwd: root,
			input: 'dedupe/a.ts',
			rules: ['*.md', 'AGENTS.md'],
		});
		expect(discovery?.instructions.map((i) => [i.content, i.ruleIndex])).toEqual([
			['agents rules', 0],
		]);
	});

	it('规则指向 cwd 之外时被拒绝（`..` 规则不生效）', async () => {
		await write(join(root, 'safe', 'a.ts'), 'x');
		const discovery = await discover({
			...base,
			cwd: join(root, 'safe'),
			input: 'a.ts',
			rules: ['../outside.md'],
		});
		// 目标就在 cwd，没有后代目录可扫；关键是不得抛错、不得到任何指令
		expect(discovery?.instructions).toEqual([]);
	});
});
