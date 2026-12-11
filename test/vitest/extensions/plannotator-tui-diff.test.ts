/**
 * plannotator-tui — 差异评审的二进制定位与 argv（纯函数 + 注入式探测，不真的 spawn）。
 *
 * 契约：差异评审（`herdr review`）是 0.11 才有的能力，`--pick` 是 0.11.7 才有的。
 * 所以选择二进制按**能力**（usage 文本）而不是版本号：PATH 上的新版与 Herdr 插件目录里的
 * 旧版可以共存，谁支持就用谁；都不支持时给出的提示必须能照着执行（含两条升级命令）。
 */
import { describe, expect, it } from 'vitest';
import {
	reviewDiffArgs,
	resolveDiffBinary,
	usageSupports,
	type DiffBinaryDeps,
	type ReviewHost,
} from '../../../extensions/tui/plannotator-tui/herdr.js';

/** 0.9.4（Herdr annotate 插件自带）：只有 open / last / terminal。 */
const USAGE_094 = `plannotator_tui: usage:
  plannotator-tui <file.md | folder>
  plannotator-tui herdr open [file.md | folder] [--delivery-to <pane>]
  plannotator-tui herdr last [--newest]
`;

/** 0.11.0：有 `herdr review`，但还没有 `--pick`。 */
const USAGE_011 = `plannotator_tui: usage:
  plannotator-tui review [--staged | --base REF | --commit SHA | PR] [DIR]
  plannotator-tui herdr review [--staged | --base REF | --commit SHA | PR] [--placement P]
                             [--deliver-to <pane>]
`;

/** 0.18.1：`--pick`、`--gate`、`--unstaged` 都有。 */
const USAGE_018 = `plannotator_tui: usage:
  plannotator-tui review [--staged | --unstaged | --base REF | --commit SHA | PR | --pick] [--gate] [DIR]
  plannotator-tui herdr review [--staged | --unstaged | --base REF | --commit SHA | PR | --pick] [--gate]
                             [--placement P] [--deliver-to <pane>]
`;

const PANE = 'w1:p2';

describe('usageSupports', () => {
	it('0.9.4 没有 herdr review：diff 与 pick 都不支持', () => {
		expect(usageSupports(USAGE_094, 'diff')).toBe(false);
		expect(usageSupports(USAGE_094, 'pick')).toBe(false);
	});

	it('0.11.0 有 herdr review 但没有 --pick', () => {
		expect(usageSupports(USAGE_011, 'diff')).toBe(true);
		expect(usageSupports(USAGE_011, 'pick')).toBe(false);
	});

	it('0.18 两者都支持（--pick 出现在 usage 里）', () => {
		expect(usageSupports(USAGE_018, 'diff')).toBe(true);
		expect(usageSupports(USAGE_018, 'pick')).toBe(true);
	});

	it('空/无关文本不误判', () => {
		expect(usageSupports('', 'diff')).toBe(false);
		expect(usageSupports('plannotator-tui review --pick', 'diff')).toBe(false);
	});

	it('按宿主挑子命令族：有 herdr review 不等于有 hc review', () => {
		expect(usageSupports(USAGE_018, 'diff', 'herdr')).toBe(true);
		expect(usageSupports(USAGE_018, 'diff', 'hc')).toBe(false);
		expect(usageSupports(USAGE_018.replace('herdr review', 'hc review'), 'pick', 'hc')).toBe(
			true,
		);
	});
});

const HERDR: ReviewHost = { kind: 'herdr', paneId: PANE, cwd: '/repo' };

describe('reviewDiffArgs（herdr）', () => {
	it('工作区差异（裸 review）', () => {
		expect(reviewDiffArgs(HERDR, { kind: 'worktree' })).toEqual([
			'herdr',
			'review',
			'--deliver-to',
			PANE,
		]);
	});

	it('三种 scope flag', () => {
		expect(reviewDiffArgs(HERDR, { kind: 'staged' })).toContain('--staged');
		expect(reviewDiffArgs(HERDR, { kind: 'unstaged' })).toContain('--unstaged');
		expect(reviewDiffArgs(HERDR, { kind: 'pick' })).toContain('--pick');
	});

	it('base / commit 带值，顺序稳定', () => {
		expect(reviewDiffArgs(HERDR, { kind: 'base', ref: 'dev' })).toEqual([
			'herdr',
			'review',
			'--base',
			'dev',
			'--deliver-to',
			PANE,
		]);
		expect(reviewDiffArgs(HERDR, { kind: 'commit', sha: '1a2b3c4' })).toEqual([
			'herdr',
			'review',
			'--commit',
			'1a2b3c4',
			'--deliver-to',
			PANE,
		]);
	});

	it('herdr app：同 scope，换成 hc review 与 --terminal', () => {
		const hc: ReviewHost = { kind: 'hc', terminalId: 't3', cwd: '/repo' };
		expect(reviewDiffArgs(hc, { kind: 'staged' }, true)).toEqual([
			'hc',
			'review',
			'--staged',
			'--gate',
			'--terminal',
			't3',
		]);
	});

	it('--gate 在 scope 之后、--deliver-to 之前', () => {
		expect(reviewDiffArgs(HERDR, { kind: 'staged' }, true)).toEqual([
			'herdr',
			'review',
			'--staged',
			'--gate',
			'--deliver-to',
			PANE,
		]);
	});
});

