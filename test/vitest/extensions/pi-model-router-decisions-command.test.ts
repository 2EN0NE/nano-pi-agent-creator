/**
 * `/model-router decisions` 命令层接线（ADR-0177 D6 / SPEC-0006 C14、C16）。
 *
 * 纯函数口径在 `pi-model-router-audit.test.ts`；这里锁的是命令本身：
 * 参数校验、`--json` 通道、`--export` 两文件落盘，以及两者**同用**时导出不被跳过。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleDecisions } from '../../../extensions/auto/pi-model-router/upstream/modules/pi/commands/decisions.js';
import { appendDecision } from '../../../extensions/auto/pi-model-router/upstream/router-decisions.js';
import { BIFROST_JSON_PREFIX } from '../../../extensions/auto/pi-model-router/upstream/ui/preview-report.js';

const sandbox = mkdtempSync(join(tmpdir(), 'router-decisions-command-'));
const agentDir = join(sandbox, 'agent');
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousInCwd = process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;

// 非 TUI、无 UI：`uiResult` 走 headless 分支，输出落 console.error，与真实 print 模式同路径。
const ctx = { mode: 'print', hasUI: false } as never;

function captureError(): { lines: string[]; restore: () => void } {
	const lines: string[] = [];
	const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
		lines.push(args.map((arg) => String(arg)).join(' '));
	});
	return { lines, restore: () => spy.mockRestore() };
}

beforeAll(() => {
	mkdirSync(agentDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;

	const ts = new Date().toISOString();
	appendDecision({
		ts,
		kind: 'dispatch',
		decisionId: 'd-cmd-1',
		tier: 'general',
		tierSource: 'regex',
		model: 'fixture/model-a',
		candidatePool: ['fixture/model-a'],
		skipped: [{ model: 'fixture/model-b', reason: 'weighted_score', evidence: '3.0 < 4.0' }],
		classifierCostUsd: 0.002,
		promptTokens: null,
	});
	appendDecision({
		ts,
		kind: 'outcome',
		decisionId: 'd-cmd-1',
		model: 'fixture/model-a',
		outcome: 'success',
		durationMs: 1200,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
		candidatePool: [],
		skipped: [],
		classifierCostUsd: null,
		promptTokens: null,
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(() => {
	rmSync(sandbox, { recursive: true, force: true });
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	if (previousInCwd !== undefined) process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD = previousInCwd;
});

describe('/model-router decisions 命令层', () => {
	it('--json 输出一行可解析的 [bifrost-json]，含 window / dispatches / outcomes 三节', async () => {
		const capture = captureError();
		await handleDecisions(ctx, 'decisions --days 7 --json');
		const marked = capture.lines.filter((line) => line.startsWith(BIFROST_JSON_PREFIX));
		expect(marked).toHaveLength(1);
		const payload = JSON.parse(marked[0]!.slice(BIFROST_JSON_PREFIX.length));
		expect(payload.window).toMatchObject({ days: 7 });
		expect(payload.dispatches.total).toBe(1);
		expect(payload.outcomes.byStatus).toEqual({ success: 1 });
		expect(payload.outcomes.noOutcome).toBe(0);
	});

	it('--export 写出 decisions.csv 与 summary.json，并在文本输出里回报路径', async () => {
		const capture = captureError();
		const out = join(sandbox, 'export-plain');
		await handleDecisions(ctx, `decisions --export ${out}`);
		expect(existsSync(join(out, 'decisions.csv'))).toBe(true);
		expect(existsSync(join(out, 'summary.json'))).toBe(true);
		expect(readFileSync(join(out, 'decisions.csv'), 'utf8')).toContain('d-cmd-1');
		const summary = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
		expect(summary.dispatches.total).toBe(1);
		const text = capture.lines.join('\n');
		expect(text).toContain('已导出：');
		expect(text).toContain(join(out, 'decisions.csv'));
	});

	it('--json 与 --export 同用时两者都生效（导出不被静默跳过）', async () => {
		const capture = captureError();
		const out = join(sandbox, 'export-with-json');
		await handleDecisions(ctx, `decisions --days 7 --json --export ${out}`);
		expect(existsSync(join(out, 'decisions.csv'))).toBe(true);
		expect(existsSync(join(out, 'summary.json'))).toBe(true);
		expect(capture.lines.filter((line) => line.startsWith(BIFROST_JSON_PREFIX))).toHaveLength(
			1,
		);
	});

	it('--days 越界 / 缺值 / 未知参数都返回中文错误，且不写任何导出', async () => {
		const out = join(sandbox, 'export-invalid');
		const cases: Array<[string, string]> = [
			['decisions --days 0', '--days 需要 1–365 的整数'],
			['decisions --days abc', '--days 需要 1–365 的整数'],
			['decisions --days', '--days 需要 1–365 的整数'],
			['decisions --nope', '未知参数：--nope'],
			['decisions --export', '--export 需要一个目标目录'],
		];
		for (const [args, expected] of cases) {
			const capture = captureError();
			await handleDecisions(ctx, args);
			const text = capture.lines.join('\n');
			expect(text, args).toContain(expected);
			expect(text).not.toContain(BIFROST_JSON_PREFIX);
		}
		const capture = captureError();
		await handleDecisions(ctx, `decisions --days 0 --export ${out}`);
		expect(capture.lines.join('\n')).toContain('--days 需要 1–365 的整数');
		expect(existsSync(out)).toBe(false);
	});
});
