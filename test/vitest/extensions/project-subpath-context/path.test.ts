/**
 * 路径边界（ADR-0115 D1）：cwd 之内才处理，符号链接归一后仍然如此。
 */
import { mkdtemp, mkdir, writeFile, symlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	ancestorDirectories,
	isWithin,
	projectPath,
	resolveTarget,
} from '../../../../extensions/context/project-subpath-context/path';

let root = '';
let outside = '';

beforeAll(async () => {
	const base = await mkdtemp(join(tmpdir(), 'subctx-path-'));
	root = await realpath(base);
	outside = await realpath(await mkdtemp(join(tmpdir(), 'subctx-outside-')));
	await mkdir(join(root, 'sub', 'nested'), { recursive: true });
	await writeFile(join(root, 'sub', 'nested', 'a.ts'), 'x');
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
	await rm(outside, { recursive: true, force: true });
});

describe('isWithin', () => {
	it('子路径与自身在内', () => {
		expect(isWithin('/r', '/r/a/b')).toBe(true);
		expect(isWithin('/r', '/r')).toBe(true);
	});

	it('前缀相同但不是子路径', () => {
		expect(isWithin('/r', '/r2/a')).toBe(false);
	});

	it('上级与无关路径在外', () => {
		expect(isWithin('/r/a', '/r')).toBe(false);
		expect(isWithin('/r', '/other')).toBe(false);
	});
});

describe('resolveTarget', () => {
	it('cwd 之内的文件解析成真实路径', async () => {
		const target = await resolveTarget(root, 'sub/nested/a.ts', false);
		expect(target?.root).toBe(root);
		expect(target?.file).toBe(join(root, 'sub', 'nested', 'a.ts'));
	});

	it('cwd 自身被拒绝（那部分归 pi 原生加载）', async () => {
		expect(await resolveTarget(root, '.', false)).toBeUndefined();
		expect(await resolveTarget(root, 'sub/..', false)).toBeUndefined();
	});

	it('上级路径被拒绝', async () => {
		expect(await resolveTarget(root, '../x.ts', false)).toBeUndefined();
		// 绝对路径指到 cwd 之外
		expect(await resolveTarget(root, join(outside, 'x.ts'), false)).toBeUndefined();
	});

	it('符号链接逃出 cwd 被拒绝', async () => {
		await writeFile(join(outside, 'secret.ts'), 'secret');
		await symlink(outside, join(root, 'escape'), 'dir');
		expect(await resolveTarget(root, 'escape/secret.ts', false)).toBeUndefined();
	});

	it('不存在的目标默认报错（read 语义）', async () => {
		await expect(resolveTarget(root, 'nope.ts', false)).rejects.toThrow();
	});

	it('allowMissing 时经最近的已存在祖先解析', async () => {
		const target = await resolveTarget(root, 'sub/not-yet/deep/new.ts', true);
		expect(target?.file).toBe(join(root, 'sub', 'not-yet', 'deep', 'new.ts'));
	});

	it('allowMissing 不得放过悬空符号链接', async () => {
		await symlink(join(outside, 'missing-target'), join(root, 'dangling'), 'file');
		expect(await resolveTarget(root, 'dangling', true)).toBeUndefined();
	});
});

describe('ancestorDirectories', () => {
	it('父 → 子，不含 root', () => {
		expect(ancestorDirectories(root, join(root, 'sub', 'nested', 'a.ts'))).toEqual([
			join(root, 'sub'),
			join(root, 'sub', 'nested'),
		]);
	});

	it('直接位于 root 下的文件没有祖先目录', () => {
		expect(ancestorDirectories(root, join(root, 'a.ts'))).toEqual([]);
	});
});

describe('projectPath', () => {
	it('输出 cwd 相对路径', () => {
		expect(projectPath(root, join(root, 'sub', 'AGENTS.md'))).toBe('sub/AGENTS.md');
	});
});
