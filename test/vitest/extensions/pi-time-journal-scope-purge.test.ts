/**
 * 项目级导出与清理（票 07）
 *
 * 覆盖：落点锚 repoRoot（不是 cwd）、gitIgnored 探测三态、purge 的日期边界、
 * 命令参数解析（含非法输入的显式报错）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { purgeRaw } from '../../../extensions/observability/pi-time-journal/raw/purge.js';
import {
	defaultExportsRoot,
	isGitIgnored,
} from '../../../extensions/observability/pi-time-journal/export/runner.js';
import { parsePurgeArgs } from '../../../extensions/observability/pi-time-journal/index.js';

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-purge-'));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function seedShards(days: string[]): void {
	const rawDir = path.join(root, 'raw');
	fs.mkdirSync(rawDir, { recursive: true });
	for (const day of days) {
		fs.writeFileSync(path.join(rawDir, `${day}.events-pi-test.jsonl`), '{"t":"prompt"}\n');
	}
	fs.writeFileSync(path.join(rawDir, 'notes.txt'), 'keep me');
}

describe('purgeRaw', () => {
	it('--before 只删严格更早的分片，保留当日与其它文件', () => {
		seedShards(['2026-11-10', '2026-11-11', '2026-11-12']);
		const result = purgeRaw(root, { before: '2026-11-12' });
		expect(result.removed.sort()).toEqual([
			'2026-11-10.events-pi-test.jsonl',
			'2026-11-11.events-pi-test.jsonl',
		]);
		const left = fs.readdirSync(path.join(root, 'raw')).sort();
		expect(left).toEqual(['2026-11-12.events-pi-test.jsonl', 'notes.txt']);
	});

	it('--all 清空所有分片但不动非分片文件', () => {
		seedShards(['2026-11-10', '2026-11-12']);
		const result = purgeRaw(root, { all: true });
		expect(result.removed).toHaveLength(2);
		expect(fs.readdirSync(path.join(root, 'raw'))).toEqual(['notes.txt']);
	});

	it('目录不存在时安全返回', () => {
		expect(purgeRaw(path.join(root, 'missing'), { all: true })).toEqual({
			removed: [],
			kept: 0,
		});
	});
});

describe('parsePurgeArgs', () => {
	it('接受 --all 与 --before 的两种写法', () => {
		expect(parsePurgeArgs(['--all'])).toEqual({ before: undefined, all: true });
		expect(parsePurgeArgs(['--before', '2026-11-01'])).toEqual({
			before: '2026-11-01',
			all: false,
		});
		expect(parsePurgeArgs(['--before=2026-11-01'])).toEqual({
			before: '2026-11-01',
			all: false,
		});
	});

	it('非法日期与空参数都显式报错（不静默删）', () => {
		expect(() => parsePurgeArgs(['--before', '11/01/2026'])).toThrow(/YYYY-MM-DD/);
		expect(() => parsePurgeArgs([])).toThrow(/--before|--all/);
	});
});

describe('导出落点', () => {
	it('全局落用户级；项目落 repoRoot 的 .pi（不是 cwd 的 .pi）', () => {
		const globalRoot = defaultExportsRoot({ kind: 'global', root: '/somewhere' });
		expect(globalRoot).toMatch(/\.pi\/agent\/extensions-data\/pi-time-journal\/exports$/);
		expect(globalRoot).not.toContain('/somewhere');

		const projectRoot = defaultExportsRoot({ kind: 'project', root: '/repo' });
		expect(projectRoot).toBe('/repo/.pi/extensions-data/pi-time-journal/exports');
	});
});

describe('isGitIgnored', () => {
	it('非 git 目录 → undefined（不判断、不报警）', () => {
		expect(isGitIgnored(path.join(root, '.pi'), root)).toBeUndefined();
	});

	it('被忽略 → true；未被忽略 → false', () => {
		const repo = path.join(root, 'repo');
		fs.mkdirSync(path.join(repo, '.pi'), { recursive: true });
		execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
		fs.writeFileSync(path.join(repo, '.gitignore'), '.pi/\n');

		expect(isGitIgnored(path.join(repo, '.pi'), repo)).toBe(true);

		const repo2 = path.join(root, 'repo2');
		fs.mkdirSync(repo2, { recursive: true });
		execFileSync('git', ['init', '-q', repo2], { stdio: 'ignore' });
		expect(isGitIgnored(path.join(repo2, '.pi'), repo2)).toBe(false);
	});
});
