/**
 * session-analytics — share 列的数值正确性（全维度）
 *
 * 背景：`share` 之前**一条断言都没有**，于是 `sess` 口径把分母写成「窗口内全部会话」，
 * 被大量零调用的短会话（本机实测 97%）稀释成个位数百分比——「bash 调用 19523 次，
 * share 却只有 3%」。本次修复把能力视图的 `sess` 分母改为「用过这类能力的会话数」，
 * 本文件把手算期望值钉死，并同时保护另外四个视图的 share 口径。
 *
 * 口径约定（与 ADR-0076 一致）：
 *   share = 该行数值 ÷ 该视图该口径的窗口合计
 *     model / cwd / dow / tod 的 sess → 窗口内全部会话（每个会话一对多归属，合计≈100%）
 *     tool 的 calls → 全部工具调用；sess → 有过工具调用的会话
 *     skill 的 calls → 全部技能激活；sess → 有过技能激活的会话
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripAnsi } from '../../../src/tui-testing/index.js';
import { selectedLabels } from '../helpers/session-analytics.ts';

import {
	aggregateSessions,
	BreakdownComponent,
	parseSessionFile,
} from '../../../extensions/observability/session-analytics/index.ts';

type ParsedSession = NonNullable<Awaited<ReturnType<typeof parseSessionFile>>>;

/** 本地分量构造：渲染走本地时间，UTC 字面量会让星期/时段桶随 runner 时区漂移 */
const NOW = new Date(2026, 10, 3, 12, 0, 0); // 2026-11-03 是星期二

/**
 * `aggregateSessions` 要求的 `scanStats` 描述的是扫描阶段的事实。这些用例直接构造
 * `ParsedSession`、不经过文件扫描，因此如实按「输入条数 = 扫描数 = 解析数」给出，
 * 而不是伪造一个解析失败数。
 */
function scanStatsOf(sessions: readonly unknown[]) {
	return { filesScanned: sessions.length, sessionsParsed: sessions.length };
}

function daysAgo(n: number): Date {
	return new Date(2026, 10, 3 - n, 12, 0, 0);
}

function fileNameFor(d: Date): string {
	return `${d.toISOString().replace(/[:.]/g, '-')}_share-test.jsonl`;
}

function sessionEntry(at: Date, cwd: string) {
	return { type: 'session', id: 's', timestamp: at.toISOString(), cwd };
}

function userMarker(at: Date, name: string) {
	return {
		type: 'message',
		id: `u-${name}`,
		parentId: null,
		timestamp: at.toISOString(),
		message: {
			role: 'user',
			content: [
				{ type: 'text', text: `<skill name="${name}" location="/x/SKILL.md">b</skill>` },
			],
		},
	};
}

/** 一轮 assistant：可带模型、usage、若干工具调用（`tools` 里重复的元素 = 多次调用） */
function assistantTurn(
	at: Date,
	opts: { model?: string; tokens?: number; cost?: number; tools?: string[] },
) {
	const content = (opts.tools ?? []).map((name, i) => ({
		type: 'toolCall',
		id: `${name}-${i}`,
		name,
		arguments: {},
	}));
	return {
		type: 'message',
		id: `a-${Math.random()}`,
		parentId: null,
		timestamp: at.toISOString(),
		message: {
			role: 'assistant',
			...(opts.model ? { provider: 'p', model: opts.model } : {}),
			...(opts.tokens !== undefined || opts.cost !== undefined
				? { usage: { totalTokens: opts.tokens ?? 0, cost: { total: opts.cost ?? 0 } } }
				: {}),
			content,
		},
	};
}

