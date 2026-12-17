/**
 * session-analytics 成本统计 — 口径对齐内置 footer
 *
 * 历史问题：解析只认 `type === 'message'`，把 `usage`（缓存保温）、`compaction`、
 * `branch_summary` 三类计费条目的成本全部漏掉 —— 任何压缩过的会话都会被低估。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	parseSessionFile,
	implausibleCostReason,
} from '../../../extensions/observability/session-analytics/index.ts';
import {
	aggregateSessions,
	BreakdownComponent,
} from '../../../extensions/observability/session-analytics/index.ts';

function u(opts: { input?: number; output?: number; cacheRead?: number; total?: number } = {}) {
	return {
		input: opts.input ?? 0,
		output: opts.output ?? 0,
		cacheRead: opts.cacheRead ?? 0,
		cacheWrite: 0,
		totalTokens: (opts.input ?? 0) + (opts.output ?? 0) + (opts.cacheRead ?? 0),
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: opts.total ?? 0,
		},
	};
}

const TS = '2026-01-01T00:00:00.000Z';

/** 会话文件命名必须匹配 `YYYY-MM-DDTHH-mm-ss-SSSZ_...`，否则拿不到 startedAt */
const FILE_NAME = '2026-01-01T00-00-00-000Z_e2e-analytics.jsonl';

function writeSession(lines: unknown[]): { dir: string; file: string } {
	const dir = mkdtempSync(join(tmpdir(), 'session-analytics-'));
	const file = join(dir, FILE_NAME);
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
	return { dir, file };
}

