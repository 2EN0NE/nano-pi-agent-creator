/**
 * session-analytics — skill 视图
 *
 * 核心是「使用」的判据（ADR-0076 决策 5）：显式 `/skill:` 标记 + **目录校验过的**文件读取。
 * 目录校验的作用是把「加载技能」和「在本仓库里翻看/编辑技能源文件」分开 ——
 * 后者路径不在会话目录清单里，必须不计入，否则自研 skill 会被虚高。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { visibleWidth } from '@earendil-works/pi-tui';
import { stripAnsi } from '../../../src/tui-testing/index.js';
import { selectedLabels, tableDataRows, tableFooter } from '../helpers/session-analytics.ts';

import {
	aggregateSessions,
	BreakdownComponent,
	parseSessionFile,
} from '../../../extensions/observability/session-analytics/index.ts';

/** 本地分量构造：渲染走本地时间，UTC 字面量会让时段桶随 runner 时区漂移（见 legacy-views 注释） */
const NOW = new Date(2026, 10, 3, 12, 0, 0);

/**
 * `aggregateSessions` 要求的 `scanStats` 描述的是扫描阶段的事实。这些用例直接构造
 * `ParsedSession`、不经过文件扫描，因此如实按「输入条数 = 扫描数 = 解析数」给出，
 * 而不是伪造一个解析失败数。
 */
function scanStatsOf(sessions: readonly unknown[]) {
	return { filesScanned: sessions.length, sessionsParsed: sessions.length };
}
const INSTALLED = '/home/u/.pi/agent/skills/commit/SKILL.md';
const INSTALLED_GRIP = '/home/u/.pi/agent/skills/grilling/SKILL.md';
/** 仓库内的技能源文件 —— 与安装副本同名，但路径不同，绝不能算“使用” */
const REPO_SOURCE = '/repo/extensions/meta/helper/skills/commit/SKILL.md';

function daysAgo(n: number): Date {
	return new Date(2026, 10, 3 - n, 12, 0, 0);
}

function fileNameFor(d: Date): string {
	return `${d.toISOString().replace(/[:.]/g, '-')}_skill-test.jsonl`;
}

function writeSession(at: Date, entries: unknown[]): { dir: string; file: string } {
	const dir = mkdtempSync(join(tmpdir(), 'session-analytics-skill-'));
	const file = join(dir, fileNameFor(at));
	const lines = [
		{ type: 'session', id: 's', timestamp: at.toISOString(), cwd: '/tmp/proj' },
		...entries,
	];
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
	return { dir, file };
}