async function session(at: Date, cwd: string, entries: unknown[]): Promise<ParsedSession> {
	const dir = mkdtempSync(join(tmpdir(), 'session-analytics-share-'));
	const file = join(dir, fileNameFor(at));
	const lines = [sessionEntry(at, cwd), ...entries];
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
	try {
		const parsed = await parseSessionFile(file);
		return parsed!;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * 基线数据（全部落在 30d 窗口内）：
 *
 *   S1  2026-11-02(一)  /proj/a  m1  100 tok  $0.1  bash×3 read×1  marker: commit×1
 *   S2  2026-11-01(日)  /proj/b  m2  300 tok  $0.3  bash×1        marker: grilling×2
 *   S3  2026-10-31(六)  /proj/b  m1    0 tok  $0    无工具、无技能 ← 关键：不得污染能力 share 分母
 *
 * 手算期望：
 *   窗口会话 3
 *   工具调用合计 5（bash 4 / read 1）；有过工具调用的会话 2（S1,S2）
 *   技能激活合计 3（commit 1 / grilling 2）；有过技能激活的会话 2（S1,S2）
 */
async function baseSessions(): Promise<ParsedSession[]> {
	const s1 = await session(daysAgo(1), '/proj/a', [
		userMarker(daysAgo(1), 'commit'),
		assistantTurn(daysAgo(1), {
			model: 'm1',
			tokens: 100,
			cost: 0.1,
			tools: ['bash', 'bash', 'bash', 'read'],
		}),
	]);
	const s2 = await session(daysAgo(2), '/proj/b', [
		userMarker(daysAgo(2), 'grilling'),
		userMarker(daysAgo(2), 'grilling'),
		assistantTurn(daysAgo(2), { model: 'm2', tokens: 300, cost: 0.3, tools: ['bash'] }),
	]);
	const s3 = await session(daysAgo(3), '/proj/b', [assistantTurn(daysAgo(3), { model: 'm1' })]);
	return [s1, s2, s3];
}

function makeComponent(sessions: ParsedSession[]) {
	const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
	const tui = { requestRender: () => {} } as never;
	return new BreakdownComponent(data, tui, () => {});
}

/** 切到指定视图（model → cwd → dow → tod → tool → skill） */
function goToView(component: BreakdownComponent, view: string) {
	const order = ['model', 'cwd', 'dow', 'tod', 'tool', 'skill'];
	const target = order.indexOf(view);
	for (let i = 0; i < target; i++) component.handleInput('j');
}

/** 表格数据行（跳过表头与分隔线，止于表尾/空行/占位） */
function tableRows(lines: string[], header: string): string[] {
	const plain = lines.map(stripAnsi);
	const start = plain.findIndex((l) => l.startsWith(`${header} `));
	if (start < 0) return [];
	const out: string[] = [];
	for (const l of plain.slice(start + 2)) {
		if (!l.trim() || l.includes('· sort:') || l.trimStart().startsWith('(')) break;
		out.push(l);
	}
	return out;
}

/** 行内所有 `NN%`，按出现顺序（tool 表是 [err%, share%]，其余表只有 [share%]） */
function percents(row: string): string[] {
	return [...row.matchAll(/(\d+)%/g)].map((m) => m[0]);
}

/** share 列取值：tool 表第二列百分比，其余表就是第一个百分比 */
function shareOf(row: string, view: string): string | undefined {
	const p = percents(row);
	return view === 'tool' ? p[1] : p[0];
}

function rowFor(lines: string[], label: string): string | undefined {
	return lines.map(stripAnsi).find((l) => l.startsWith(`${label} `));
}

/** 反复按 tab 直到 tabs 行选中 wanted（标签形如 sess / msg / tok / calls） */
function switchMetric(component: BreakdownComponent, wanted: string) {
	for (let i = 0; i < 4; i++) {
		if (selectedLabels(component.render(120)).includes(wanted)) return;
		component.handleInput('\t');
	}
}

describe('session-analytics — share：tool 视图', () => {
	it('sess 口径分母是「有过工具调用的会话」，不是窗口内全部会话', async () => {
		const component = makeComponent(await baseSessions());
		goToView(component, 'tool');
		switchMetric(component, 'sess');

		const lines = component.render(120);

		// bash 用在 S1、S2 → 2 / 2 = 100%；若误用 range.sessions(=3) 会是 67%
		expect(shareOf(rowFor(lines, 'bash')!, 'tool')).toBe('100%');
		// read 只用在 S1 → 1 / 2 = 50%（误用 3 个会话则是 33%）
		expect(shareOf(rowFor(lines, 'read')!, 'tool')).toBe('50%');

		// 表尾必须写出分母，避免被读成「100% 的会话用了 bash」
		expect(lines.map(stripAnsi).find((l) => l.includes('· sort:'))).toContain(
			'share of 2 tool sessions',
		);
	});

	it('calls 口径分母是全部工具调用，合计约 100%', async () => {
		const component = makeComponent(await baseSessions());
		goToView(component, 'tool');
		switchMetric(component, 'calls');

		const lines = component.render(120);
		// 全部调用 5 次：bash 4 → 80%，read 1 → 20%
		expect(shareOf(rowFor(lines, 'bash')!, 'tool')).toBe('80%');
		expect(shareOf(rowFor(lines, 'read')!, 'tool')).toBe('20%');

		const rows = tableRows(lines, 'tool');
		const total = rows.reduce((n, r) => n + Number(percents(r)[1]!.replace('%', '')), 0);
		expect(total).toBe(100);
		expect(lines.map(stripAnsi).find((l) => l.includes('· sort:'))).toContain(
			'share of 5 calls',
		);
	});

	it('新增一个完全不调工具的会话，能力 share 不得被稀释', async () => {
		const base = await baseSessions();
		const extra = await session(daysAgo(1), '/proj/c', [
			assistantTurn(daysAgo(1), { model: 'm1' }),
		]);

		const before = makeComponent(base);
		goToView(before, 'tool');
		switchMetric(before, 'sess');
		const beforeShare = shareOf(rowFor(before.render(120), 'bash')!, 'tool');

		const after = makeComponent([...base, extra]);
		goToView(after, 'tool');
		switchMetric(after, 'sess');

		// 这正是被修的 bug：零调用会话参与不了「用过工具的会话」这个分母
		expect(shareOf(rowFor(after.render(120), 'bash')!, 'tool')).toBe(beforeShare);
		expect(beforeShare).toBe('100%');
	});
});

describe('session-analytics — share：skill 视图', () => {
	it('sess 口径分母是「有过技能激活的会话」', async () => {
		const component = makeComponent(await baseSessions());
		goToView(component, 'skill');
		switchMetric(component, 'sess');

		const lines = component.render(120);
		// commit 在 S1、grilling 在 S2 → 各 1 / 2 = 50%
		expect(shareOf(rowFor(lines, 'commit')!, 'skill')).toBe('50%');
		expect(shareOf(rowFor(lines, 'grilling')!, 'skill')).toBe('50%');
		expect(lines.map(stripAnsi).find((l) => l.includes('· sort:'))).toContain(
			'share of 2 skill sessions',
		);
	});

	it('calls 口径分母是全部技能激活，合计约 100%', async () => {
		const component = makeComponent(await baseSessions());
		goToView(component, 'skill');
		switchMetric(component, 'calls');

		const lines = component.render(120);
		// 激活合计 3：commit 1 → 33%，grilling 2 → 67%
		expect(shareOf(rowFor(lines, 'commit')!, 'skill')).toBe('33%');
		expect(shareOf(rowFor(lines, 'grilling')!, 'skill')).toBe('67%');
		expect(lines.map(stripAnsi).find((l) => l.includes('· sort:'))).toContain(
			'share of 3 skill activations',
		);
	});
});

describe('session-analytics — share：既有四视图口径未被改动', () => {
	it('model 视图：tokens 口径按 token 合计分摊（100 / 400 与 300 / 400）', async () => {
		const component = makeComponent(await baseSessions());
		switchMetric(component, 'tok');

		const rows = tableRows(component.render(120), 'model');
		// 按 tokens 降序：m2(300)=75%，m1(100)=25%
		expect(rows.map((r) => shareOf(r, 'model'))).toEqual(['75%', '25%']);
	});

	it('model 视图：sess 口径按窗口内全部会话分摊', async () => {
		const component = makeComponent(await baseSessions());
		switchMetric(component, 'sess');

		const rows = tableRows(component.render(120), 'model');
		// m1 出现在 S1、S3（2/3=67%），m2 出现在 S2（1/3=33%）
		const shares = rows.map((r) => shareOf(r, 'model'));
		expect(shares).toContain('67%');
		expect(shares).toContain('33%');
	});

	it('cwd 视图：sess 口径按窗口内全部会话分摊', async () => {
		const component = makeComponent(await baseSessions());
		goToView(component, 'cwd');
		switchMetric(component, 'sess');

		const lines = component.render(120);
		// /proj/b 有 S2、S3 两个会话 → 67%；/proj/a 一个 → 33%
		expect(shareOf(rowFor(lines, '/proj/b')!, 'cwd')).toBe('67%');
		expect(shareOf(rowFor(lines, '/proj/a')!, 'cwd')).toBe('33%');
	});

	it('dow 视图：sess 口径按窗口内全部会话分摊', async () => {
		const component = makeComponent(await baseSessions());
		goToView(component, 'dow');
		switchMetric(component, 'sess');

		const lines = component.render(120);
		// 三个会话分别落在周一、周日、周六，各 1/3 → 33%
		for (const day of ['Mon', 'Sun', 'Sat']) {
			expect(shareOf(rowFor(lines, day)!, 'dow')).toBe('33%');
		}
	});

	it('tod 视图：sess 口径按窗口内全部会话分摊', async () => {
		const component = makeComponent(await baseSessions());
		goToView(component, 'tod');
		switchMetric(component, 'sess');

		// 三个会话都在 12:00 → 同一时段桶，占 3/3 = 100%
		const rows = tableRows(component.render(120), 'time of day');
		const shares = rows.map((r) => shareOf(r, 'tod'));
		expect(shares).toContain('100%');
	});
});