describe('session-analytics — 非 message 条目的计费', () => {
	it('usage / compaction / branch_summary 的成本与 token 都计入', async () => {
		const { dir, file } = writeSession([
			{ type: 'session', id: 's', timestamp: TS, cwd: '/tmp/proj' },
			{
				type: 'message',
				id: 'a1',
				parentId: null,
				timestamp: TS,
				provider: 'anthropic',
				model: 'claude-sonnet',
				message: {
					role: 'assistant',
					content: [],
					provider: 'anthropic',
					model: 'claude-sonnet',
					usage: u({ input: 100, output: 50, total: 0.01 }),
				},
			},
			{
				type: 'usage',
				id: 'u1',
				parentId: 'a1',
				timestamp: TS,
				kind: 'cache_warm',
				provider: 'anthropic',
				model: 'claude-sonnet',
				usage: u({ cacheRead: 5000, total: 0.02 }),
			},
			{
				type: 'compaction',
				id: 'c1',
				parentId: 'u1',
				timestamp: TS,
				summary: 's',
				usage: u({ input: 400, total: 0.03 }),
			},
			{
				type: 'branch_summary',
				id: 'b1',
				parentId: 'c1',
				timestamp: TS,
				summary: 's',
				usage: u({ input: 200, total: 0.04 }),
			},
		]);

		try {
			const parsed = await parseSessionFile(file);
			expect(parsed).not.toBeNull();

			// 四类来源合计 —— 旧实现只有 0.01
			expect(parsed!.totalCost).toBeCloseTo(0.1);
			expect(parsed!.costByModel.get('anthropic/claude-sonnet')).toBeCloseTo(0.03);
			expect(parsed!.costByModel.get('Tools/summaries')).toBeCloseTo(0.07);

			// 非 message 条目不计入对话消息数
			expect(parsed!.messages).toBe(1);
			expect(parsed!.messagesByModel.get('anthropic/claude-sonnet')).toBe(1);

			// token 也要一并计入（否则"缓存保温"这类大 cacheRead 完全隐形）
			const tokensFromUsage = parsed!.tokensByModel.get('anthropic/claude-sonnet') ?? 0;
			expect(tokensFromUsage).toBeGreaterThanOrEqual(5000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('缓存单统计等于各模型桶之和（同一份账不得对不上）', async () => {
		const { dir, file } = writeSession([
			{ type: 'session', id: 's', timestamp: TS, cwd: '/tmp/proj' },
			{
				type: 'message',
				id: 'a1',
				parentId: null,
				timestamp: TS,
				provider: 'openai',
				model: 'gpt-4o',
				message: {
					role: 'assistant',
					content: [],
					provider: 'openai',
					model: 'gpt-4o',
					usage: u({ input: 10, total: 0.05 }),
				},
			},
			{
				type: 'compaction',
				id: 'c1',
				parentId: 'a1',
				timestamp: TS,
				summary: 's',
				usage: u({ input: 10, total: 0.05 }),
			},
		]);

		try {
			const parsed = await parseSessionFile(file);
			const bucketSum = [...parsed!.costByModel.values()].reduce((a, b) => a + b, 0);
			expect(bucketSum).toBeCloseTo(parsed!.totalCost);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('faux（mock）模型的 compaction / branch_summary 不计入（与 message/usage 同口径）', async () => {
		const { dir, file } = writeSession([
			{ type: 'session', id: 's', timestamp: TS, cwd: '/tmp/proj' },
			{
				type: 'message',
				id: 'a1',
				parentId: null,
				timestamp: TS,
				provider: 'anthropic',
				model: 'claude-sonnet',
				message: {
					role: 'assistant',
					content: [],
					provider: 'anthropic',
					model: 'claude-sonnet',
					usage: u({ input: 10, total: 0.01 }),
				},
			},
			{
				type: 'message',
				id: 'a2',
				parentId: 'a1',
				timestamp: TS,
				provider: 'faux',
				model: 'faux-1',
				message: {
					role: 'assistant',
					content: [],
					provider: 'faux',
					model: 'faux-1',
					usage: u({ input: 999, total: 9 }),
				},
			},
			{
				type: 'compaction',
				id: 'c1',
				parentId: 'a2',
				timestamp: TS,
				summary: 's',
				usage: u({ input: 888, total: 8 }),
			},
		]);

		try {
			const parsed = await parseSessionFile(file);
			expect(parsed).not.toBeNull();
			// 只剩真实模型那一条的 0.01；faux 的 message 与 compaction 都被过滤
			expect(parsed!.totalCost).toBeCloseTo(0.01);
			expect(parsed!.costByModel.has('Tools/summaries')).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * 脏数据防御 —— 2026-12-10 有一条真实会话的 usage.cost 被写成
 * `{input:111, output:222, cacheRead:333, total:999999}`（隐含 $40,638,801/Mtok），
 * 单条就把 30 天成本从 $337 拉到 $1,000,336。
 *
 * 判据只看「成本与 token 是否自洽」：隐含单价 > $1000/Mtok（或 0 token 且成本 > $100）
 * 就拒掉。全库 216,403 条带成本记录里最高合法隐含单价约 $47/Mtok，$1000 留足空间。
 */
describe('session-analytics — 不合理成本的防御', () => {
	it('implausibleCostReason：正常值放行，数量级脏数据被拒', () => {
		// 真实记录的量级（$47/Mtok 是全库最高合法值）
		expect(implausibleCostReason(0.123, 2605)).toBeNull();
		expect(implausibleCostReason(0.000159456, 24607)).toBeNull();
		// 0.000159456 / 24607 * 1e6 ≈ $0.0065/Mtok
		expect(implausibleCostReason(0, 1000)).toBeNull();
		// 脏数据：999999 / 24607 * 1e6 ≈ $40,638,801/Mtok
		expect(implausibleCostReason(999999, 24607)).toMatch(/Mtok/);
		// 边界：刚好在阈值上下
		expect(implausibleCostReason(1000, 1e6)).toBeNull(); // $1000/Mtok
		expect(implausibleCostReason(1001, 1e6)).toMatch(/Mtok/);
		// 0 token 时走绝对上限
		expect(implausibleCostReason(50, 0)).toBeNull();
		expect(implausibleCostReason(101, 0)).toMatch(/0 tokens/);
	});

	it('message 与 usage 条目里的脏成本都不计入汇总，正常条目照计', async () => {
		const { dir, file } = writeSession([
			{ type: 'session', id: 's', timestamp: TS, cwd: '/tmp/proj' },
			{
				type: 'message',
				id: 'good',
				parentId: null,
				timestamp: TS,
				provider: 'anthropic',
				model: 'claude-sonnet',
				message: {
					role: 'assistant',
					content: [],
					provider: 'anthropic',
					model: 'claude-sonnet',
					usage: u({ input: 1000, output: 500, total: 0.02 }),
				},
			},
			{
				// 与 2026-12-10 脏会话同形：token 正常，成本被写成 999999
				type: 'message',
				id: 'dirty',
				parentId: 'good',
				timestamp: TS,
				provider: 'cli-proxy-api',
				model: 'deepseek-v4.1-flash',
				message: {
					role: 'assistant',
					content: [],
					provider: 'cli-proxy-api',
					model: 'deepseek-v4.1-flash',
					usage: u({ input: 28, output: 3, cacheRead: 24576, total: 999999 }),
				},
			},
			{
				type: 'usage',
				id: 'dirty-usage',
				parentId: 'dirty',
				timestamp: TS,
				kind: 'cache_warm',
				provider: 'cli-proxy-api',
				model: 'deepseek-v4.1-flash',
				usage: u({ cacheRead: 5000, total: 888888 }),
			},
		]);

		try {
			const parsed = await parseSessionFile(file);
			expect(parsed).not.toBeNull();
			// 只有 good 那条的 0.02 计入；两条脏成本都被拒
			expect(parsed!.totalCost).toBeCloseTo(0.02);
			expect(parsed!.costByModel.get('cli-proxy-api/deepseek-v4.1-flash')).toBeUndefined();
			// token 与消息数不受影响（只是成本被拒，不是整条丢弃）
			expect(parsed!.messages).toBe(2);
			expect(parsed!.tokensByModel.get('cli-proxy-api/deepseek-v4.1-flash')).toBe(
				24607 + 5000,
			);
			expect(parsed!.costRejected).toBe(2);
			expect(parsed!.costRejectedMax).toBe(999999);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('面板 status 明示被忽略的成本并给出会话 id', async () => {
		const SESSION_ID = '01a2605e-b4f8-7799-95a1-0a049059932c';
		const dir = mkdtempSync(join(tmpdir(), 'session-analytics-'));
		// 文件名时间戳决定 startedAt，必须落在聚合窗口内
		const file = join(dir, `2026-11-02T00-00-00-000Z_${SESSION_ID}.jsonl`);
		writeFileSync(
			file,
			[
				{
					type: 'session',
					id: SESSION_ID,
					timestamp: '2026-11-02T00:00:00.000Z',
					cwd: '/tmp/proj',
				},
				{
					type: 'message',
					id: 'dirty',
					parentId: null,
					timestamp: '2026-11-02T00:00:00.000Z',
					provider: 'cli-proxy-api',
					model: 'deepseek-v4.1-flash',
					message: {
						role: 'assistant',
						content: [],
						provider: 'cli-proxy-api',
						model: 'deepseek-v4.1-flash',
						usage: u({ input: 28, output: 3, cacheRead: 24576, total: 999999 }),
					},
				},
			]
				.map((l) => JSON.stringify(l))
				.join('\n') + '\n',
			'utf8',
		);

		try {
			const parsed = await parseSessionFile(file);
			expect(parsed!.sessionId).toBe(SESSION_ID);

			const now = new Date(2026, 10, 3, 12, 0, 0);
			const data = aggregateSessions([parsed!], now, { filesScanned: 1, sessionsParsed: 1 });
			const range30 = data.ranges.get(30)!;
			expect(range30.costRejected).toBe(1);
			expect(range30.costRejectedSessions.get(SESSION_ID)).toBe(999999);

			const component = new BreakdownComponent(
				data,
				{ requestRender: () => {} } as never,
				() => {},
			);
			const plain = component
				.render(160)
				.map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''))
				.join('\n');
			expect(plain).toContain('已忽略 1 条不合理的成本记录');
			expect(plain).toContain(SESSION_ID);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
