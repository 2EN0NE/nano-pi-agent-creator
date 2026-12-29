/**
 * session-analytics — 版本维度（ADR-0165）
 *
 * 核心是「版本归属」：会话内快照条目（`session-analytics:versions`）把能力映射到版本，
 * 一次调用归属到它之前最近一条快照；没有快照/解析不到就是 `unknown`，内置工具是 `builtin`。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripAnsi } from '../../../src/tui-testing/index.js';
import { visibleWidth } from '@earendil-works/pi-tui';
import { selectedLabels } from '../helpers/session-analytics.ts';

import {
	aggregateSessions,
	BreakdownComponent,
	parseSessionFile,
	resolveVersionSnapshot,
	writeVersionSnapshotIfChanged,
} from '../../../extensions/observability/session-analytics/index.ts';
import { buildExportSnapshot } from '../../../extensions/observability/session-analytics/export/snapshot.ts';
import { renderBreakdownCsv } from '../../../extensions/observability/session-analytics/export/csv.ts';
import { buildRunMeta } from '../../../extensions/observability/session-analytics/export/meta.ts';
import {
	loadReportStyles,
	renderHtmlReport,
} from '../../../extensions/observability/session-analytics/export/html.ts';

const NOW = new Date(2026, 10, 3, 12, 0, 0);

function scanStatsOf(sessions: readonly unknown[]) {
	return { filesScanned: sessions.length, sessionsParsed: sessions.length };
}

function daysAgo(n: number): Date {
	return new Date(2026, 10, 3 - n, 12, 0, 0);
}

function fileNameFor(d: Date): string {
	return `${d.toISOString().replace(/[:.]/g, '-')}_version-test.jsonl`;
}

function msg(role: string, content: unknown, id = `m-${Math.random()}`) {
	return {
		type: 'message',
		id,
		parentId: null,
		timestamp: NOW.toISOString(),
		message: { role, content },
	};
}

function toolCall(id: string, name: string, args: Record<string, unknown> = {}) {
	return msg('assistant', [{ type: 'toolCall', id, name, arguments: args }]);
}

function toolResult(id: string, isError: boolean, toolName?: string) {
	return {
		type: 'message',
		id: `r-${id}`,
		parentId: null,
		timestamp: NOW.toISOString(),
		message: {
			role: 'toolResult',
			toolCallId: id,
			...(toolName ? { toolName } : {}),
			content: [{ type: 'text', text: 'ok' }],
			isError,
		},
	};
}

function errorResult(id: string, isError: boolean, toolName?: string) {
	return toolResult(id, isError, toolName);
}

function userSkillMarker(name: string, location = '/home/u/.pi/agent/skills/commit/SKILL.md') {
	return msg('user', [
		{ type: 'text', text: `<skill name="${name}" location="${location}">body…</skill>` },
	]);
}

interface SnapshotData {
	v?: number;
	tools: Record<string, { plugin?: string; version?: string }>;
	skills?: Record<string, { version?: string }>;
	builtins?: string[];
}

function versionSnapshot(data: SnapshotData, id = `snap-${Math.random()}`) {
	return {
		type: 'custom',
		customType: 'session-analytics:versions',
		id,
		parentId: null,
		timestamp: NOW.toISOString(),
		data: { v: 1, ...data },
	};
}

function writeSession(at: Date, entries: unknown[]): { dir: string; file: string } {
	const dir = mkdtempSync(join(tmpdir(), 'session-analytics-version-'));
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

describe('session-analytics — 版本快照：解析归属', () => {
	it('工具调用归属到它之前最近一条快照；快照之前的调用归 unknown', async () => {
		const entries = [
			toolCall('t1', 'lens_diagnostics'),
			versionSnapshot({
				tools: { lens_diagnostics: { plugin: '@zenone/pi-lens', version: '1.2.3' } },
			}),
			toolCall('t2', 'lens_diagnostics'),
			versionSnapshot({
				tools: { lens_diagnostics: { plugin: '@zenone/pi-lens', version: '1.3.0' } },
			}),
			toolCall('t3', 'lens_diagnostics'),
		];
		await withSession(daysAgo(1), entries, async (file) => {
			const parsed = (await parseSessionFile(file))!;
			const buckets = parsed.toolVersionCalls.get('lens_diagnostics');
			expect(buckets?.get('unknown')).toBe(1);
			expect(buckets?.get('1.2.3')).toBe(1);
			expect(buckets?.get('1.3.0')).toBe(1);
			// 合计口径不受影响
			expect(parsed.toolCalls.get('lens_diagnostics')).toBe(3);
		});
	});

	it('内置工具归 builtin 桶（快照的 builtins 名单）', async () => {
		const entries = [
			versionSnapshot({
				tools: { lens_diagnostics: { plugin: '@zenone/pi-lens', version: '1.2.3' } },
				builtins: ['bash', 'read'],
			}),
			toolCall('t1', 'bash'),
			toolCall('t2', 'lens_diagnostics'),
		];
		await withSession(daysAgo(1), entries, async (file) => {
			const parsed = (await parseSessionFile(file))!;
			expect(parsed.toolVersionCalls.get('bash')?.get('builtin')).toBe(1);
			expect(parsed.toolVersionCalls.get('lens_diagnostics')?.get('1.2.3')).toBe(1);
		});
	});

	it('toolResult 失败按发起调用的版本归属', async () => {
		const entries = [
			versionSnapshot({ tools: { foo: { plugin: '@zenone/pi-foo', version: '1.0.0' } } }),
			toolCall('t1', 'foo'),
			errorResult('t1', true),
			versionSnapshot({ tools: { foo: { plugin: '@zenone/pi-foo', version: '2.0.0' } } }),
			toolCall('t2', 'foo'),
			errorResult('t2', true),
		];
		await withSession(daysAgo(1), entries, async (file) => {
			const parsed = (await parseSessionFile(file))!;
			expect(parsed.toolVersionErrors.get('foo')?.get('1.0.0')).toBe(1);
			expect(parsed.toolVersionErrors.get('foo')?.get('2.0.0')).toBe(1);
		});
	});

	it('技能激活（/skill 标记）按技能版本归属；无快照归 unknown', async () => {
		const entries = [
			userSkillMarker('commit'),
			versionSnapshot({ tools: {}, skills: { commit: { version: '0.1.0' } } }),
			userSkillMarker('commit'),
		];
		await withSession(daysAgo(1), entries, async (file) => {
			const parsed = (await parseSessionFile(file))!;
			const buckets = parsed.skillVersionCalls.get('commit');
			expect(buckets?.get('unknown')).toBe(1);
			expect(buckets?.get('0.1.0')).toBe(1);
			expect(parsed.skillCalls.get('commit')).toBe(2);
		});
	});
});

describe('session-analytics — 版本快照：运行时解析', () => {
	function fakeFs(files: Record<string, string>) {
		return (p: string): string | null => files[p] ?? null;
	}

	it('工具版本取 package.json；builtin 进 builtins；解析不到记 unknown', () => {
		const fs = fakeFs({
			'/home/u/.pi/agent/ns/pi-lens/package.json': JSON.stringify({
				name: '@zenone/pi-lens',
				version: '1.2.3',
			}),
			'/home/u/.pi/agent/ns/pi-lens/src/index.ts': '// entry',
			// 若合成路径被按相对 cwd 解析，就会误读到这个文件
			'package.json': JSON.stringify({ name: 'cwd-pkg', version: '9.9.9' }),
		});
		const snapshot = resolveVersionSnapshot(
			[
				{
					name: 'lens_diagnostics',
					sourceInfo: { path: '/home/u/.pi/agent/ns/pi-lens/src/index.ts' },
				},
				{ name: 'bash', sourceInfo: { path: 'builtin:bash' } },
				{ name: 'mystery', sourceInfo: { path: '/opt/unknown-plugin/index.ts' } },
				{ name: 'inline_tool', sourceInfo: { path: '<inline:x>' } },
			],
			[],
			fs,
		);
		expect(snapshot.v).toBe(1);
		expect(snapshot.tools.lens_diagnostics).toEqual({
			plugin: '@zenone/pi-lens',
			version: '1.2.3',
		});
		expect(snapshot.builtins).toEqual(['bash']);
		expect(snapshot.tools.mystery).toEqual({ plugin: 'unknown', version: 'unknown' });
		// 合成路径不得相对 cwd 去读 package.json（即使 cwd 真有也会误归属）
		expect(snapshot.tools.inline_tool).toEqual({ plugin: 'unknown', version: 'unknown' });
	});

	it('技能版本取 SKILL.md frontmatter；内嵌技能回退宿主 package.json 版本', () => {
		const fs = fakeFs({
			'/home/u/.pi/agent/skills/commit/SKILL.md':
				'---\nname: commit\nversion: 0.4.0\n---\nbody',
			'/repo/extensions/meta/preset/skills/preset/SKILL.md': '---\nname: preset\n---\nbody',
			'/repo/extensions/meta/preset/package.json': JSON.stringify({
				name: '@zenone/pi-preset',
				version: '0.9.0',
			}),
		});
		const snapshot = resolveVersionSnapshot(
			[],
			[
				{
					name: 'commit',
					source: 'skill',
					sourceInfo: { path: '/home/u/.pi/agent/skills/commit/SKILL.md' },
				},
				{
					name: 'preset',
					source: 'skill',
					sourceInfo: { path: '/repo/extensions/meta/preset/skills/preset/SKILL.md' },
				},
				{ name: 'ghost', source: 'skill', sourceInfo: { path: '/nowhere/SKILL.md' } },
				{
					name: 'session-analytics',
					source: 'extension',
					sourceInfo: { path: '/whatever' },
				},
			],
			fs,
		);
		expect(snapshot.skills.commit).toEqual({ version: '0.4.0' });
		expect(snapshot.skills.preset).toEqual({ version: '0.9.0' });
		expect(snapshot.skills.ghost).toEqual({ version: 'unknown' });
		expect(Object.keys(snapshot.skills)).not.toContain('session-analytics');
	});
});

describe('session-analytics — 版本快照：聚合口径', () => {
	it('版本桶 calls/sess 各自累计；同一会话跨两版本时两个桶都计 sess（桶内去重）', async () => {
		const multi = await withSession(
			daysAgo(1),
			[
				versionSnapshot({ tools: { foo: { plugin: '@zenone/pi-foo', version: '1.0.0' } } }),
				toolCall('t1', 'foo'),
				toolCall('t2', 'foo'),
				errorResult('t1', true),
				versionSnapshot({ tools: { foo: { plugin: '@zenone/pi-foo', version: '2.0.0' } } }),
				toolCall('t3', 'foo'),
			],
			async (f) => parseSessionFile(f),
		);
		const other = await withSession(
			daysAgo(5),
			[
				versionSnapshot({ tools: { foo: { plugin: '@zenone/pi-foo', version: '1.0.0' } } }),
				toolCall('t4', 'foo'),
			],
			async (f) => parseSessionFile(f),
		);

		const data = aggregateSessions([multi!, other!], NOW, scanStatsOf([multi!, other!]));
		const range = data.ranges.get(30)!;

		// 折叠父行合计与未引入版本维度时一致
		expect(range.toolCalls.get('foo')).toBe(4);
		expect(range.toolSessions.get('foo')).toBe(2);
		expect(range.toolErrors.get('foo')).toBe(1);

		// 版本桶：1.0.0 = multi(2 次) + other(1 次)，两个会话都用过 1.0.0；2.0.0 = multi 1 次 / 1 会话
		expect(range.toolVersionCalls.get('foo')?.get('1.0.0')).toBe(3);
		expect(range.toolVersionSessions.get('foo')?.get('1.0.0')).toBe(2);
		expect(range.toolVersionCalls.get('foo')?.get('2.0.0')).toBe(1);
		expect(range.toolVersionSessions.get('foo')?.get('2.0.0')).toBe(1);
		// 错误归属到 1.0.0 桶
		expect(range.toolVersionErrors.get('foo')?.get('1.0.0')).toBe(1);
		expect(range.toolVersionErrors.get('foo')?.has('2.0.0')).toBe(false);

		// 首见按桶记录
		expect(data.toolVersionFirstDay.get(`foo\u00001.0.0`)).toBe(other!.dayKeyLocal);
		expect(data.toolVersionFirstDay.get(`foo\u00002.0.0`)).toBe(multi!.dayKeyLocal);
	});

	it('无快照会话的调用归 unknown 桶，会话口径分母不受影响', async () => {
		const legacy = await withSession(
			daysAgo(2),
			[toolCall('t1', 'foo'), toolCall('t2', 'bar')],
			async (f) => parseSessionFile(f),
		);
		const range = aggregateSessions([legacy!], NOW, scanStatsOf([legacy!])).ranges.get(30)!;
		expect(range.toolVersionCalls.get('foo')?.get('unknown')).toBe(1);
		expect(range.toolVersionSessions.get('bar')?.get('unknown')).toBe(1);
		expect(range.sessionsWithToolCalls).toBe(1);
	});

	it('技能版本桶：标记与目录校验读取在同桶取并集（max），不叠加成 2 次', async () => {
		const skillPath = '/home/u/.pi/agent/skills/commit/SKILL.md';
		const entries = [
			{
				type: 'custom',
				customType: 'skills-cache',
				data: {
					skills: [
						{
							name: 'commit',
							filePath: skillPath,
							sourceInfo: { source: 'auto', scope: 'user' },
						},
					],
				},
			},
			versionSnapshot({ tools: {}, skills: { commit: { version: '0.1.0' } } }),
			userSkillMarker('commit', skillPath),
			msg('assistant', [
				{ type: 'toolCall', id: 'r1', name: 'read', arguments: { path: skillPath } },
			]),
		];
		const parsed = await withSession(daysAgo(1), entries, async (f) => parseSessionFile(f));
		expect(parsed!.skillCalls.get('commit')).toBe(1);
		expect(parsed!.skillVersionCalls.get('commit')?.get('0.1.0')).toBe(1);

		const range = aggregateSessions([parsed!], NOW, scanStatsOf([parsed!])).ranges.get(30)!;
		expect(range.skillVersionCalls.get('commit')?.get('0.1.0')).toBe(1);
		expect(range.skillVersionSessions.get('commit')?.get('0.1.0')).toBe(1);
	});
});

function makeComponent(sessions: NonNullable<Awaited<ReturnType<typeof parseSessionFile>>>[]) {
	const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
	const tui = { requestRender: () => {} } as never;
	return new BreakdownComponent(data, tui, () => {});
}

function gotoView(component: BreakdownComponent, target: 'tool' | 'skill') {
	const order = ['model', 'cwd', 'dow', 'tod', 'tool', 'skill'];
	for (let i = 0; i < order.indexOf(target); i++) component.handleInput('j');
}

function plain(component: BreakdownComponent, width = 120): string[] {
	return component.render(width).map(stripAnsi);
}

/** 多版本工具夹具：foo 有 1.0.0（2 次，1 失败）与 2.0.0（1 次），另有单版本 bar 与内置 bash */
async function multiVersionFixture() {
	const recent = await withSession(
		daysAgo(1),
		[
			versionSnapshot({
				tools: {
					foo: { plugin: '@zenone/pi-foo', version: '1.0.0' },
					bar: { plugin: '@zenone/pi-bar', version: '0.2.0' },
				},
				builtins: ['bash'],
			}),
			toolCall('t1', 'foo'),
			toolCall('t2', 'foo'),
			errorResult('t1', true, 'foo'),
			toolCall('t3', 'bar'),
			toolCall('t4', 'bash'),
			versionSnapshot({
				tools: {
					foo: { plugin: '@zenone/pi-foo', version: '2.0.0' },
					bar: { plugin: '@zenone/pi-bar', version: '0.2.0' },
				},
				builtins: ['bash'],
			}),
			toolCall('t5', 'foo'),
		],
		async (f) => parseSessionFile(f),
	);
	const legacy = await withSession(
		daysAgo(8),
		[toolCall('t6', 'bash'), toolCall('t7', 'foo')],
		async (f) => parseSessionFile(f),
	);
	return [recent!, legacy!];
}

