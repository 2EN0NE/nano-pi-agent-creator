/**
 * session-analytics — 分析结果导出（CSV / 元数据 / 落盘 / 保留）
 *
 * 断言口径不是「文件存在」，而是**语义**：导出必须是与 UI 状态无关的全量快照、
 * 逐字节可复现、CSV 保持纯数据、元数据自述出处且指纹稳定。
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TuiAltScreen } from '@earendil-works/pi-tui';
import {
	dispatchInput,
	renderToSnapshot,
	MockTerminal,
	stripAnsi,
} from '../../../src/tui-testing/index.js';
import {
	aggregateSessions,
	BreakdownComponent,
	parseSessionFile,
} from '../../../extensions/observability/session-analytics/index.ts';
import {
	readPluginVersion,
	runAnalyticsExport,
} from '../../../extensions/observability/session-analytics/export/runner.ts';
import {
	loadReportStyles,
	renderHtmlReport,
} from '../../../extensions/observability/session-analytics/export/html.ts';
import {
	buildExportSnapshot,
	EXPORT_METRICS,
	metricValueMaps,
	snapshotFingerprint,
} from '../../../extensions/observability/session-analytics/export/snapshot.ts';
import {
	BREAKDOWN_CSV_HEADER,
	DAILY_CSV_HEADER,
	renderBreakdownCsv,
	renderDailyCsv,
} from '../../../extensions/observability/session-analytics/export/csv.ts';
import {
	buildRunMeta,
	renderRunMetaJson,
} from '../../../extensions/observability/session-analytics/export/meta.ts';
import {
	EXPORT_DIR_PATTERN,
	exportDirName,
	pruneExports,
	writeExportSnapshot,
} from '../../../extensions/observability/session-analytics/export/write.ts';

/** 本地分量构造：窗口/日历都按本地时间切分，UTC 字面量会让用例随 runner 时区漂移 */
const NOW = new Date(2026, 10, 3, 12, 0, 0);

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

function fileNameFor(at: Date): string {
	return `${at.toISOString().replace(/[:.]/g, '-')}_export-test.jsonl`;
}

interface SessionSpec {
	at: Date;
	cwd: string;
	provider: string;
	model: string;

	/** 直接给出 `message` 对象（role 由用例决定：assistant / user / toolResult） */
	messages: Array<Record<string, unknown>>;
}

