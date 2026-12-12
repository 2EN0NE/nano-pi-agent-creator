/**
 * review — 设置的命令化入口（ADR-0146 D5）
 *
 * ## 为什么要有这层
 *
 * 「改上限」有两个入口（面板与命令）。若两边各自解析与校验，最典型的故障是：
 * 命令接受 `0` 写进配置，面板读出来显示 `0`，循环一轮都不跑——而且不报错。
 * 所以解析必须只有一份，且错误必须带可读原因（用户要在终端里恢复，不是猜）。
 *
 * @see docs/adr/0138-review-loop-report-and-closing.md
 */

import { describe, it, expect } from 'vitest';
import {
	MAX_PASSES_PRESETS,
	REVIEW_COMMANDS,
	nextBlockingLevels,
	nextLoopMode,
	nextMaxPasses,
	parseSettingArgs,
} from '../../../extensions/verification/review/settings.js';

describe('parseSettingArgs', () => {
	it('无参数 → 显示当前策略', () => {
		expect(parseSettingArgs([])).toEqual({ ok: true, action: { kind: 'show' } });
	});

	it('max-passes 缺省写用户级', () => {
		expect(parseSettingArgs(['max-passes', '8'])).toEqual({
			ok: true,
			action: { kind: 'max-passes', value: 8, scope: 'user' },
		});
	});

	it('max-passes 支持 --scope project', () => {
		expect(parseSettingArgs(['max-passes', '3', '--scope', 'project'])).toEqual({
			ok: true,
			action: { kind: 'max-passes', value: 3, scope: 'project' },
		});
	});

	it('blocking-levels 规范化并支持 --scope', () => {
		expect(parseSettingArgs(['blocking-levels', 'P2,P0'])).toEqual({
			ok: true,
			action: { kind: 'blocking-levels', levels: ['P0', 'P2'], scope: 'user' },
		});
		expect(parseSettingArgs(['blocking-levels', 'P0', '--scope', 'project'])).toEqual({
			ok: true,
			action: { kind: 'blocking-levels', levels: ['P0'], scope: 'project' },
		});
	});

	/**
	 * 回归（审查发现 P3）：`parseBlockingLevels()` 的文档说 `P0 P1`（空格分隔）也接受，
	 * 但命令层按空白切 token、只把 `rest[0]` 传进去，于是它实际上把 `P1` 当未知参数拒绝。
	 * 既然文档写了就让它成立：`--scope` 之前的 token 全拼回一个值。
	 */
	it('blocking-levels 接受空格分隔（与 docstring 同一口径）', () => {
		expect(parseSettingArgs(['blocking-levels', 'P0', 'P1'])).toEqual({
			ok: true,
			action: { kind: 'blocking-levels', levels: ['P0', 'P1'], scope: 'user' },
		});
		expect(parseSettingArgs(['blocking-levels', 'p1', 'P0', '--scope', 'project'])).toEqual({
			ok: true,
			action: { kind: 'blocking-levels', levels: ['P0', 'P1'], scope: 'project' },
		});
	});

	it('blocking-levels 的非法输入被拒绝（空集 / 未知档位 / 未知参数）', () => {
		for (const args of [
			['blocking-levels'],
			['blocking-levels', ''],
			['blocking-levels', 'P9'],
			['blocking-levels', 'P0', '--scope=project'],
		]) {
			const result = parseSettingArgs(args);
			expect(result.ok, args.join(' ')).toBe(false);
		}
	});

	it('mode 接受三档，大小写不敏感', () => {
		expect(parseSettingArgs(['mode', 'BRANCH'])).toEqual({
			ok: true,
			action: { kind: 'mode', mode: 'branch' },
		});
	});

	it('非法输入给出可读原因，而不是静默回落', () => {
		const cases: string[][] = [
			['max-passes'],
			['max-passes', '0'],
			['max-passes', 'abc'],
			['max-passes', '5', '--scope', 'global'],
			// `--scope=project` 必须拒绝：静默忽略会把它当成「没指定」写到用户级
			['max-passes', '5', '--scope=project'],
			['max-passes', '5', 'extra'],
			['mode'],
			['mode', 'fast'],
			['instructions'],
			['unknown'],
		];
		for (const args of cases) {
			const result = parseSettingArgs(args);
			expect(result.ok, args.join(' ')).toBe(false);
			if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
		}
	});

	it('instructions 接受多词文本，--clear 为清除', () => {
		expect(parseSettingArgs(['instructions', '重点', '看', '并发'])).toEqual({
			ok: true,
			action: { kind: 'instructions', text: '重点 看 并发' },
		});
		expect(parseSettingArgs(['instructions', '--clear'])).toEqual({
			ok: true,
			action: { kind: 'instructions' },
		});
	});
});

describe('面板切换的下一档', () => {
	it('上限按预设递增，超过最大值回到最小', () => {
		expect(nextMaxPasses(1)).toBe(MAX_PASSES_PRESETS[0]);
		expect(nextMaxPasses(3)).toBe(5);
		expect(nextMaxPasses(12)).toBe(20);
		expect(nextMaxPasses(50)).toBe(MAX_PASSES_PRESETS[0]);
	});

	it('阻塞等级按预设阶梯循环（含「只 P0」与「全收」两端）', () => {
		expect(nextBlockingLevels(['P0'])).toEqual(['P0', 'P1']);
		expect(nextBlockingLevels(['P0', 'P1'])).toEqual(['P0', 'P1', 'P2']);
		expect(nextBlockingLevels(['P0', 'P1', 'P2'])).toEqual(['P0', 'P1', 'P2', 'P3']);
		expect(nextBlockingLevels(['P0', 'P1', 'P2', 'P3'])).toEqual(['P0']);
		// 自定义组合（只用 P2）不会一步跳回最宽
		expect(nextBlockingLevels(['P2'])).toEqual(['P0', 'P1', 'P2']);
	});

	it('模式在三档之间循环：不开 → 分支修复 → 主线修复（ADR-0153 D3）', () => {
		expect(nextLoopMode('off')).toBe('branch');
		expect(nextLoopMode('branch')).toBe('main');
		expect(nextLoopMode('main')).toBe('off');
	});
});

describe('命令声明表', () => {
	it('覆盖全部公开命令，且帮助有内容', () => {
		const names = REVIEW_COMMANDS.map((c) => c.name);
		for (const required of [
			'/review',
			'/end-review',
			'/review setting',
			'/review setting max-passes',
			'/review setting blocking-levels',
			'/review setting mode',
			// D5：「只经面板能改、命令改不了的设置项即为违反」，三个设置项都要有命令
			'/review setting instructions',
		]) {
			expect(names).toContain(required);
		}
		for (const decl of REVIEW_COMMANDS) {
			expect(decl.description.length).toBeGreaterThan(0);
		}
	});

	it('「仅返回」在声明里标注不需要模型（故障时的唯一可用路径）', () => {
		const endReview = REVIEW_COMMANDS.find((c) => c.name === '/end-review');
		expect(endReview?.description).toContain('不需要模型');
	});
});