describe('session-analytics — 版本维度：TUI 折叠与展开', () => {
	it('多版本非内置工具行前有 +；单版本与内置工具没有 +', async () => {
		const component = makeComponent(await multiVersionFixture());
		gotoView(component, 'tool');
		const lines = plain(component);

		expect(lines.some((l) => /^\s*\+ foo\s/.test(l))).toBe(true);
		// bar 只有 0.2.0 一个桶；bash 是内置（builtin + legacy unknown 混桶也不拆）
		expect(lines.some((l) => /^\s*\+ bar\s/.test(l))).toBe(false);
		expect(lines.some((l) => /^\s*\+ bash\s/.test(l))).toBe(false);
		expect(lines.some((l) => /^\s*bar\s{2,}/.test(l))).toBe(true);
		expect(lines.some((l) => /^\s*bash\s{2,}/.test(l))).toBe(true);
	});

	it('空格展开后出现 - foo 与 @版本子行（带各自数值），再按空格收起', async () => {
		const component = makeComponent(await multiVersionFixture());
		gotoView(component, 'tool');

		component.handleInput('\r');
		const expanded = plain(component);
		expect(expanded.some((l) => /^\s*- foo\s/.test(l))).toBe(true);
		const v1 = expanded.find((l) => l.trimStart().startsWith('@1.0.0'));
		const v2 = expanded.find((l) => l.trimStart().startsWith('@2.0.0'));
		expect(v1).toBeDefined();
		expect(v2).toBeDefined();
		// 1.0.0：2 次调用 / 1 会话 / 1 失败 → 50%；2.0.0：1 次 / 1 会话 / 0%
		expect(v1).toMatch(/@1\.0\.0\s+2\s+1\s+50%/);
		expect(v2).toMatch(/@2\.0\.0\s+1\s+1\s+0%/);
		// 旧的 legacy 调用进 unknown 桶
		expect(expanded.find((l) => l.trimStart().startsWith('@unknown'))).toBeDefined();
		// 父行保留合计（recent 3 次 + legacy 1 次 = 4 次 / 2 会话）
		expect(expanded.some((l) => /^\s*- foo\s+4\s+2\s/.test(l))).toBe(true);

		component.handleInput('\r');
		const collapsed = plain(component);
		expect(collapsed.some((l) => l.trimStart().startsWith('@1.0.0'))).toBe(false);
		expect(collapsed.some((l) => /^\s*\+ foo\s+4\s+2\s/.test(l))).toBe(true);
	});

	it('footer 两种形态都提示 Enter 展开 / Enter 收起', async () => {
		const component = makeComponent(await multiVersionFixture());
		gotoView(component, 'tool');

		const collapsed = plain(component).join('\n');
		expect(collapsed).toContain('Enter 展开');

		component.handleInput('\r');
		const expanded = plain(component).join('\n');
		expect(expanded).toContain('Enter 收起');
	});

	it('无可展开行（都是单桶）时不显示 space 提示，且空格不改变展示', async () => {
		const single = await withSession(
			daysAgo(1),
			[toolCall('t1', 'bash'), toolCall('t2', 'foo')],
			async (f) => parseSessionFile(f),
		);
		const component = makeComponent([single!]);
		gotoView(component, 'tool');
		const before = plain(component).join('\n');
		expect(before).not.toContain('Enter 展开');
		component.handleInput('\r');
		expect(plain(component).join('\n')).toBe(before);
	});

	it('展开后渲染仍不超宽（80 与 120 列），且不截断版本号', async () => {
		const component = makeComponent(await multiVersionFixture());
		gotoView(component, 'tool');
		component.handleInput('\r');

		for (const width of [80, 120]) {
			const lines = component.render(width);
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
			const joined = lines.map(stripAnsi).join('\n');
			expect(joined).toContain('@1.0.0');
			expect(joined).toContain('@2.0.0');
		}
	});
});