/** 写一个最小会话文件并解析回 `ParsedSession`（与仓库既有用例同一路径） */
async function parseSpec(spec: SessionSpec) {
	const dir = mkdtempSync(join(tmpdir(), 'session-analytics-export-'));
	const file = join(dir, fileNameFor(spec.at));
	const lines: unknown[] = [
		{ type: 'session', id: 's', timestamp: spec.at.toISOString(), cwd: spec.cwd },
		...spec.messages.map((m, i) => ({
			type: 'message',
			id: `m${i}`,
			parentId: null,
			timestamp: spec.at.toISOString(),
			provider: spec.provider,
			model: spec.model,
			message: m,
		})),
	];
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
	try {
		const parsed = await parseSessionFile(file);
		expect(parsed).not.toBeNull();
		return parsed!;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function assistant(content: unknown[], usage = u()) {
	return { role: 'assistant', content, usage };
}

function user(text: string) {
	return { role: 'user', content: [{ type: 'text', text }] };
}

function toolCall(id: string, name: string) {
	return { type: 'toolCall', id, name, arguments: {} };
}

function toolResult(id: string, isError: boolean, toolName?: string) {
	return {
		role: 'toolResult',
		toolCallId: id,
		...(toolName ? { toolName } : {}),
		content: [{ type: 'text', text: 'ok' }],
		isError,
	};
}

/** 两个会话：不同目录/模型/工具/技能，覆盖 sessions、messages、tokens、cost、calls、errors */
async function fixtureData() {
	const a = await parseSpec({
		at: daysAgo(1),
		cwd: '/tmp/proj-a',
		provider: 'anthropic',
		model: 'claude-sonnet',
		messages: [
			user('<skill name="commit"> 提交'),
			assistant(
				[toolCall('t1', 'bash'), toolCall('t2', 'bash')],
				u({ input: 100, output: 50, total: 0.01 }),
			),
			toolResult('t1', true, 'bash'),
		],
	});
	const b = await parseSpec({
		at: daysAgo(2),
		cwd: '/tmp/proj-b',
		provider: 'openai',
		model: 'gpt-5',
		messages: [
			assistant([toolCall('t3', 'read')], u({ input: 10, cacheRead: 90, total: 0.002 })),
		],
	});
	return aggregateSessions([a, b], NOW, scanStatsOf([a, b]));
}

describe('session-analytics 导出 — 全量快照', () => {
	it('覆盖全部窗口与全部视图，与 UI 状态无关（函数签名不收视图参数）', async () => {
		const data = await fixtureData();
		const snap = buildExportSnapshot(data);

		const windows = [...new Set(snap.daily.map((r) => r.window))].sort((x, y) => x - y);
		expect(windows).toEqual([7, 30, 90]);
		// 每个窗口的每日行数 == 窗口天数
		for (const days of windows) {
			expect(snap.daily.filter((r) => r.window === days)).toHaveLength(days);
		}

		const views = [...new Set(snap.breakdown.map((r) => r.view))];
		expect(views.sort()).toEqual(['cwd', 'dow', 'model', 'skill', 'tod', 'tool'].sort());
		// 每个视图都带齐自己的全部 metric 档（不是只导当前屏幕那一档）
		for (const days of windows) {
			for (const view of views) {
				const metrics = new Set(
					snap.breakdown
						.filter((r) => r.window === days && r.view === view)
						.map((r) => r.metric),
				);
				expect([...metrics].sort()).toEqual([...EXPORT_METRICS[view as never]].sort());
			}
		}
	});

	it('每日行跨窗口一致：7 天窗口的某天与 30 天窗口的同一天数值相同，且 90 天是超集', async () => {
		const data = await fixtureData();
		const snap = buildExportSnapshot(data);
		const byKey = new Map(snap.daily.map((r) => [`${r.window}|${r.date}`, r] as const));

		const day7 = snap.daily.filter((r) => r.window === 7);
		expect(day7.length).toBeGreaterThan(0);
		for (const row of day7) {
			const r30 = byKey.get(`30|${row.date}`);
			const r90 = byKey.get(`90|${row.date}`);
			expect(r30).toBeDefined();
			expect(r90).toBeDefined();
			expect(r30!.tokens).toBe(row.tokens);
			expect(r30!.messages).toBe(row.messages);
			expect(r30!.cost).toBeCloseTo(row.cost, 10);
		}
	});

	it('口径与 TUI 表格一致：成本与失败数作为独立 metric 导出，固定维度含空桶', async () => {
		const data = await fixtureData();
		const snap = buildExportSnapshot(data);
		const rows = (view: string, metric: string) =>
			snap.breakdown.filter((r) => r.window === 30 && r.view === view && r.metric === metric);

		expect(
			rows('model', 'cost').find((r) => r.key === 'anthropic/claude-sonnet')!.value,
		).toBeCloseTo(0.01, 10);
		expect(rows('tool', 'errors').find((r) => r.key === 'bash')!.value).toBe(1);
		// dow 是固定维度：7 个桶全在，含 0 值的桶（读者可以依赖行数）
		expect(rows('dow', 'sessions').map((r) => r.key)).toEqual([
			'Mon',
			'Tue',
			'Wed',
			'Thu',
			'Fri',
			'Sat',
			'Sun',
		]);
		expect(rows('tod', 'sessions')).toHaveLength(5);
		// 非固定维度不补齐：没有出现过的能力不产生行
		expect(rows('tool', 'calls').every((r) => r.value > 0)).toBe(true);
	});

	it('metricValueMaps 的每个 metric 都指向真实聚合字段（无静默零值）', async () => {
		const data = await fixtureData();
		const range = data.ranges.get(30)!;
		const maps = metricValueMaps('tool', range);
		expect(maps.get('calls')!.get('bash')).toBe(2);
		expect(maps.get('sessions')!.get('bash')).toBe(1);
		expect(maps.get('errors')!.get('bash')).toBe(1);
	});
});

describe('session-analytics 导出 — CSV', () => {
	it('表头固定，行数与快照一致', async () => {
		const snap = buildExportSnapshot(await fixtureData());
		const daily = renderDailyCsv(snap).split('\n');
		const breakdown = renderBreakdownCsv(snap).split('\n');

		expect(daily[0]).toBe(DAILY_CSV_HEADER);
		expect(breakdown[0]).toBe(BREAKDOWN_CSV_HEADER);
		// 末尾换行 → 最后一段是空串
		expect(daily.filter((l) => l.length > 0)).toHaveLength(snap.daily.length + 1);
		expect(breakdown.filter((l) => l.length > 0)).toHaveLength(snap.breakdown.length + 1);
	});

	it('保持纯数据：无货币符号、无百分号、无注释行；value 字段是裸数字', async () => {
		const snap = buildExportSnapshot(await fixtureData());
		const daily = renderDailyCsv(snap)
			.split('\n')
			.filter((l) => l.length > 0);
		const breakdown = renderBreakdownCsv(snap)
			.split('\n')
			.filter((l) => l.length > 0);

		expect(daily.join('\n') + breakdown.join('\n')).not.toMatch(/[%$]/);
		expect(daily.join('\n') + breakdown.join('\n')).not.toMatch(/\r/);
		for (const line of breakdown.slice(1)) {
			const cells = line.split(',');
			expect(cells).toHaveLength(6);
			expect(cells[0]).toMatch(/^\d+$/);
			// version 列：非能力视图留空；能力视图显式填版本桶
			if (cells[1] === 'tool' || cells[1] === 'skill') expect(cells[3]).not.toBe('');
			else expect(cells[3]).toBe('');
			expect(cells[5]).toMatch(/^-?\d+(\.\d{6})?$/);
		}
	});

	it('含分隔符/引号/换行的键按 RFC4180 引用', async () => {
		const a = await parseSpec({
			at: daysAgo(1),
			cwd: '/tmp/weird,"quoted"',
			provider: 'anthropic',
			model: 'claude-sonnet',
			messages: [{ usage: u({ input: 1, total: 0.5 }) }],
		});
		const snap = buildExportSnapshot(aggregateSessions([a], NOW, scanStatsOf([a])));
		const csv = renderBreakdownCsv(snap);
		expect(csv).toContain('"/tmp/weird,""quoted"""');
	});

	it('成本固定 6 位小数，计数为整数（无科学计数法/浮点尾巴）', async () => {
		const snap = buildExportSnapshot(await fixtureData());
		const daily = renderDailyCsv(snap).split('\n');
		const cells = daily[1]!.split(',');
		// 跳过 window / date 两列（number 与日期），其余必须是纯数值
		for (const cell of cells.slice(2)) expect(cell).toMatch(/^-?\d+(\.\d{6})?$/);
	});

	it('同一快照渲染两次逐字节一致', async () => {
		const snap = buildExportSnapshot(await fixtureData());
		expect(renderDailyCsv(snap)).toBe(renderDailyCsv(snap));
		expect(renderBreakdownCsv(snap)).toBe(renderBreakdownCsv(snap));
	});
});

describe('session-analytics 导出 — 元数据自述出处', () => {
	it('七个出处字段齐全，与快照同源', async () => {
		const data = await fixtureData();
		const snap = buildExportSnapshot(data);
		// 显式 UTC：本地时区构造会让同一断言在 UTC 机器上偏 8 小时（CI 就是这么红的）
		const at = new Date(Date.UTC(2026, 10, 3, 13, 14, 15));
		const meta = buildRunMeta(data, snap, {
			exportedAt: at,
			sessionsRoot: '/home/u/.pi/agent/sessions',
			pluginVersion: '1.0.0',
			piVersion: '1.5.2',
			files: ['daily.csv', 'breakdown.csv', 'run-meta.json'],
		});

		expect(meta.exportedAt).toBe('2026-11-03T13:14:15.000Z');
		// 数据时刻来自面板扫描（data.generatedAt），与按键时刻分开记录
		expect(meta.scannedAt).toBe(data.generatedAt.toISOString());
		expect(meta.source.sessionsRoot).toBe('/home/u/.pi/agent/sessions');
		expect(meta.windows.map((w) => w.days)).toEqual([7, 30, 90]);
		expect(meta.windows[0]!.from < meta.windows[0]!.to).toBe(true);
		expect(meta.plugin).toEqual({ name: 'session-analytics', version: '1.0.0' });
		expect(meta.piVersion).toBe('1.5.2');
		expect(meta.fingerprint).toBe(snapshotFingerprint(snap));
		expect(meta.files).toContain('daily.csv');
		// JSON 可解析，且是稳定序列化（同输入同输出）
		expect(JSON.parse(renderRunMetaJson(meta))).toEqual(meta);
		expect(renderRunMetaJson(meta)).toBe(renderRunMetaJson(meta));
	});

	it('指纹随数据变化：不同快照得到不同指纹', async () => {
		const one = await parseSpec({
			at: daysAgo(1),
			cwd: '/tmp/a',
			provider: 'p',
			model: 'm',
			messages: [{ usage: u({ input: 1, total: 0.1 }) }],
		});
		const two = await parseSpec({
			at: daysAgo(1),
			cwd: '/tmp/a',
			provider: 'p',
			model: 'm',
			messages: [{ usage: u({ input: 2, total: 0.1 }) }],
		});
		const s1 = buildExportSnapshot(aggregateSessions([one], NOW, scanStatsOf([one])));
		const s2 = buildExportSnapshot(aggregateSessions([two], NOW, scanStatsOf([two])));
		expect(snapshotFingerprint(s1)).not.toBe(snapshotFingerprint(s2));
		expect(snapshotFingerprint(s1)).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe('session-analytics 导出 — 落盘与保留', () => {
	it('目录名是 UTC 秒级时间戳且可字典序排序', () => {
		const a = exportDirName(new Date(Date.UTC(2026, 10, 3, 1, 2, 3)));
		expect(a).toBe('2026-11-03T01-02-03Z');
		const b = exportDirName(new Date(Date.UTC(2026, 10, 3, 1, 2, 4)));
		expect(a < b).toBe(true);
		expect(EXPORT_DIR_PATTERN.test(a)).toBe(true);
	});

	it('写入指定根目录下的时间戳目录，返回绝对路径，且不留临时目录', async () => {
		const root = mkdtempSync(join(tmpdir(), 'analytics-exports-'));
		try {
			const at = new Date(Date.UTC(2026, 10, 3, 1, 2, 3));
			const dir = await writeExportSnapshot(
				root,
				[
					{ name: 'daily.csv', content: 'a\n' },
					{ name: 'breakdown.csv', content: 'b\n' },
				],
				{ at },
			);
			expect(dir).toBe(join(root, '2026-11-03T01-02-03Z'));
			expect(readFileSync(join(dir, 'daily.csv'), 'utf8')).toBe('a\n');
			expect(readdirSync(dir).sort()).toEqual(['breakdown.csv', 'daily.csv']);
			// 原子写：rename 后临时目录不留痕（否则保留策略里会出现看不懂的条目）
			expect(readdirSync(root)).toEqual(['2026-11-03T01-02-03Z']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('同秒第二次导出大声失败，且不破坏已有的那份快照', async () => {
		const root = mkdtempSync(join(tmpdir(), 'analytics-exports-race-'));
		try {
			const at = new Date(Date.UTC(2026, 10, 3, 1, 2, 3));
			const first = await writeExportSnapshot(
				root,
				[{ name: 'daily.csv', content: 'first\n' }],
				{ at },
			);
			// 秒级目录名不变：并发/连写会撞名。宁可报错，也不要拼出一个
			// index.html 与 run-meta.json 不同源的目录（ADR-0104 D3/D5）。
			await expect(
				writeExportSnapshot(root, [{ name: 'daily.csv', content: 'second\n' }], { at }),
			).rejects.toThrow(/EEXIST|ENOTEMPTY|already exists/i);
			expect(readFileSync(join(first, 'daily.csv'), 'utf8')).toBe('first\n');
			expect(readdirSync(root)).toEqual(['2026-11-03T01-02-03Z']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('插件版本从自带的 package.json 读出（不是 unknown）', () => {
		const version = readPluginVersion();
		expect(version).not.toBe('unknown');
		expect(version).toMatch(/^\d+\.\d+\.\d+/);
	});

	it('保留策略只留最近 N 份，且不碰非本插件命名的条目', async () => {
		const root = mkdtempSync(join(tmpdir(), 'analytics-retention-'));
		try {
			const names = Array.from({ length: 5 }, (_, i) =>
				exportDirName(new Date(Date.UTC(2026, 10, 1, 0, 0, i))),
			);
			for (const n of names) mkdirSync(join(root, n));
			mkdirSync(join(root, 'notes'));
			writeFileSync(join(root, 'README-keep.txt'), 'x');

			const removed = await pruneExports(root, 2);
			expect(removed).toEqual(names.slice(0, 3));
			expect(readdirSync(root).sort()).toEqual(
				[...names.slice(3), 'README-keep.txt', 'notes'].sort(),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('保留策略在目录不存在时安全返回（首次导出前）', async () => {
		const root = join(tmpdir(), `analytics-missing-${Date.now()}`);
		await expect(pruneExports(root, 3)).resolves.toEqual([]);
	});
});
describe('session-analytics 导出 — 编排与面板按键', () => {
	it('runAnalyticsExport 写全三件套，元数据指纹与快照同源', async () => {
		const data = await fixtureData();
		const root = mkdtempSync(join(tmpdir(), 'analytics-run-'));
		try {
			const at = new Date(Date.UTC(2026, 10, 3, 1, 2, 3));
			const result = await runAnalyticsExport(data, {
				sessionsRoot: '/home/u/.pi/agent/sessions',
				exportsRoot: root,
				pluginVersion: '1.0.0',
				piVersion: '1.5.2',
				at,
				retention: 20,
			});
			expect(result.dir).toBe(join(root, '2026-11-03T01-02-03Z'));
			expect(result.files).toEqual([
				'breakdown.csv',
				'daily.csv',
				'index.html',
				'run-meta.json',
			]);
			expect(readdirSync(result.dir).sort()).toEqual(result.files);
			const html = readFileSync(join(result.dir, 'index.html'), 'utf8');
			expect(html).toContain('<!DOCTYPE html>');
			expect(result.pruned).toEqual([]);

			const meta = JSON.parse(readFileSync(join(result.dir, 'run-meta.json'), 'utf8'));
			expect(meta.fingerprint).toBe(snapshotFingerprint(buildExportSnapshot(data)));
			expect(meta.source.filesScanned).toBe(2);
			expect(meta.piVersion).toBe('1.5.2');
			expect(meta.plugin.version).toBe('1.0.0');
			// 元数据自述的文件清单必须等于目录里实际的文件（含它自己）
			expect(meta.files).toEqual(result.files);
			// CSV 与快照同源：行数对得上
			const daily = readFileSync(join(result.dir, 'daily.csv'), 'utf8').trim().split('\n');
			expect(daily).toHaveLength(buildExportSnapshot(data).daily.length + 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	function mount(
		data: Awaited<ReturnType<typeof fixtureData>>,
		onExport?: () => Promise<{ dir: string }>,
	) {
		const tui = new TuiAltScreen(new MockTerminal(120, 40));
		let closed = false;
		const panel = new BreakdownComponent(
			data,
			tui,
			() => {
				closed = true;
			},
			onExport ? { onExport } : {},
		);
		tui.addChild(panel);
		tui.setFocus(panel);
		return { tui, closed: () => closed };
	}

	/**
	 * 这条是 AGENTS.md【强制】里 vitest 层的锚点：**真实按键 → 真实写盘 → 比对产物内容**。
	 * 只注入 `exportsRoot` 指向临时目录，写盘走真实 `writeFile`（不 stub writer，
	 * 否则「按键链路」和「落盘链路」各测一半，拼起来仍可能不通）。
	 */
	it('按 e → 真实写盘到注入的 exportsRoot，并把该目录回显在面板里', async () => {
		const data = await fixtureData();
		const root = mkdtempSync(join(tmpdir(), 'analytics-key-'));
		try {
			const onExport = vi.fn(() =>
				runAnalyticsExport(data, {
					sessionsRoot: '/home/u/.pi/agent/sessions',
					exportsRoot: root,
					pluginVersion: '1.0.0',
					piVersion: '1.5.2',
				}),
			);
			const { tui } = mount(data, onExport);

			expect(stripAnsi(renderToSnapshot(tui).join('\n'))).toContain('e export');
			dispatchInput(tui, 'e');
			await vi.waitFor(() => {
				expect(stripAnsi(renderToSnapshot(tui).join('\n'))).toContain(root);
			});
			expect(onExport).toHaveBeenCalledTimes(1);

			// 磁盘上真的多了一份完整快照，且面板回显的就是它
			const dirs = readdirSync(root);
			expect(dirs).toHaveLength(1);
			const dir = join(root, dirs[0]!);
			expect(EXPORT_DIR_PATTERN.test(dirs[0]!)).toBe(true);
			expect(readdirSync(dir).sort()).toEqual([
				'breakdown.csv',
				'daily.csv',
				'index.html',
				'run-meta.json',
			]);
			expect(stripAnsi(renderToSnapshot(tui).join('\n'))).toContain(dir);
			// 产物内容与快照同源（不是空文件）
			const dailyRows = readFileSync(join(dir, 'daily.csv'), 'utf8').trim().split('\n');
			expect(dailyRows).toHaveLength(buildExportSnapshot(data).daily.length + 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('导出进行中重按 e 不重复触发（一次导出 = 一个快照）', async () => {
		const data = await fixtureData();
		let resolveExport: (v: { dir: string }) => void = () => {};
		const onExport = vi.fn(
			() =>
				new Promise<{ dir: string }>((resolve) => {
					resolveExport = resolve;
				}),
		);
		const { tui } = mount(data, onExport);

		dispatchInput(tui, 'e');
		dispatchInput(tui, 'e');
		dispatchInput(tui, 'e');
		expect(onExport).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => {
			expect(stripAnsi(renderToSnapshot(tui).join('\n'))).toContain('exporting snapshot');
		});

		resolveExport({ dir: '/tmp/one' });
		await vi.waitFor(() => {
			expect(stripAnsi(renderToSnapshot(tui).join('\n'))).toContain('/tmp/one');
		});
	});

	it('写盘失败只提示原因，不关闭面板', async () => {
		const data = await fixtureData();
		const onExport = vi.fn(async () => {
			throw new Error('EACCES: permission denied');
		});
		const { tui, closed } = mount(data, onExport);

		dispatchInput(tui, 'e');
		await vi.waitFor(() => {
			expect(stripAnsi(renderToSnapshot(tui).join('\n'))).toContain(
				'export failed: EACCES: permission denied',
			);
		});
		expect(closed()).toBe(false);
	});

	it('没有导出能力时 e 是空操作，且 hint 不宣称能导出', async () => {
		const data = await fixtureData();
		const { tui, closed } = mount(data);
		expect(stripAnsi(renderToSnapshot(tui).join('\n'))).not.toContain('e export');
		dispatchInput(tui, 'e');
		expect(closed()).toBe(false);
		expect(stripAnsi(renderToSnapshot(tui).join('\n'))).not.toContain('exported');
	});
});

describe('session-analytics 导出 — 静态 HTML 报告', () => {
	async function report() {
		const data = await fixtureData();
		const snap = buildExportSnapshot(data);
		const meta = buildRunMeta(data, snap, {
			exportedAt: new Date(Date.UTC(2026, 10, 3, 5, 14, 15)),
			sessionsRoot: '/home/u/.pi/agent/sessions',
			pluginVersion: '1.0.0',
			piVersion: '1.5.2',
			files: ['breakdown.csv', 'daily.csv', 'index.html', 'run-meta.json'],
		});
		return { data, snap, meta, html: renderHtmlReport(snap, meta, loadReportStyles()) };
	}

	it('单文件自足：零外部请求、零 JS、无第三方资源', async () => {
		const { html } = await report();
		expect(html).not.toMatch(/https?:\/\//);
		expect(html).not.toMatch(/<script/i);
		expect(html).not.toMatch(/<link/i);
		expect(html).not.toMatch(/<img/i);
		expect(html).not.toMatch(/@import/i);
		expect(html).not.toMatch(/url\(/i);
		// 样式确实内联进来了（否则页面会退化成裸表格）
		expect(html).toContain('--lv5:');
	});

	it('页面自带出处：七项元信息与 run-meta 一致', async () => {
		const { meta, html } = await report();
		for (const value of [
			meta.scannedAt,
			meta.exportedAt,
			meta.source.sessionsRoot,
			meta.piVersion,
			`${meta.plugin.name} ${meta.plugin.version}`,
			meta.fingerprint,
		]) {
			expect(html).toContain(value);
		}
		expect(html).toContain('7d (');
		expect(html).toContain(`${meta.source.filesScanned} / ${meta.source.sessionsParsed}`);
	});

	it('覆盖全部窗口与全部视图，每个窗口都有每日热度格', async () => {
		const { meta, html } = await report();
		for (const w of meta.windows) {
			expect(html).toContain(`data-window="${w.days}"`);
			const section = html.split(`<section class="window" data-window="${w.days}">`)[1]!;
			expect(section.split('</section>')[0]).toContain('class="heat"');
		}
		for (const view of ['model', 'cwd', 'dow', 'tod', 'tool', 'skill']) {
			expect(html).toContain(`data-view="${view}"`);
		}
	});

	it('可机检：HTML 单元格数值与 CSV 对应行一致', async () => {
		const { snap, meta, html } = await report();

		// 取 CSV 里 (window=30, view=model, metric=tokens) 的某一行，去 HTML 里对账
		const csvRows = renderBreakdownCsv(snap).trim().split('\n').slice(1);
		const target = csvRows
			.map((l) => l.split(','))
			.find(
				(c) =>
					c[0] === '30' && c[1] === 'model' && c[4] === 'tokens' && (c[5] ?? '0') !== '0',
			);
		expect(target).toBeDefined();
		const [, , key, , , value] = target!;

		const modelTable = html
			.split('<table data-window="30" data-view="model">')[1]!
			.split('</table>')[0]!;
		const row = modelTable.split('<tr ').find((r) => r.includes(`data-key="${key}"`));
		expect(row).toBeDefined();
		const tokensCell = row!.split('data-metric="tokens">')[1]!.split('<')[0];
		expect(Number(tokensCell)).toBe(Number(value));
		expect(meta.fingerprint).toMatch(/^[0-9a-f]{64}$/);
	});

	it('渲染是纯函数：同一快照渲染两次得到相同字符串', async () => {
		const { snap, meta } = await report();
		const a = renderHtmlReport(snap, meta, loadReportStyles());
		const b = renderHtmlReport(snap, meta, loadReportStyles());
		expect(a).toBe(b);
	});

	it('键里的 HTML 特殊字符被转义（不产生注入）', async () => {
		const evil = await parseSpec({
			at: daysAgo(1),
			cwd: '/tmp/<script>alert(1)</script>',
			provider: 'p',
			model: 'm',
			messages: [assistant([], u({ input: 1, total: 0.1 }))],
		});
		const data = aggregateSessions([evil], NOW, scanStatsOf([evil]));
		const snap = buildExportSnapshot(data);
		const meta = buildRunMeta(data, snap, {
			exportedAt: NOW,
			sessionsRoot: '/s',
			pluginVersion: '1',
			piVersion: '1',
			files: [],
		});
		const html = renderHtmlReport(snap, meta, loadReportStyles());
		expect(html).not.toMatch(/<script/i);
		expect(html).toContain('&lt;script&gt;');
	});
});
