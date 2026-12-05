/**
 * review — 循环策略层（ADR-0146 D4/D10）
 *
 * ## 为什么要有这层
 *
 * 两项策略都被写死过：上限是常量，阻塞等级是 `P0/P1` 硬编码。放进策略层后，有四件事必须被钉住：
 *   ① 合并顺序（项目级 > 用户级 > 默认）——反了会让项目级配了却不生效；
 *   ② 非法值回落默认——上限 `0`、等级空数组都可能让「一轮都不跑」变成静默行为；
 *   ③ 来源按**键**判定——两层文件都放了别的字段时，来源不能冒充「最后应用的那层」；
 *   ④ 只有一条写入路径——面板与命令各写一份就会出现「命令改了、面板显示旧的」。
 *
 * ## 断言口径
 *
 * 用临时 cwd/homeDir 构造真实的两层文件，只断言读出/写出的结果，不 mock pi-config。
 *
 * @see docs/adr/0138-review-loop-report-and-closing.md
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	DEFAULT_BLOCKING_LEVELS,
	DEFAULT_MAX_PASSES,
	MAX_MAX_PASSES,
	MIN_MAX_PASSES,
	parseBlockingLevels,
	parseMaxPasses,
	readLoopPolicy,
	repoRootFor,
	setBlockingLevels,
	setMaxPasses,
} from '../../../extensions/verification/review/config.js';

let root: string;
let home: string;
let cwd: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'review-config-'));
	home = join(root, 'home');
	cwd = join(root, 'repo');
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function writeLayer(scope: 'user' | 'project', loopFixing: Record<string, unknown>): void {
	const dir =
		scope === 'user'
			? join(home, '.pi/agent/extensions-data/review')
			: join(cwd, '.pi/extensions-data/review');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'config.json'), JSON.stringify({ loopFixing }));
}

describe('parseMaxPasses', () => {
	it('接受范围内的整数', () => {
		expect(parseMaxPasses('1')).toEqual({ ok: true, value: 1 });
		expect(parseMaxPasses(' 12 ')).toEqual({ ok: true, value: 12 });
		expect(parseMaxPasses(String(MAX_MAX_PASSES)).ok).toBe(true);
	});

	it('拒绝 0、负数、越界、非整数与空值，并给出可读原因', () => {
		for (const raw of ['0', '-3', String(MAX_MAX_PASSES + 1), '2.5', '', 'abc']) {
			const result = parseMaxPasses(raw);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
		}
	});
});

describe('parseBlockingLevels', () => {
	it('接受逗号/空格/顿号分隔，大小写不敏感，输出按 P0→P3 规范化', () => {
		expect(parseBlockingLevels('P0,P1')).toEqual({ ok: true, value: ['P0', 'P1'] });
		expect(parseBlockingLevels('p1 p0')).toEqual({ ok: true, value: ['P0', 'P1'] });
		expect(parseBlockingLevels('P2、P0')).toEqual({ ok: true, value: ['P0', 'P2'] });
		expect(parseBlockingLevels('P2,P1,P1')).toEqual({ ok: true, value: ['P1', 'P2'] });
	});

	it('拒绝空集与未知档位（空集会让循环第一轮就收尾，是静默失效）', () => {
		for (const raw of ['', '  ', 'P4', 'P0,X']) {
			const result = parseBlockingLevels(raw);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
		}
	});
});

describe('readLoopPolicy — 上限', () => {
	it('两层都没有 → 默认 10 / P0,P1，来源 default', () => {
		expect(readLoopPolicy({ cwd, homeDir: home })).toEqual({
			maxPasses: DEFAULT_MAX_PASSES,
			blockingLevels: [...DEFAULT_BLOCKING_LEVELS],
			maxPassesSource: 'default',
			blockingLevelsSource: 'default',
		});
	});

	it('只有用户级 → 用用户级值', () => {
		writeLayer('user', { maxPasses: 6 });
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.maxPasses).toBe(6);
		expect(policy.maxPassesSource).toBe('user');
	});

	it('项目级覆盖用户级', () => {
		writeLayer('user', { maxPasses: 6 });
		writeLayer('project', { maxPasses: 3 });
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.maxPasses).toBe(3);
		expect(policy.maxPassesSource).toBe('project');
	});

	it('非法值回落默认，且来源不宣称是设置层', () => {
		writeLayer('user', { maxPasses: 0 });
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.maxPasses).toBe(DEFAULT_MAX_PASSES);
		expect(policy.maxPassesSource).toBe('default');
	});
});

describe('readLoopPolicy — 阻塞等级', () => {
	it('配置后生效，来源按该键所在的层判定', () => {
		writeLayer('user', { blockingLevels: ['P2'] });
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.blockingLevels).toEqual(['P2']);
		expect(policy.blockingLevelsSource).toBe('user');
	});

	it('两键来源互不干扰（上限在项目级、等级在用户级）', () => {
		writeLayer('user', { blockingLevels: ['P0', 'P1', 'P2'] });
		writeLayer('project', { maxPasses: 4 });
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.maxPassesSource).toBe('project');
		expect(policy.blockingLevelsSource).toBe('user');
	});

	it('项目级覆盖用户级', () => {
		writeLayer('user', { blockingLevels: ['P0'] });
		writeLayer('project', { blockingLevels: ['P0', 'P1', 'P2'] });
		expect(readLoopPolicy({ cwd, homeDir: home }).blockingLevels).toEqual(['P0', 'P1', 'P2']);
	});

	it('空数组/非字符串项回落到默认并留日志', () => {
		writeLayer('user', { blockingLevels: [] });
		expect(readLoopPolicy({ cwd, homeDir: home }).blockingLevels).toEqual([
			...DEFAULT_BLOCKING_LEVELS,
		]);
		writeLayer('user', { blockingLevels: [1, 2] });
		expect(readLoopPolicy({ cwd, homeDir: home }).blockingLevels).toEqual([
			...DEFAULT_BLOCKING_LEVELS,
		]);
	});

	/**
	 * 回归（审查发现 P1）：`canonicalLevels()` 只做过滤，于是 `["P0","P9"]` 会被悄悄窄化成
	 * `["P0"]`——P1 从此不再阻止收敛，且没有任何日志。ADR-0146 D10 / README 的口径是
	 * 「未知档位一律视为非法，回落默认并留日志」。
	 */
	it('合法+未知混写也整条作废（不悄悄窄化）', () => {
		writeLayer('project', { blockingLevels: ['P0', 'P9'] });
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.blockingLevels).toEqual([...DEFAULT_BLOCKING_LEVELS]);
		expect(policy.blockingLevelsSource).toBe('default');
	});

	it('大小写混写按命令入口同一口径规范化', () => {
		writeLayer('user', { blockingLevels: ['p0', 'P1'] });
		expect(readLoopPolicy({ cwd, homeDir: home }).blockingLevels).toEqual(['P0', 'P1']);
	});

	/**
	 * 回归（审查发现 P2）：非法值回落默认时 `*Source` 是 `default`，但**写盘目标**必须是写坏了的
	 * 那一层——否则面板 Space 写到被遮挡的下层，生效值一点不变（改了却不变）。
	 */
	it('上层写了非法值时，写盘作用域仍指该层（写入后真正生效）', () => {
		writeLayer('project', { maxPasses: 0, blockingLevels: ['P9'] });
		const broken = readLoopPolicy({ cwd, homeDir: home });
		expect(broken.maxPassesSource).toBe('default');
		expect(broken.maxPassesScope).toBe('project');
		expect(broken.blockingLevelsScope).toBe('project');

		expect(setMaxPasses(7, broken.maxPassesScope ?? 'user', { cwd, homeDir: home })).toBe(true);
		expect(
			setBlockingLevels(['P0', 'P2'], broken.blockingLevelsScope ?? 'user', {
				cwd,
				homeDir: home,
			}),
		).toBe(true);
		const fixed = readLoopPolicy({ cwd, homeDir: home });
		expect(fixed.maxPasses).toBe(7);
		expect(fixed.maxPassesSource).toBe('project');
		expect(fixed.blockingLevels).toEqual(['P0', 'P2']);
	});
});