describe('session-analytics — 版本快照：写入与去重', () => {
	it('首次写一条；分支上已有相同快照时不追加；版本变化后才追加', () => {
		const dir = mkdtempSync(join(tmpdir(), 'session-analytics-snap-'));
		try {
			const extDir = join(dir, 'pi-foo');
			mkdirSync(extDir, { recursive: true });
			const pkgPath = join(extDir, 'package.json');
			const entryPath = join(extDir, 'index.ts');
			writeFileSync(pkgPath, JSON.stringify({ name: '@zenone/pi-foo', version: '1.0.0' }));
			writeFileSync(entryPath, '');

			const tools = [
				{ name: 'foo', sourceInfo: { path: entryPath } },
				{ name: 'bash', sourceInfo: { path: 'builtin:bash' } },
			];
			const appended: Array<{ customType: string; data: any }> = [];
			const branch: unknown[] = [];
			const pi = {
				getAllTools: () => tools,
				getCommands: () => [],
				appendEntry: (customType: string, data?: unknown) => {
					appended.push({ customType, data });
					branch.push({ type: 'custom', customType, data });
				},
			} as never;

			writeVersionSnapshotIfChanged(pi, branch);
			expect(appended).toHaveLength(1);
			expect(appended[0]!.customType).toBe('session-analytics:versions');
			expect(appended[0]!.data.builtins).toEqual(['bash']);
			expect(appended[0]!.data.tools.foo.version).toBe('1.0.0');

			// 同版本 /reload：内容相同，不追加
			writeVersionSnapshotIfChanged(pi, branch);
			expect(appended).toHaveLength(1);

			// 版本变化后才追加新快照
			writeFileSync(pkgPath, JSON.stringify({ name: '@zenone/pi-foo', version: '1.1.0' }));
			writeVersionSnapshotIfChanged(pi, branch);
			expect(appended).toHaveLength(2);
			expect(appended[1]!.data.tools.foo.version).toBe('1.1.0');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('解析失败与写入失败都不抛出（不影响会话启动）', () => {
		const throwingResolve = {
			getAllTools: () => {
				throw new Error('boom');
			},
			getCommands: () => [],
			appendEntry: () => {},
		} as never;
		expect(() => writeVersionSnapshotIfChanged(throwingResolve, [])).not.toThrow();

		const throwingAppend = {
			getAllTools: () => [],
			getCommands: () => [],
			appendEntry: () => {
				throw new Error('append boom');
			},
		} as never;
		expect(() => writeVersionSnapshotIfChanged(throwingAppend, [])).not.toThrow();
	});
});

describe('session-analytics — skill 视图的版本维度', () => {
	const SKILL_PATH = '/home/u/.pi/agent/skills/commit/SKILL.md';

	async function skillVersionFixture() {
		const catalog = {
			type: 'custom',
			customType: 'skills-cache',
			data: {
				skills: [
					{
						name: 'commit',
						filePath: SKILL_PATH,
						sourceInfo: { source: 'auto', scope: 'user' },
					},
				],
			},
		};
		const recent = await withSession(
			daysAgo(1),
			[
				catalog,
				versionSnapshot({ tools: {}, skills: { commit: { version: '0.1.0' } } }),
				userSkillMarker('commit', SKILL_PATH),
				versionSnapshot({ tools: {}, skills: { commit: { version: '0.2.0' } } }),
				userSkillMarker('commit', SKILL_PATH),
			],
			async (f) => parseSessionFile(f),
		);
		const legacy = await withSession(
			daysAgo(5),
			[catalog, userSkillMarker('commit', SKILL_PATH)],
			async (f) => parseSessionFile(f),
		);
		return [recent!, legacy!];
	}

	it('多版本技能行前有 +，空格展开出现 @版本 子行并保留父行合计', async () => {
		const component = makeComponent(await skillVersionFixture());
		gotoView(component, 'skill');

		const collapsed = plain(component);
		expect(collapsed.some((l) => /^\s*\+ commit\s/.test(l))).toBe(true);
		expect(collapsed.join('\n')).toContain('Enter 展开');

		component.handleInput('\r');
		const expanded = plain(component);
		expect(expanded.some((l) => /^\s*- commit\s+3\s+2\s/.test(l))).toBe(true);
		expect(expanded.find((l) => l.trimStart().startsWith('@0.1.0'))).toBeDefined();
		expect(expanded.find((l) => l.trimStart().startsWith('@0.2.0'))).toBeDefined();
		expect(expanded.find((l) => l.trimStart().startsWith('@unknown'))).toBeDefined();
		expect(expanded.join('\n')).toContain('Enter 收起');
	});

	it('单版本技能行不带 +（与现状一致）', async () => {
		const session = await withSession(
			daysAgo(1),
			[
				{
					type: 'custom',
					customType: 'skills-cache',
					data: {
						skills: [
							{
								name: 'commit',
								filePath: SKILL_PATH,
								sourceInfo: { source: 'auto', scope: 'user' },
							},
						],
					},
				},
				versionSnapshot({ tools: {}, skills: { commit: { version: '0.1.0' } } }),
				userSkillMarker('commit', SKILL_PATH),
			],
			async (f) => parseSessionFile(f),
		);
		const component = makeComponent([session!]);
		gotoView(component, 'skill');
		const lines = plain(component);
		expect(lines.some((l) => /^\s*\+ commit\s/.test(l))).toBe(false);
		expect(lines.some((l) => /^\s*commit\s{2,}/.test(l))).toBe(true);
		expect(lines.join('\n')).not.toContain('Enter 展开');
	});

	it('展开开关在 tool 与 skill 视图之间共用（切换视图沿用展开态）', async () => {
		const component = makeComponent(await multiVersionFixture());
		gotoView(component, 'tool');
		component.handleInput('\r');
		expect(plain(component).some((l) => /^\s*- foo\s/.test(l))).toBe(true);
		// tool → skill（j 一次）
		component.handleInput('j');
		// 该夹具没有技能，回到 tool 视图验证状态仍在
		component.handleInput('k');
		expect(plain(component).some((l) => /^\s*- foo\s/.test(l))).toBe(true);
	});
});

describe('session-analytics — 导出的版本维度', () => {
	async function exportFixture() {
		const sessions = await multiVersionFixture();
		const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
		const snap = buildExportSnapshot(data);
		const meta = buildRunMeta(data, snap, {
			exportedAt: NOW,
			sessionsRoot: '/s',
			pluginVersion: '1.0.0',
			piVersion: '1.0.0',
			files: [],
		});
		const html = renderHtmlReport(snap, meta, loadReportStyles());
		return { data, snap, html };
	}

	function csvCells(snap: ReturnType<typeof buildExportSnapshot>): string[][] {
		return renderBreakdownCsv(snap)
			.trim()
			.split('\n')
			.map((l) => l.split(','));
	}

	it('breakdown.csv 六列：tool 行按版本桶展开，各桶之和 = 折叠父行合计', async () => {
		const { snap } = await exportFixture();
		const rows = csvCells(snap);
		expect(rows[0]).toEqual(['window', 'view', 'key', 'version', 'metric', 'value']);

		const toolRows = rows.filter(
			(r) => r[0] === '30' && r[1] === 'tool' && r[2] === 'foo' && r[4] === 'calls',
		);
		expect(toolRows.map((r) => [r[3], Number(r[5])]).sort()).toEqual([
			['1.0.0', 2],
			['2.0.0', 1],
			['unknown', 1],
		]);
		// 非能力视图 version 列留空
		expect(rows.filter((r) => r[1] === 'model').every((r) => r[3] === '')).toBe(true);
	});

	it('内置工具显式填 builtin；无快照会话的工具显式填 unknown', async () => {
		const { snap } = await exportFixture();
		const rows = csvCells(snap);
		const bashCalls = rows.filter(
			(r) => r[0] === '30' && r[1] === 'tool' && r[2] === 'bash' && r[4] === 'calls',
		);
		expect(bashCalls.map((r) => r[3]).sort()).toEqual(['builtin', 'unknown']);
		const barCalls = rows.filter(
			(r) => r[0] === '30' && r[1] === 'tool' && r[2] === 'bar' && r[4] === 'calls',
		);
		expect(barCalls).toHaveLength(1);
		expect(barCalls[0]![3]).toBe('0.2.0');
	});

	it('index.html 静态展开全部版本行（零 JS，带 data-version 标识与父行合计）', async () => {
		const { html } = await exportFixture();
		const toolTable = html
			.split('<table data-window="30" data-view="tool">')[1]!
			.split('</table>')[0]!;

		expect(toolTable).toContain('data-key="foo" data-version="1.0.0"');
		expect(toolTable).toContain('data-key="foo" data-version="2.0.0"');
		expect(toolTable).toContain('data-key="foo" data-version="unknown"');
		expect(toolTable).toContain('>@1.0.0<');

		// 父行合计 = 各版本桶之和（foo calls: 2 + 1 + 1 = 4）
		const parentRow = toolTable.split('<tr ').find((r) => r.startsWith('data-key="foo">'))!;
		expect(parentRow).toContain('data-metric="calls">4<');
		expect(html).not.toMatch(/<script/i);
	});
});

describe('session-analytics — 版本维度：窄屏提示与渲染快照', () => {
	it('compact（短屏）形态的 footer 也提示 Enter 展开 / Enter 收起', async () => {
		const sessions = await multiVersionFixture();
		const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
		const tui = { requestRender: () => {}, terminal: { rows: 24 } } as never;
		const component = new BreakdownComponent(data, tui, () => {});
		gotoView(component, 'tool');

		expect(plain(component).join('\n')).toContain('Enter 展开');
		component.handleInput('\r');
		expect(plain(component).join('\n')).toContain('Enter 收起');
	});

	it('折叠与展开的完整渲染入 snapshot（80 / 120 列）', async () => {
		const component = makeComponent(await multiVersionFixture());
		gotoView(component, 'tool');

		const out: string[] = [];
		for (const expanded of [false, true]) {
			if (expanded) component.handleInput('\r');
			for (const width of [80, 120]) {
				const raw = component.render(width);
				expect(selectedLabels(raw)).toEqual(['30d', 'sess', 'tool']);
				out.push(`### tool / ${expanded ? 'expanded' : 'collapsed'} / ${width}`);
				out.push(...raw.map(stripAnsi));
			}
		}
		expect(out.join('\n')).toMatchSnapshot();
	});
});