/** 构造注入依赖：按路径给 usage，按需给 PATH / 插件目录结果。 */
function deps(options: {
	env?: Record<string, string>;
	usage?: Record<string, string>;
	onPath?: string | null;
	plugin?: { binary: string } | { problem: string };
}): DiffBinaryDeps {
	return {
		env: options.env ?? {},
		exists: () => true,
		pathLookup: () => options.onPath ?? null,
		pluginBinary: () => options.plugin ?? { problem: '没有 annotate 插件' },
		usage: async (binary) => options.usage?.[binary] ?? '',
	};
}

describe('resolveDiffBinary', () => {
	it('PLANNOTATOR_TUI_BIN 支持时直接用，标记来源 env', async () => {
		const result = await resolveDiffBinary(
			'diff',
			deps({ env: { PLANNOTATOR_TUI_BIN: '/opt/tui' }, usage: { '/opt/tui': USAGE_018 } }),
		);
		expect(result).toEqual({ binary: '/opt/tui', source: 'env' });
	});

	it('PLANNOTATOR_TUI_BIN 不支持时点名缺的能力与升级命令', async () => {
		const result = await resolveDiffBinary(
			'diff',
			deps({ env: { PLANNOTATOR_TUI_BIN: '/opt/old' }, usage: { '/opt/old': USAGE_094 } }),
		);
		expect('problem' in result && result.problem).toContain('≥0.11');
		expect('problem' in result && result.problem).toContain('herdr plugin update');
	});

	it('PLANNOTATOR_TUI_BIN 不存在时提示路径', async () => {
		const result = await resolveDiffBinary(
			'diff',
			deps({ env: { PLANNOTATOR_TUI_BIN: '/nope/tui' }, usage: {} }),
		);
		expect('problem' in result && result.problem).toContain('/nope/tui');
	});

	it('PATH 优先于 Herdr 插件目录，但只在支持时', async () => {
		const result = await resolveDiffBinary(
			'diff',
			deps({
				onPath: '/path/tui',
				plugin: { binary: '/plugin/tui' },
				usage: { '/path/tui': USAGE_018, '/plugin/tui': USAGE_094 },
			}),
		);
		expect(result).toEqual({ binary: '/path/tui', source: 'path' });
	});

	it('PATH 上是旧版时回落到 Herdr 插件目录的新版', async () => {
		const result = await resolveDiffBinary(
			'diff',
			deps({
				onPath: '/path/old',
				plugin: { binary: '/plugin/new' },
				usage: { '/path/old': USAGE_094, '/plugin/new': USAGE_018 },
			}),
		);
		expect(result).toEqual({ binary: '/plugin/new', source: 'herdr-plugin' });
	});

	it('都不支持时列出每个候选并给升级命令', async () => {
		const result = await resolveDiffBinary(
			'diff',
			deps({
				onPath: '/path/old',
				plugin: { binary: '/plugin/old' },
				usage: { '/path/old': USAGE_094, '/plugin/old': USAGE_094 },
			}),
		);
		const problem = 'problem' in result ? result.problem : '';
		expect(problem).toContain('/path/old');
		expect(problem).toContain('/plugin/old');
		expect(problem).toContain('cargo install plannotator-tui --force');
	});

	it('pick 需要 0.11.7：0.11.0 的二进制被拒且提示 --pick', async () => {
		const result = await resolveDiffBinary(
			'pick',
			deps({
				onPath: '/path/011',
				plugin: { problem: '无' },
				usage: { '/path/011': USAGE_011 },
			}),
		);
		expect('problem' in result && result.problem).toContain('0.11.7');
	});

	it('没有任何候选时把插件目录的问题带出来', async () => {
		const result = await resolveDiffBinary(
			'diff',
			deps({ plugin: { problem: 'Herdr 的 annotate 插件未安装' } }),
		);
		expect('problem' in result && result.problem).toContain('annotate 插件未安装');
	});

	it('host=hc 时只认 hc review：有 herdr review 的旧二进制被拒并点名 hc', async () => {
		const result = await resolveDiffBinary('diff', {
			...deps({ onPath: '/path/018', usage: { '/path/018': USAGE_018 } }),
			host: 'hc',
		});
		const problem = 'problem' in result ? result.problem : '';
		expect(problem).toContain('/path/018');
		expect(problem).toContain('hc review');
	});
});
