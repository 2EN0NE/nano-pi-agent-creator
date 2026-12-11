/**
 * plannotator-tui 的命令参数与 herdr argv — 纯函数单测。
 *
 * 契约（ticket 01）：`open | last | newest | terminal | <路径>` 行为不变；
 * `send` / `paste` 已随终端批注能力移除，只保留「已移除」提示。
 */
import { describe, expect, it } from 'vitest';
import {
	parseDiffArgument,
	resolveArgument,
} from '../../../extensions/tui/plannotator-tui/index.js';
import {
	reviewArgs,
	reviewDiffArgs,
	type ReviewHost,
} from '../../../extensions/tui/plannotator-tui/herdr.js';

const alwaysExists = (): boolean => true;
const neverExists = (): boolean => false;

const HERDR: ReviewHost = { kind: 'herdr', paneId: 'w1:p2', cwd: '/repo' };
const HC: ReviewHost = { kind: 'hc', terminalId: 't3', cwd: '/repo' };

describe('reviewArgs — herdr TUI', () => {
	it('file 目标用 herdr open 并点名 pane', () => {
		expect(reviewArgs('file', HERDR, '/repo/AGENTS.md')).toEqual({
			args: ['herdr', 'open', '/repo/AGENTS.md', '--deliver-to', 'w1:p2'],
		});
	});

	it('last / newest / terminal 的 argv', () => {
		expect(reviewArgs('last', HERDR, '')).toEqual({
			args: ['herdr', 'last', '--deliver-to', 'w1:p2'],
		});
		expect(reviewArgs('newest', HERDR, '')).toEqual({
			args: ['herdr', 'last', '--newest', '--deliver-to', 'w1:p2'],
		});
		expect(reviewArgs('terminal', HERDR, '')).toEqual({
			args: ['herdr', 'terminal', '--deliver-to', 'w1:p2'],
		});
	});
});

describe('reviewArgs — herdr app（hc）', () => {
	it('换成 hc 子命令族，反馈目标用 --terminal', () => {
		expect(reviewArgs('file', HC, '/repo/a.md')).toEqual({
			args: ['hc', 'open', '/repo/a.md', '--terminal', 't3'],
		});
		expect(reviewArgs('last', HC, '')).toEqual({ args: ['hc', 'last', '--terminal', 't3'] });
		expect(reviewArgs('newest', HC, '')).toEqual({
			args: ['hc', 'last', '--newest', '--terminal', 't3'],
		});
	});

	it('没有 terminal 这一档：给可读原因，不拼必失败的 argv', () => {
		const built = reviewArgs('terminal', HC, '');
		expect('problem' in built).toBe(true);
		expect('problem' in built ? built.problem : '').toContain('hc 只有 open | last | review');
	});
});

describe('resolveArgument', () => {
	const cwd = '/repo';

	it('open 打开当前目录（文件夹模式）', () => {
		expect(resolveArgument('open', cwd, neverExists)).toEqual({
			kind: 'review',
			reviewKind: 'file',
			target: cwd,
		});
	});

	it('评审别名直通', () => {
		for (const alias of ['last', 'newest', 'terminal']) {
			expect(resolveArgument(alias, cwd, neverExists)).toEqual({
				kind: 'review',
				reviewKind: alias,
				target: '',
			});
		}
	});

	it('已移除的终端批注参数单独识别', () => {
		for (const removed of ['send', 'send-archive', 'paste', 'paste-archive']) {
			expect(resolveArgument(removed, cwd, alwaysExists)).toEqual({
				kind: 'removed',
				argument: removed,
			});
		}
	});

	it('存在的相对路径解析成绝对路径', () => {
		expect(resolveArgument('docs/plan.md', cwd, alwaysExists)).toEqual({
			kind: 'review',
			reviewKind: 'file',
			target: '/repo/docs/plan.md',
		});
	});

	it('不存在的路径报未知', () => {
		expect(resolveArgument('nope.md', cwd, neverExists)).toEqual({
			kind: 'unknown',
			argument: 'nope.md',
		});
	});
});

describe('parseDiffArgument', () => {
	it('裸 diff = 工作区差异', () => {
		expect(parseDiffArgument('diff')).toEqual({
			scope: { kind: 'worktree' },
			gate: false,
		});
	});

	it.each([
		['diff staged', 'staged'],
		['diff --staged', 'staged'],
		['diff unstaged', 'unstaged'],
		['diff pick', 'pick'],
	])('%s → scope %s', (argument, kind) => {
		expect(parseDiffArgument(argument)).toEqual({
			scope: { kind },
			gate: false,
		});
	});

	it('base / commit 带值（可带 -- 前缀）', () => {
		expect(parseDiffArgument('diff base dev')).toEqual({
			scope: { kind: 'base', ref: 'dev' },
			gate: false,
		});
		expect(parseDiffArgument('diff --commit 1a2b3c4')).toEqual({
			scope: { kind: 'commit', sha: '1a2b3c4' },
			gate: false,
		});
	});

	it('--gate 可放在任意位置', () => {
		expect(parseDiffArgument('diff --gate staged')).toEqual({
			scope: { kind: 'staged' },
			gate: true,
		});
		expect(parseDiffArgument('diff --base dev --gate')).toEqual({
			scope: { kind: 'base', ref: 'dev' },
			gate: true,
		});
	});

	it('缺值与未知范围返回 null（不静默回落成 worktree）', () => {
		expect(parseDiffArgument('diff base')).toBeNull();
		expect(parseDiffArgument('diff nope')).toBeNull();
		expect(parseDiffArgument('diff base dev extra')).toBeNull();
		expect(parseDiffArgument('not-diff')).toBeNull();
	});
});

describe('resolveArgument — diff', () => {
	const cwd = '/repo';

	it('diff 走 diff 分支，不再当路径解析', () => {
		expect(resolveArgument('diff', cwd, neverExists)).toEqual({
			kind: 'diff',
			scope: { kind: 'worktree' },
			gate: false,
		});
	});

	it('diff pick --gate 透传', () => {
		expect(resolveArgument('diff pick --gate', cwd, neverExists)).toEqual({
			kind: 'diff',
			scope: { kind: 'pick' },
			gate: true,
		});
	});

	it('形态不对的 diff 归为未知参数', () => {
		expect(resolveArgument('diff nope', cwd, neverExists)).toEqual({
			kind: 'unknown',
			argument: 'diff nope',
		});
	});
});

describe('reviewDiffArgs（命令层到 argv 的映射）', () => {
	it('pick 直接开挑选器', () => {
		expect(reviewDiffArgs(HERDR, { kind: 'pick' })).toEqual([
			'herdr',
			'review',
			'--pick',
			'--deliver-to',
			'w1:p2',
		]);
	});
});
