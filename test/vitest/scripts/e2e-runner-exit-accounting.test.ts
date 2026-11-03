/**
 * run-e2e.sh 的「模块级失败必须可见」不变量
 *
 * 背景（审查实测的假绿）：`test_it` 的 `|` 守卫、`preset-ancestor-guard.sh` 的沙箱根守卫
 * 都在 **source 期 `exit 1`**，而调用点用 `|| true` 中和了退出码；`aggregate_results`
 * 只统计 `.results` / `.cases` 里已有的记录——模块在跑任何用例前就死掉时两者都为空，
 * 于是它在汇总里**完全消失**，`RUNNER_EXIT=0`：
 *
 * ```
 * test_it: 用例名不得包含 '|' ...
 * ─── Aggregating results ───
 *   Total: 0 cases (0 pass, 0 fail, 0 review, 0 skip)
 * RUNNER_EXIT=0
 * ```
 *
 * 修法：调用点用 `|| rc=$?` 取码，非零（且非 124 超时）调 `record_module_failure`
 * 留痕；聚合阶段据此计 FAIL。本门禁守住回退：任何执行模块的行都不许再用 `|| true`
 * 吞掉退出码，且 `record_module_failure` 必须同时被串行与池化两条路径调用。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('../../e2e/scripts/run-e2e.sh', import.meta.url));
const LINES = readFileSync(RUNNER, 'utf8').split('\n');

describe('run-e2e.sh 模块级失败对账', () => {
	it('执行模块的行不得用 `|| true` 吞掉退出码（会把整块用例吞成假绿）', () => {
		const offenders = LINES.map((line, i) => ({ line: line.trim(), no: i + 1 })).filter(
			({ line }) => /run_(test|exp)_file\b/.test(line) && /\|\|\s*true/.test(line),
		);
		expect(
			offenders.map((o) => `${o.no}: ${o.line}`),
			'改为 `|| rc=$?` 并在非零（≠124）时调 record_module_failure',
		).toEqual([]);
	});

	it('record_module_failure 被定义且两条执行路径（串行 / 池化）都调用', () => {
		const text = LINES.join('\n');
		expect(text).toMatch(/^record_module_failure\(\)/m);
		// 串行：_dispatch 里对 run_with_timeout 的返回码对账
		expect(text).toMatch(/record_module_failure "\$task_type" "\$task_name"/);
		// 池化：reap_worker 里对 worker 退出码对账
		expect(text).toMatch(/record_module_failure "\$\{wname%%\/\*\}"/);
		expect(text).toMatch(/reap_worker\(\)/);
	});

	it('聚合阶段确实消费了 .module-failures（否则留痕也只是死文件）', () => {
		expect(LINES.join('\n')).toMatch(/\.module-failures/);
		const agg = LINES.join('\n');
		const useIndex = agg.indexOf('兜底 3');
		expect(useIndex, 'aggregate_results 里应有对模块非零退出的兜底说明').toBeGreaterThan(0);
	});
});
