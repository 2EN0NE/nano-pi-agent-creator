/**
 * session-analytics — 既有 4 个视图的回归锁
 *
 * 票 01 要求「既有 model/cwd/dow/tod 视图的渲染输出与改动前一致」。本文件用两层钉住：
 *
 * 1. **数据层**：手算期望值断言既有聚合口径（sessions / messages / tokens / cost / 各分面）
 *    没有被新增的 tool/skill 字段扰动；
 * 2. **渲染层**：每步显式断言「哪个视图、哪个口径被选中」，再对去色后的完整输出取 snapshot。
 *    只看 snapshot 不够 —— 去 ANSI 会把选中态的粗体标记一起剥掉，视图没切也能「看起来一样」。
 *
 * 为什么不直接跟改动前的代码逐字比对：改动前的 `BreakdownComponent` 与 `buildRangeAgg`
 * 都未导出，无法在测试里实例化旧实现。数据层断言 + 显式选中断言 + 快照锁是可跑起来的等价保证。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { visibleWidth } from '@earendil-works/pi-tui';
import { stripAnsi } from '../../../src/tui-testing/index.js';
import { selectedLabels } from '../helpers/session-analytics.ts';

import {
	aggregateSessions,
	BreakdownComponent,
	parseSessionFile,
} from '../../../extensions/observability/session-analytics/index.ts';

/**
 * 时刻用**本地分量**构造，不用 UTC 字面量：渲染走本地时间（`getHours()` / 本地日键），
 * 锚在 UTC 12:00 会让时段桶随 runner 时区漂移（+08 = 傍晚、UTC = 下午、+14 = 次日），
 * 造成「作者机器绿、CI(UTC) 红」的假失败。本地 12:00 在任何时区都落在同一时段桶。
 */
const NOW = new Date(2026, 10, 3, 12, 0, 0);

/**
 * `aggregateSessions` 要求的 `scanStats` 描述的是扫描阶段的事实。这些用例直接构造
 * `ParsedSession`、不经过文件扫描，因此如实按「输入条数 = 扫描数 = 解析数」给出，
 * 而不是伪造一个解析失败数。
 */
function scanStatsOf(sessions: readonly unknown[]) {
	return { filesScanned: sessions.length, sessionsParsed: sessions.length };
}

/** 同样用本地分量：减毫秒会在 DST 边界把 12:00 变成 11:00，落错时段桶或跨天 */
function daysAgo(n: number): Date {
	return new Date(2026, 10, 3 - n, 12, 0, 0);
}

function usage(input: number, output: number, cost: number) {
	return {
		input,
		output,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

let seq = 0;

async function writeAndParse(at: Date, cwd: string, messages: unknown[]) {
	const dir = mkdtempSync(join(tmpdir(), 'session-analytics-legacy-'));
	const file = join(dir, `${at.toISOString().replace(/[:.]/g, '-')}_legacy.jsonl`);
	const lines = [
		{ type: 'session', id: 's', timestamp: at.toISOString(), cwd },
		...messages.map((m) => ({
			type: 'message',
			id: `m${seq++}`,
			parentId: null,
			timestamp: at.toISOString(),
			message: m,
		})),
	];
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
	try {
		return await parseSessionFile(file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** 确定性 fixture：两个会话、两个模型、两个 cwd、不同天 —— 既有分面都有数 */
async function fixture() {
	const a = await writeAndParse(daysAgo(1), '/proj/alpha', [
		{
			role: 'assistant',
			content: [{ type: 'text', text: 'ok' }],
			provider: 'anthropic',
			model: 'claude-sonnet',
			usage: usage(100, 50, 0.02),
		},
		{
			role: 'assistant',
			content: [
				{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
				{ type: 'toolCall', id: 'c2', name: 'read', arguments: { path: '/a' } },
			],
			provider: 'anthropic',
			model: 'claude-sonnet',
			usage: usage(200, 100, 0.03),
		},
	]);
	const b = await writeAndParse(daysAgo(3), '/proj/beta', [
		{
			role: 'assistant',
			content: [{ type: 'text', text: 'ok' }],
			provider: 'openai',
			model: 'gpt-4o',
			usage: usage(400, 200, 0.05),
		},
	]);
	return [a!, b!];
}

function makeComponent(sessions: Awaited<ReturnType<typeof fixture>>) {
	const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
	const tui = { requestRender: () => {} } as never;
	return new BreakdownComponent(data, tui, () => {});
}

describe('session-analytics — 既有聚合口径未被新增字段扰动', () => {
	it('会话/消息/token/成本合计符合手算值', async () => {
		const sessions = await fixture();
		const range = aggregateSessions(sessions, NOW, scanStatsOf(sessions)).ranges.get(7)!;

		expect(range.sessions).toBe(2);
		expect(range.totalMessages).toBe(3);
		expect(range.totalTokens).toBe(100 + 50 + 200 + 100 + 400 + 200);
		expect(range.totalCost).toBeCloseTo(0.02 + 0.03 + 0.05);
	});

	it('模型 / 目录 / 星期 / 时段分面口径不变', async () => {
		const sessions = await fixture();
		const range = aggregateSessions(sessions, NOW, scanStatsOf(sessions)).ranges.get(7)!;

		expect(range.modelSessions.get('anthropic/claude-sonnet')).toBe(1);
		expect(range.modelSessions.get('openai/gpt-4o')).toBe(1);
		expect(range.modelMessages.get('anthropic/claude-sonnet')).toBe(2);
		expect(range.modelMessages.get('openai/gpt-4o')).toBe(1);

		expect(range.cwdSessions.get('/proj/alpha')).toBe(1);
		expect(range.cwdSessions.get('/proj/beta')).toBe(1);

		// 星期/时段按会话归桶，两个会话必须各计一次（不是按消息数膨胀）
		expect([...range.dowSessions.values()].reduce((x, y) => x + y, 0)).toBe(2);
		expect([...range.todSessions.values()].reduce((x, y) => x + y, 0)).toBe(2);
	});
});

describe('session-analytics — 既有 4 视图渲染锁', () => {
	const LEGACY_VIEWS = ['model', 'cwd', 'dow', 'tod'] as const;
	const METRICS = ['sess', 'msg', 'tok'] as const;

	it('逐步切换时视图与口径的选中态都正确，且渲染输出入 snapshot', async () => {
		const component = makeComponent(await fixture());
		const out: string[] = [];

		for (let v = 0; v < LEGACY_VIEWS.length; v++) {
			for (let m = 0; m < METRICS.length; m++) {
				const raw = component.render(80);
				const picked = selectedLabels(raw);

				// 选中态 = 范围（默认 30d）+ 当前口径 + 当前视图，恰好三个
				expect(picked, `${LEGACY_VIEWS[v]}/${METRICS[m]}`).toEqual([
					'30d',
					METRICS[m],
					LEGACY_VIEWS[v],
				]);

				out.push(`### ${LEGACY_VIEWS[v]} / ${METRICS[m]}`);
				out.push(...raw.map(stripAnsi));
				component.handleInput('\t');
			}
			component.handleInput('j');
		}

		expect(out.join('\n')).toMatchSnapshot();
	});

	it('4 视图 × 3 口径在 80 与 120 列下都不超宽', async () => {
		const component = makeComponent(await fixture());
		for (let v = 0; v < LEGACY_VIEWS.length; v++) {
			for (let m = 0; m < METRICS.length; m++) {
				for (const width of [80, 120]) {
					for (const line of component.render(width)) {
						expect(visibleWidth(line)).toBeLessThanOrEqual(width);
					}
				}
				component.handleInput('\t');
			}
			component.handleInput('j');
		}
	});
});