describe('项目级锚点 — 仓库根（worktree 场景）', () => {
	/** 造一个带一次提交的主仓库 + 一个成员 worktree */
	function makeWorktree(): { main: string; worktree: string } {
		const main = join(root, 'main-repo');
		mkdirSync(main, { recursive: true });
		const git = (...args: string[]) =>
			execFileSync(
				'git',
				['-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', ...args],
				{
					cwd: main,
					stdio: 'ignore',
				},
			);
		git('init', '-q', '--initial-branch', 'main');
		writeFileSync(join(main, 'a.txt'), 'a\n');
		git('add', '-A');
		git('commit', '-qm', 'chore: init');
		const worktree = join(root, 'wt');
		git('worktree', 'add', '-q', worktree, '-b', 'feature');
		return { main, worktree };
	}

	it('成员 worktree 里解析到主仓库根（--git-common-dir 的父目录）', () => {
		const { main, worktree } = makeWorktree();
		const resolved = repoRootFor(worktree);
		expect(resolved, 'git worktree 内必须能推出仓库根').toBeTruthy();
		expect(realpathSync(resolved as string)).toBe(realpathSync(main));
	});

	it('主仓库根的项目级配置在成员 worktree 里生效（锚 cwd 会让它静默消失）', () => {
		const { main, worktree } = makeWorktree();
		mkdirSync(join(main, '.pi/extensions-data/review'), { recursive: true });
		writeFileSync(
			join(main, '.pi/extensions-data/review/config.json'),
			JSON.stringify({ loopFixing: { maxPasses: 4 } }),
		);

		// 生产路径没有显式 cwd：`anchorCwd()` 走 process.cwd() → 仓库根。
		const cwdBefore = process.cwd();
		try {
			process.chdir(worktree);
			const policy = readLoopPolicy({ homeDir: home });
			expect(policy.maxPasses).toBe(4);
			expect(policy.maxPassesSource).toBe('project');
		} finally {
			process.chdir(cwdBefore);
		}
	});

	it('非 git 目录回落 cwd（不抛错）', () => {
		expect(repoRootFor(cwd)).toBeUndefined();
	});
});