async function withSession<T>(
	at: Date,
	entries: unknown[],
	fn: (file: string) => Promise<T>,
): Promise<T> {
	const { dir, file } = writeSession(at, entries);
	try {
		return await fn(file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function msg(role: string, content: unknown) {
	return {
		type: 'message',
		id: `m-${role}-${Math.random()}`,
		parentId: null,
		timestamp: NOW.toISOString(),
		message: { role, content },
	};
}

function userText(text: string) {
	return msg('user', [{ type: 'text', text }]);
}

function skillMarker(name: string, location = INSTALLED) {
	return userText(`<skill name="${name}" location="${location}">body…</skill>`);
}

function readSkillCall(id: string, path: string) {
	return msg('assistant', [{ type: 'toolCall', id, name: 'read', arguments: { path } }]);
}

/** 任意工具调用 —— 用来验证非读类工具不会伪装成技能激活 */
function toolCall(id: string, name: string, args: Record<string, unknown>) {
	return msg('assistant', [{ type: 'toolCall', id, name, arguments: args }]);
}

function catalog(skills: Array<{ name: string; filePath: string; source: string }>) {
	return {
		type: 'custom',
		customType: 'skills-cache',
		data: {
			skills: skills.map((s) => ({
				name: s.name,
				filePath: s.filePath,
				sourceInfo: { source: s.source, scope: 'user' },
			})),
		},
	};
}

describe('session-analytics — skill 视图：解析判据', () => {
	it('显式 /skill: 标记计入激活次数', async () => {
		await withSession(
			daysAgo(1),
			[skillMarker('commit'), skillMarker('commit')],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.get('commit')).toBe(2);
			},
		);
	});

	it('文本中段出现的 marker 不计入（粘贴的格式说明 / 占位符）', async () => {
		await withSession(
			daysAgo(1),
			[
				userText(
					'技能注入格式如下：\n<skill name="fake">...</skill>\n字面占位符 <skill name="...">',
				),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.size).toBe(0);
			},
		);
	});

	it('同一会话里 marker 与目录校验读取是同一次激活，只计 1 次', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				skillMarker('commit'),
				readSkillCall('t1', INSTALLED),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.get('commit')).toBe(1);
			},
		);

		// marker 本身是精确次数：2 次 marker + 1 次读取仍是 2 次（并集，不叠加）
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				skillMarker('commit'),
				skillMarker('commit'),
				readSkillCall('t1', INSTALLED),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.get('commit')).toBe(2);
			},
		);
	});

	it('目录清单登记路径的读取计入一次（同一会话重复读取只计 1 次）', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', INSTALLED),
				// 压缩后重读同一份文件 —— 不该算“又用了一次”
				readSkillCall('t2', INSTALLED),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.get('commit')).toBe(1);
			},
		);
	});

	it('非读类工具的参数里出现安装路径不计入（edit/write/bash 不是技能激活）', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				toolCall('t1', 'write', { path: '/repo/notes.md', content: `see ${INSTALLED}` }),
				toolCall('t2', 'edit', { path: '/repo/notes.md', edits: [{ newText: INSTALLED }] }),
				toolCall('t3', 'bash', { command: `cp ${REPO_SOURCE} ${INSTALLED}` }),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.has('commit')).toBe(false);
				expect(parsed!.skillReadsUnverified).toBe(0);
			},
		);
	});

	it('非读类工具不产生未校验读取计数（无目录清单也不误报）', async () => {
		await withSession(
			daysAgo(1),
			[toolCall('t1', 'write', { path: '/repo/notes.md', content: INSTALLED })],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillReadsUnverified).toBe(0);
			},
		);
	});

	it('读取路径必须与目录清单路径完全相等（子串重合不算）', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', `/tmp/copy${INSTALLED}`),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.has('commit')).toBe(false);
			},
		);
	});

	it('仓库内技能源文件的读取不计入（路径不在目录清单里）', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', REPO_SOURCE),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.has('commit')).toBe(false);
			},
		);
	});

	it('缺目录清单时退化为 marker-only，并记录无法校验的读取次数', async () => {
		await withSession(
			daysAgo(1),
			[skillMarker('commit'), readSkillCall('t1', INSTALLED)],
			async (file) => {
				const parsed = await parseSessionFile(file);
				// marker 仍计入
				expect(parsed!.skillCalls.get('commit')).toBe(1);
				// 读取无法校验 → 不进 calls，但留下痕迹供 UI 标注
				expect(parsed!.skillReadsUnverified).toBe(1);
			},
		);
	});

	it('有目录清单时不会误报未校验读取', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', INSTALLED),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillReadsUnverified).toBe(0);
			},
		);
	});

	it('未登记路径的读取不计入激活，但留下可观测的未命中计数', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', REPO_SOURCE),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				// 判据不变：仓库源文件不算「加载技能」
				expect(parsed!.skillCalls.has('commit')).toBe(false);
				// 但不能再无痕：catalog 非空时也要能看到「有读取没对上」
				expect(parsed!.skillReadsUnmatched).toBe(1);
				// REPO_SOURCE 的父目录名也是 commit → 归类为「同名技能的其他副本」
				expect(parsed!.skillReadsOtherCopy).toBe(1);
			},
		);
	});

	it('父目录名不是已登记技能时只计未命中，不计入其他副本', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', '/repo/docs/skills/notes/SKILL.md'),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillReadsUnmatched).toBe(1);
				expect(parsed!.skillReadsOtherCopy).toBe(0);
			},
		);
	});

	it('相对路径按会话 cwd 解析后命中目录清单（不再无痕丢弃）', async () => {
		// writeSession 的 cwd 固定为 /tmp/proj
		const relative = '.pi/skills/commit/SKILL.md';
		await withSession(
			daysAgo(1),
			[
				catalog([
					{
						name: 'commit',
						filePath: '/tmp/proj/.pi/skills/commit/SKILL.md',
						source: 'local',
					},
				]),
				readSkillCall('t1', relative),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillCalls.get('commit')).toBe(1);
				expect(parsed!.skillReadsUnmatched).toBe(0);
			},
		);
	});

	it('来源从目录清单带出（npm 包 / 扩展 / 本地）', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([
					{ name: 'commit', filePath: INSTALLED, source: 'auto' },
					{ name: 'grilling', filePath: INSTALLED_GRIP, source: 'npm:pi-lens' },
				]),
				readSkillCall('t1', INSTALLED_GRIP),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillSources.get('grilling')).toEqual(new Set(['npm:pi-lens']));
				expect(parsed!.skillSources.get('commit')).toEqual(new Set(['auto']));
			},
		);
	});

	it('同名技能多来源时取并集，不因目录顺序丢来源', async () => {
		await withSession(
			daysAgo(1),
			[
				catalog([
					{ name: 'commit', filePath: INSTALLED, source: 'local' },
					{ name: 'commit', filePath: REPO_SOURCE, source: 'auto' },
				]),
				skillMarker('commit'),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.skillSources.get('commit')).toEqual(new Set(['auto', 'local']));
			},
		);
	});
});

