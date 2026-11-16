/**
 * 发现（ADR-0115 D1/D3）：只读 cwd 之下的后代 AGENTS.md，边界与跳过原因都要正确。
 */
import { mkdtemp, mkdir, writeFile, realpath, rm, symlink } from 'node:fs/promises';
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
	root = await realpath(await mkdtemp(join(tmpdir(), 'subctx-discovery-')));
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

const base = {
	cwd: '',
	allowMissing: false,
	cached: new Map(),
	trusted: true,
	maxFileSizeBytes: 65536,
};

async function write(path: string, content: string | Buffer) {
	await mkdir(join(path, '..'), { recursive: true });
	await writeFile(path, content);
}

describe('discover', () => {
	it('收集目录链上的 AGENTS.md，父 → 子', async () => {
		await write(join(root, 'app', 'AGENTS.md'), 'app rules');
		await write(join(root, 'app', 'deep', 'AGENTS.md'), 'deep rules');
		await write(join(root, 'app', 'deep', 'a.ts'), 'x');

		const discovery = await discover({ ...base, cwd: root, input: 'app/deep/a.ts' });
		expect(discovery?.instructions.map((i) => i.content)).toEqual(['app rules', 'deep rules']);
		expect(discovery?.directories).toEqual([join(root, 'app'), join(root, 'app', 'deep')]);
	});

	it('跳过 cwd 自身的 AGENTS.md（归 pi 原生）', async () => {
		await write(join(root, 'rooted', 'AGENTS.md'), 'root rules');
		await write(join(root, 'rooted', 'a.ts'), 'x');
		const discovery = await discover({ ...base, cwd: root, input: 'rooted/a.ts' });
		expect(discovery?.instructions.map((i) => i.content)).toEqual(['root rules']);

		// 直接从 cwd 读文件：没有后代目录，因而不产生指令
		await write(join(root, 'top.ts'), 'x');
		const fromTop = await discover({ ...base, cwd: root, input: 'top.ts' });
		expect(fromTop?.instructions).toEqual([]);
	});

	it('cwd 之外的路径不产生任何发现', async () => {
		const outside = await realpath(await mkdtemp(join(tmpdir(), 'subctx-outside-')));
		await write(join(outside, 'AGENTS.md'), 'outside rules');
		await write(join(outside, 'a.ts'), 'x');
		expect(
			await discover({ ...base, cwd: root, input: join(outside, 'a.ts') }),
		).toBeUndefined();
		await rm(outside, { recursive: true, force: true });
	});

	it('CRLF 与 BOM 被归一', async () => {
		await write(
			join(root, 'norm', 'AGENTS.md'),
			Buffer.from('\uFEFFline1\r\nline2\rline3', 'utf8'),
		);
		await write(join(root, 'norm', 'a.ts'), 'x');
		const discovery = await discover({ ...base, cwd: root, input: 'norm/a.ts' });
		expect(discovery?.instructions[0].content).toBe('line1\nline2\nline3');
	});

	it('超大文件被跳过（too-large）', async () => {
		await write(join(root, 'big', 'AGENTS.md'), 'x'.repeat(200));
		await write(join(root, 'big', 'a.ts'), 'x');
		const discovery = await discover({
			...base,
			cwd: root,
			input: 'big/a.ts',
			maxFileSizeBytes: 100,
		});
		expect(discovery?.instructions).toEqual([]);
	});

	it('非 UTF-8 被跳过（invalid-utf8）', async () => {
		await write(join(root, 'bin', 'AGENTS.md'), Buffer.from([0xff, 0xfe, 0x00]));
		await write(join(root, 'bin', 'a.ts'), 'x');
		const discovery = await discover({ ...base, cwd: root, input: 'bin/a.ts' });
		expect(discovery?.instructions).toEqual([]);
	});

	it('AGENTS.md 是目录时被跳过（not-a-file）', async () => {
		await mkdir(join(root, 'dirish', 'AGENTS.md'), { recursive: true });
		await write(join(root, 'dirish', 'a.ts'), 'x');
		const discovery = await discover({ ...base, cwd: root, input: 'dirish/a.ts' });
		expect(discovery?.instructions).toEqual([]);
	});

	it('AGENTS.md 是指向 cwd 之外的符号链接时被拒绝', async () => {
		const outside = await realpath(await mkdtemp(join(tmpdir(), 'subctx-outside-')));
		await write(join(outside, 'AGENTS.md'), 'secret rules');
		await write(join(root, 'linked', 'a.ts'), 'x');
		await symlink(join(outside, 'AGENTS.md'), join(root, 'linked', 'AGENTS.md'));
		const discovery = await discover({ ...base, cwd: root, input: 'linked/a.ts' });
		expect(discovery?.instructions).toEqual([]);
		await rm(outside, { recursive: true, force: true });
	});

	it('mtime+size 命中缓存时复用正文', async () => {
		await write(join(root, 'cached', 'AGENTS.md'), 'cached rules');
		await write(join(root, 'cached', 'a.ts'), 'x');
		const first = await discover({ ...base, cwd: root, input: 'cached/a.ts' });
		const instruction = first!.instructions[0];
		const cached = new Map([[instruction.path, instruction]]);

		const second = await discover({ ...base, cwd: root, input: 'cached/a.ts', cached });
		expect(second?.instructions[0].content).toBe('cached rules');
		expect(second?.instructions[0].mtimeMs).toBe(instruction.mtimeMs);
	});

	it('allowMissing 时可为尚不存在的目标解析目录链', async () => {
		await write(join(root, 'future', 'AGENTS.md'), 'future rules');
		const discovery = await discover({
			...base,
			cwd: root,
			allowMissing: true,
			input: 'future/sub/dir/new.ts',
		});
		expect(discovery?.file).toBe(join(root, 'future', 'sub', 'dir', 'new.ts'));
		expect(discovery?.instructions.map((i) => i.content)).toEqual(['future rules']);
	});

	it('未受信任的项目不加载后代技能，但仍加载上下文文件', async () => {
		await write(join(root, 'trust', 'AGENTS.md'), 'trust rules');
		await write(join(root, 'trust', 'a.ts'), 'x');
		const discovery = await discover({
			...base,
			cwd: root,
			input: 'trust/a.ts',
			trusted: false,
		});
		expect(discovery?.instructions).toHaveLength(1);
		expect(discovery?.skills.size).toBe(0);
	});
});