describe('写入路径', () => {
	it('写上限到用户级后读回一致，且不动另一个键', () => {
		setBlockingLevels(['P0', 'P1', 'P2'], 'user', { cwd, homeDir: home });
		expect(setMaxPasses(7, 'user', { cwd, homeDir: home })).toBe(true);
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.maxPasses).toBe(7);
		expect(policy.blockingLevels).toEqual(['P0', 'P1', 'P2']);
	});

	it('写项目级后覆盖用户级', () => {
		setMaxPasses(7, 'user', { cwd, homeDir: home });
		expect(setMaxPasses(2, 'project', { cwd, homeDir: home })).toBe(true);
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.maxPasses).toBe(2);
		expect(policy.maxPassesSource).toBe('project');
	});

	it('写等级会保留同层的上限值（读-改-写不丢字段）', () => {
		setMaxPasses(6, 'user', { cwd, homeDir: home });
		expect(setBlockingLevels(['P0', 'P1', 'P2', 'P3'], 'user', { cwd, homeDir: home })).toBe(
			true,
		);
		const policy = readLoopPolicy({ cwd, homeDir: home });
		expect(policy.maxPasses).toBe(6);
		expect(policy.blockingLevels).toEqual(['P0', 'P1', 'P2', 'P3']);
	});

	it('非法值不写盘', () => {
		expect(setMaxPasses(MIN_MAX_PASSES - 1, 'user', { cwd, homeDir: home })).toBe(false);
		expect(setBlockingLevels([], 'user', { cwd, homeDir: home })).toBe(false);
		expect(readLoopPolicy({ cwd, homeDir: home }).maxPassesSource).toBe('default');
	});

	/**
	 * 回归（审查发现 P2）：护栏随读-改-写一起搬进了共用的 `writeLoopFixingKey()`，两个 setter
	 * 都经它落盘——所以**两条路径**都必须拒绝写入，只测一条会让另一条静默失去保护。
	 *
	 * 失败模式：`readJsonFile` 对坏 JSON 只留一条 warn 并返回 null，若继续写就等于把整份文件
	 * 覆盖成单个键，同层其它内容（别的插件字段、手写的注释式结构）无声丢失。
	 */
	it('目标层文件损坏时两条写入路径都拒绝写入（不把整份文件覆盖成一个键）', () => {
		const dir = join(home, '.pi/agent/extensions-data/review');
		mkdirSync(dir, { recursive: true });
		const file = join(dir, 'config.json');
		const broken = '{ "loopFixing": ';
		writeFileSync(file, broken);

		expect(setMaxPasses(5, 'user', { cwd, homeDir: home })).toBe(false);
		expect(setBlockingLevels(['P0'], 'user', { cwd, homeDir: home })).toBe(false);
		// 文件原样保留（未被解释成空对象后重写）
		expect(readFileSync(file, 'utf8')).toBe(broken);
	});
});