describe('session-analytics — skill 视图：聚合与渲染', () => {
	async function fixture() {
		const a = await withSession(
			daysAgo(1),
			[
				catalog([
					{ name: 'commit', filePath: INSTALLED, source: 'auto' },
					{ name: 'grilling', filePath: INSTALLED_GRIP, source: 'extension:index' },
				]),
				skillMarker('commit'),
				readSkillCall('t1', INSTALLED_GRIP),
			],
			async (f) => parseSessionFile(f),
		);
		const b = await withSession(
			daysAgo(2),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				skillMarker('commit'),
				// 非技能工具调用：用来区分「工具调用总数」与「技能激活数」
				toolCall('b1', 'bash', { command: 'ls' }),
			],
			async (f) => parseSessionFile(f),
		);
		const noCatalog = await withSession(
			daysAgo(3),
			[readSkillCall('t9', INSTALLED)],
			async (f) => parseSessionFile(f),
		);
		return [a!, b!, noCatalog!];
	}

	function makeComponent(sessions: Awaited<ReturnType<typeof fixture>>) {
		const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
		const tui = { requestRender: () => {} } as never;
		return new BreakdownComponent(data, tui, () => {});
	}

	it('次数跨会话累加，会话口径每个会话只计 1 次', async () => {
		const sessions = await fixture();
		const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
		const range30 = data.ranges.get(30)!;
		expect(range30.skillCalls.get('commit')).toBe(2);
		expect(range30.skillSessions.get('commit')).toBe(2);
		expect(range30.skillSources.get('grilling')).toEqual(new Set(['extension:index']));
		// 日历 sess 亮度用的是「激活过技能的会话数」，不是当日会话总数：
		// 3 个会话里只有 a / b 有技能激活（noCatalog 只产生未校验读取）
		expect(range30.days.reduce((n, d) => n + d.sessionsWithSkill, 0)).toBe(2);
	});

	it('汇总无法校验的读取次数，供 UI 标注', async () => {
		const sessions = await fixture();
		const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
		expect(data.ranges.get(30)!.skillReadsUnverified).toBe(1);
	});

	it('汇总未命中的读取次数（含其他副本分档），供 UI 标注', async () => {
		const otherCopy = await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', REPO_SOURCE),
			],
			async (f) => parseSessionFile(f),
		);
		const unrelated = await withSession(
			daysAgo(2),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', '/repo/docs/notes/SKILL.md'),
			],
			async (f) => parseSessionFile(f),
		);

		const data = aggregateSessions(
			[otherCopy!, unrelated!],
			NOW,
			scanStatsOf([otherCopy!, unrelated!]),
		);
		const range30 = data.ranges.get(30)!;
		expect(range30.skillReadsUnmatched).toBe(2);
		expect(range30.skillReadsOtherCopy).toBe(1);
	});

	it('来源跨会话取并集并按字典序渲染，不依赖会话遍历顺序', async () => {
		const x = await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'local' }]),
				skillMarker('commit'),
			],
			async (f) => parseSessionFile(f),
		);
		const y = await withSession(
			daysAgo(2),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', INSTALLED),
			],
			async (f) => parseSessionFile(f),
		);

		// 同一数据、两种遍历顺序 → 同一结果
		for (const sessions of [
			[x!, y!],
			[y!, x!],
		]) {
			const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
			expect(data.ranges.get(30)!.skillSources.get('commit')).toEqual(
				new Set(['auto', 'local']),
			);
		}

		const component = makeComponent([y!, x!]);
		for (let i = 0; i < 5; i++) component.handleInput('j');
		expect(component.render(120).map(stripAnsi).join('\n')).toContain('auto,local');
	});

	it('切到 skill 视图后表头含 skill / calls / sess / source / first', async () => {
		const component = makeComponent(await fixture());
		// model → cwd → dow → tod → tool → skill
		for (let i = 0; i < 5; i++) component.handleInput('j');

		const plain = component.render(120).map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''));
		const header = plain.find((l) => l.startsWith('skill '));

		expect(header).toBeDefined();
		expect(header).toContain('calls');
		expect(header).toContain('sess');
		expect(header).toContain('source');
		expect(header).toContain('first');
	});

	it('表格列出真实技能名与来源', async () => {
		const component = makeComponent(await fixture());
		for (let i = 0; i < 5; i++) component.handleInput('j');

		const lines = component.render(120).join('\n');
		expect(lines).toContain('commit');
		expect(lines).toContain('grilling');
		expect(lines).toContain('extension:index');
		expect(lines).toContain('Top skills (30d palette):');
	});

	it('存在无法校验的读取时，汇总行显式标注 marker-only 退化', async () => {
		const component = makeComponent(await fixture());
		for (let i = 0; i < 5; i++) component.handleInput('j');

		const lines = component
			.render(120)
			.map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''))
			.join('\n');
		expect(lines).toContain('marker-only');
	});

	it('目录清单存在但有未命中读取时，汇总行显式标注未计入次数与其他副本分档', async () => {
		const otherCopy = await withSession(
			daysAgo(1),
			[
				catalog([{ name: 'commit', filePath: INSTALLED, source: 'auto' }]),
				readSkillCall('t1', REPO_SOURCE),
			],
			async (f) => parseSessionFile(f),
		);
		const component = makeComponent([otherCopy!]);
		for (let i = 0; i < 5; i++) component.handleInput('j');

		const lines = component
			.render(140)
			.map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''))
			.join('\n');
		expect(lines).toContain('1 次技能文件读取未登记于目录清单');
		expect(lines).toContain('其中 1 次为同名技能的其他副本');
		// 未命中不等于「缺目录清单」，不能复用 marker-only 文案
		expect(lines).not.toContain('marker-only');
	});

	it('skill 视图摘要行用技能激活数，不是工具调用总数', async () => {
		const component = makeComponent(await fixture());
		for (let i = 0; i < 5; i++) component.handleInput('j');
		component.handleInput('t'); // sess → calls

		const plain = component.render(120).map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''));
		const summaryLine = plain.find((l) => l.startsWith('Last 30 days:'));

		expect(summaryLine).toBeDefined();
		// 技能激活 3 次（commit ×2 + grilling ×1），工具调用只有 1 次（bash）
		expect(summaryLine).toContain('3 skill activations');
		expect(summaryLine).not.toContain('tool calls');
		expect(summaryLine).toContain('graph: skill activations/day');
	});

	it('calls 口径且窗口内零激活时如实报 0，不回退成会话亮度', async () => {
		const onlyChat = await withSession(daysAgo(1), [userText('hi')], async (f) =>
			parseSessionFile(f),
		);
		const component = makeComponent([onlyChat!]);
		for (let i = 0; i < 5; i++) component.handleInput('j');
		component.handleInput('t'); // sess → calls

		const plain = component.render(120).map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''));
		const summary = plain.find((l) => l.startsWith('Last 30 days:'));

		expect(summary).toBeDefined();
		expect(summary).toContain('0 skill activations');
		expect(summary).toContain('graph: skill activations/day');
		// 旧实现会回退到 sessions 亮度，但色相仍取空调用集 → 自相矛盾的“有亮度却空白”
		expect(summary).not.toContain('graph: sessions/day');
	});

	it('calls / sess 两口径在 80 与 120 列下的完整渲染入 snapshot', async () => {
		const component = makeComponent(await fixture());
		// model → cwd → dow → tod → tool → skill
		for (let i = 0; i < 5; i++) component.handleInput('j');

		const out: string[] = [];
		for (const metric of ['sess', 'calls'] as const) {
			for (const width of [80, 120]) {
				const raw = component.render(width);
				// 去 ANSI 会把选中态的粗体一起剥掉，先显式钉住“当前是哪个口径”
				expect(selectedLabels(raw), `${metric}/${width}`).toEqual(['30d', metric, 'skill']);
				out.push(`### skill / ${metric} / ${width}`);
				out.push(...raw.map(stripAnsi));
			}
			component.handleInput('\t');
		}

		expect(out.join('\n')).toMatchSnapshot();
	});

	it('窄屏走“图例放到图下方”分支时标题仍是 Top skills，不会错显成 Time of day', async () => {
		const component = makeComponent(await fixture());
		for (let i = 0; i < 5; i++) component.handleInput('j');

		// 图宽 23 + 分隔 2，40 列时 legendWidth = 15 < 22 → 走回退分支
		const plain = component.render(40).map(stripAnsi);
		expect(plain.join('\n')).toContain('Top skills (30d palette):');
		expect(plain.join('\n')).not.toContain('Time of day');
	});

	it('sess 口径下日历描述是 skill sessions/day，不是与摘要行同词的 sessions/day', async () => {
		const component = makeComponent(await fixture());
		for (let i = 0; i < 5; i++) component.handleInput('j');

		const summary = component
			.render(120)
			.map(stripAnsi)
			.find((l) => l.startsWith('Last 30 days:'));

		expect(summary).toBeDefined();
		expect(summary).toContain('graph: skill sessions/day');
		expect(summary).not.toContain('graph: sessions/day');
	});

	it('80 列与 120 列渲染都不超宽', async () => {
		const component = makeComponent(await fixture());
		for (let i = 0; i < 5; i++) component.handleInput('j');

		for (const width of [80, 120]) {
			for (const line of component.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});

	describe('翻页与排序（skill 表是另一份并行实现，需单独锁）', () => {
		/** 11 个技能：commit 用 2 次（3 天前），s00..s09 各 1 次（1 天前）。 */
		async function manySkills() {
			const recent = await withSession(
				daysAgo(1),
				Array.from({ length: 10 }, (_, i) => skillMarker(`s${String(i).padStart(2, '0')}`)),
				async (f) => parseSessionFile(f),
			);
			const busy = await withSession(
				daysAgo(3),
				[skillMarker('commit'), skillMarker('commit')],
				async (f) => parseSessionFile(f),
			);
			return [recent!, busy!];
		}

		function openSkillView(
			sessions: Parameters<typeof makeComponent>[0],
			metric: 'sess' | 'calls',
		) {
			const component = makeComponent(sessions);
			for (let i = 0; i < 5; i++) component.handleInput('j'); // model → … → skill
			if (metric === 'calls') component.handleInput('\t'); // sess → calls
			return component;
		}

		it('默认多到少：用得最多的排在最前', async () => {
			const component = openSkillView(await manySkills(), 'calls');
			expect(tableDataRows(component.render(120), 'skill')[0]).toBe('commit');
			expect(tableFooter(component.render(120))).toContain('sort: calls desc');
		});

		it('s 键倒过来：用得最少的排在最前', async () => {
			const component = openSkillView(await manySkills(), 'calls');
			component.handleInput('s');

			expect(tableDataRows(component.render(120), 'skill')[0]).not.toBe('commit');
			expect(tableFooter(component.render(120))).toContain('sort: calls asc');
		});

		it('PgDn 能看到 top-8 以外的技能，到底后夹取不越界', async () => {
			const component = openSkillView(await manySkills(), 'calls');
			expect(tableFooter(component.render(120))).toContain('rows 1-8 of 11');

			component.handleInput('\x1b[6~'); // PgDn；maxOffset = 11 - 8 = 3
			expect(tableFooter(component.render(120))).toContain('rows 4-11 of 11');
		});
	});
});
