/**
 * 祖先段（ADR-0152 D1/D4/D7）：git 根 → cwd，加 `~/.pi/agent`；与 pi 原件去重；不外扩到 `/`。
 */
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
	ancestorDirectories,
	gitRepoRoot,
	scanAncestors,
} from '../../../../extensions/context/project-subpath-context/ancestor';

let root = '';
let userDir = '';

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'subctx-ancestor-')));
	userDir = join(root, 'home-agent');
	await mkdir(userDir, { recursive: true });
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

async function write(path: string, content: string) {
	await mkdir(join(path, '..'), { recursive: true });
	await writeFile(path, content);
}

const scan = (cwd: string, patterns: string[], extra: Record<string, unknown> = {}) =>
	scanAncestors({
		cwd,
		patterns,
		maxFileSizeBytes: 65536,
		userDir,
		...extra,
	});

describe('gitRepoRoot', () => {
	it('找到含 .git 的祖先目录', async () => {
		const repo = join(root, 'r1');
		await mkdir(join(repo, '.git'), { recursive: true });
		await mkdir(join(repo, 'pkg', 'src'), { recursive: true });
		expect(gitRepoRoot(join(repo, 'pkg', 'src'))).toBe(repo);
	});

	it('worktree 的 .git 是文件也算', async () => {
		const worktree = join(root, 'r2');
		await mkdir(worktree, { recursive: true });
		await write(join(worktree, '.git'), 'gitdir: /elsewhere\n');
		expect(gitRepoRoot(worktree)).toBe(worktree);
	});

	it('非 git 目录返回 undefined', async () => {
		const plain = join(root, 'nogit');
		await mkdir(plain, { recursive: true });
		expect(gitRepoRoot(plain)).toBeUndefined();
	});
});

describe('ancestorDirectories', () => {
	it('用户级目录在前，随后仓库根 → cwd（含 cwd 自身）', async () => {
		const repo = join(root, 'r3');
		await mkdir(join(repo, '.git'), { recursive: true });
		await mkdir(join(repo, 'pkg'), { recursive: true });
		expect(ancestorDirectories(join(repo, 'pkg'), userDir)).toEqual([
			userDir,
			repo,
			join(repo, 'pkg'),
		]);
	});

	it('非 git 仓库时只到 cwd，不外扩', async () => {
		const plain = join(root, 'plain');
		await mkdir(plain, { recursive: true });
		expect(ancestorDirectories(plain, userDir)).toEqual([userDir, plain]);
	});
});

describe('scanAncestors', () => {
	it('命中祖先目录的字面量规则，远 → 近排列', async () => {
		const repo = join(root, 'r4');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'README.md'), 'repo readme');
		await write(join(repo, 'pkg', 'README.md'), 'pkg readme');
		await write(join(repo, 'pkg', 'a.ts'), 'x');

		const result = await scan(join(repo, 'pkg'), ['README.md']);
		expect(result.files.map((file) => file.content)).toEqual(['repo readme', 'pkg readme']);
		expect(result.files.every((file) => file.ruleIndex === 0)).toBe(true);
		expect(result.misses).toEqual([]);
	});

	it('与 pi 已加载的文件去重（AGENTS.md 归 pi 原生）', async () => {
		const repo = join(root, 'r5');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'AGENTS.md'), 'native rules');
		const exclude = new Set([join(repo, 'AGENTS.md')]);

		const result = await scan(repo, ['AGENTS.md'], { exclude });
		expect(result.files).toEqual([]);
		expect(result.misses).toEqual([]);
	});

	it('通配符规则相对每个祖先目录展开', async () => {
		const repo = join(root, 'r6');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'docs', 'arch.md'), 'arch');
		await write(join(repo, 'docs', 'adr', '0001.md'), 'adr');
		await write(join(repo, 'a.ts'), 'x');

		const result = await scan(repo, ['docs/**/*.md']);
		expect(result.files.map((file) => file.content).sort()).toEqual(['adr', 'arch']);
	});

	it('一条都没命中的规则进入 misses（带扫描层数）', async () => {
		const repo = join(root, 'r7');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'README.md'), 'readme');

		const result = await scan(repo, ['docs/**/*.md', 'README.md']);
		expect(result.misses).toEqual([{ pattern: 'docs/**/*.md', ruleIndex: 0, scanned: 2 }]);
	});

	it('超大文件进入 stale 映射，不打断其它命中', async () => {
		const repo = join(root, 'r8');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'README.md'), 'ok');
		await write(join(repo, 'BIG.md'), 'x'.repeat(200));

		const result = await scan(repo, ['README.md', 'BIG.md'], { maxFileSizeBytes: 100 });
		expect(result.files.map((file) => file.content)).toEqual(['ok']);
		expect(result.stale.get(join(repo, 'BIG.md'))).toBe('too-large');
	});

	it('默认空规则时不扫出任何文件', async () => {
		const repo = join(root, 'r9');
		await mkdir(join(repo, '.git'), { recursive: true });
		await write(join(repo, 'README.md'), 'readme');
		const result = await scan(repo, []);
		expect(result.files).toEqual([]);
		expect(result.misses).toEqual([]);
	});
});
