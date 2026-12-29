import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import * as sched from '../../../extensions/meta/pi-schedule/api.js';
import {
	PANEL_ROWS,
	applySpecFieldEdit,
	describeSpec,
	formatNextTrigger,
	openSchedulePanel,
} from '../../../extensions/meta/pi-schedule/ui.ts';

const roots: string[] = [];
function tempDir(prefix = 'pi-schedule-panel-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}
afterEach(() => {
	while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const CTRL_SHIFT_O = '\x1b[111;6u';
const ESC = '\x1b';
const ENTER = '\r';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const TAB = '\t';
const RIGHT = '\x1b[C';
const LEFT = '\x1b[D';

const NOW = new Date('2026-12-30T01:00:00.000Z');

function makeTheme() {
	const colorCalls: Array<{ color: string; text: string }> = [];
	const theme = {
		fg: (color: string, text: string) => {
			colorCalls.push({ color, text });
			return text;
		},
		bold: (text: string) => text,
		bg: (_c: string, text: string) => text,
	};
	return { theme, colorCalls };
}

function makePi(discovered: Array<Record<string, unknown>>, skills: string[] = []) {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const pi = {
		events: {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
			emit: (name: string, arg: unknown) => {
				for (const fn of handlers.get(name) ?? []) fn(arg);
			},
		},
		getCommands: () =>
			skills.map((name) => ({ name, source: 'skill' as const, description: '' })),
	};
	for (const task of discovered) {
		pi.events.on('pi-schedule:discover', (reply: unknown) => {
			(reply as (task: unknown) => void)(task);
		});
	}
	return pi;
}

interface HarnessOptions {
	root: string;
	pi: unknown;
	deps?: Record<string, unknown>;
	envSource?: Record<string, string | undefined>;
	now?: () => Date;
	inputQueue?: Array<string | undefined>;
}

function createHarness(options: HarnessOptions) {
	let component: any = null;
	let finished = false;
	const inputTitles: string[] = [];
	const inputQueue = [...(options.inputQueue ?? [])];
	const { theme, colorCalls } = makeTheme();
	const tui = { requestRender() {}, terminal: { rows: 30 } };
	const ctx = {
		mode: 'tui',
		ui: {
			custom: (factory: (...args: unknown[]) => unknown) =>
				new Promise((resolve) => {
					component = factory(tui, theme, {}, resolve);
				}),
			notify: () => {},
			confirm: async () => true,
			input: async (title: string) => {
				inputTitles.push(title);
				return inputQueue.shift();
			},
			getEditorText: () => '',
			setEditorText: () => {},
		},
	};
	const settled = openSchedulePanel({
		ctx: ctx as never,
		pi: options.pi as never,
		root: options.root,
		deps: options.deps as never,
		envSource: options.envSource ?? {},
		now: options.now ?? (() => NOW),
	}).then(() => {
		finished = true;
	});
	const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
	const flush = async () => {
		for (let i = 0; i < 12; i += 1) await Promise.resolve();
	};
	return {
		colorCalls,
		inputTitles,
		queueInput: (value: string | undefined) => inputQueue.push(value),
		get component() {
			return component;
		},
		get finished() {
			return finished;
		},
		settled,
		tick,
		flush,
		press(data: string) {
			component.handleInput(data);
		},
		raw(width = 120): string[] {
			return component.render(width) as string[];
		},
		render(width = 120): string {
			return (component.render(width) as string[]).map(stripAnsi).join('\n');
		},
		lines(width = 120): string[] {
			return (component.render(width) as string[]).map(stripAnsi);
		},
		async open() {
			await tick();
		},
		async close() {
			if (!finished) {
				component.handleInput(ESC);
				await flush();
			}
		},
	};
}

async function openPanel(options: HarnessOptions) {
	const harness = createHarness(options);
	await harness.open();
	return harness;
}

const baseTask = (overrides: Record<string, unknown> = {}) => ({
	taskId: 'demo-task',
	plugin: 'demo',
	label: '演示任务',
	description: '演示用',
	spec: { kind: 'window', start: '03:00', end: '04:00', intervalMinutes: 60 },
	envNames: [],
	entry: { command: ['/usr/bin/node', '/tmp/x.mjs'] },
	...overrides,
});

const linuxExec = (getCrontab: () => string, setCrontab: (v: string) => void) => {
	return (cmd: string, args: string[], stdin?: string) => {
		if (cmd === 'crontab' && args[0] === '-l')
			return { ok: true, stdout: getCrontab(), stderr: '' };
		if (cmd === 'crontab' && args[0] === '-') {
			setCrontab(stdin ?? '');
			return { ok: true, stdout: '', stderr: '' };
		}
		return { ok: true, stdout: '', stderr: '' };
	};
};

describe('pi-schedule /schedule 面板（Master-Detail 两级）', () => {
	it('合并 discover 与登记表：未加载标注、凭证缺失、本机时区时间', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		sched.upsertTask(
			{
				taskId: 'orphan-task',
				plugin: 'legacy-plugin',
				label: '残留任务',
				description: '插件当前未加载',
				spec: { kind: 'window', start: '03:00', end: '04:00' },
				envNames: [],
				osLabel: sched.defaultOsLabel('orphan-task'),
				entry: { command: ['/usr/bin/node', '/tmp/x.mjs'] },
			},
			root,
		);
		sched.recordTaskRun(
			'orphan-task',
			{ at: '2026-12-27T19:00:00.000Z', status: 'ok', reason: 'ok' },
			root,
		);
		const pi = makePi([
			{
				taskId: 'demo-task',
				plugin: 'pi-sleep-memory',
				label: '夜间记忆整理',
				description: '整理采集材料',
				spec: { kind: 'window', start: '03:00', end: '06:00' },
				envNames: ['CLI_PROXY_KEY'],
				entry: { command: ['/usr/bin/node', '/tmp/cli.mjs', 'run', '--scheduled'] },
			},
		]);
		const h = await openPanel({
			root,
			pi,
			deps: {
				platform: 'linux',
				env: {},
				home,
				uid: 501,
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		const text = h.render(120);
		expect(text).toContain('pi-schedule');
		expect(text).toContain('总闸');
		expect(text).toContain('pi-sleep-memory · 夜间记忆整理');
		expect(text).toContain('legacy-plugin · 残留任务（插件未加载）');
		// 本机时区（vitest TZ=UTC）：19:00Z 显示 12-27 19:00
		expect(text).toContain('12-27 19:00');
		// 选中第二项后页脚上下文显示该任务凭证缺失
		h.press(DOWN);
		expect(h.render(120)).toContain('缺 CLI_PROXY_KEY');
		await h.close();
	});

	it('render 只读缓存：重复渲染不重复触发 OS 探活子进程', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		let execCalls = 0;
		const h = await openPanel({
			root,
			pi: makePi([baseTask({ taskId: 'cached-task', label: '缓存任务' })]),
			deps: {
				platform: 'linux',
				env: {},
				home,
				uid: 501,
				exec: () => {
					execCalls += 1;
					return { ok: false, status: 1, stdout: '', stderr: 'no crontab' };
				},
			},
		});
		const callsAfterOpen = execCalls;
		expect(callsAfterOpen).toBeGreaterThan(0);
		h.render(120);
		h.render(120);
		h.press(DOWN);
		h.render(120);
		expect(execCalls).toBe(callsAfterOpen);
		await h.close();
	});

	it('全视图行数恒定 20 行，80/120 双宽度不超宽', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		let crontab = '';
		const pi = makePi([
			{
				...baseTask({ envNames: ['DEMO_SECRET'] }),
				label: '演示任务',
			},
		]);
		const h = await openPanel({
			root,
			pi,
			deps: {
				platform: 'linux',
				env: {},
				home,
				uid: 501,
				exec: linuxExec(
					() => crontab,
					(v) => (crontab = v),
				),
			},
			envSource: { DEMO_SECRET: 'x' },
		});
		const check = () => {
			for (const width of [80, 120]) {
				const raw = h.raw(width);
				expect(raw.length).toBe(PANEL_ROWS);
				assertWithinWidth(raw, width);
			}
		};
		check(); // list
		h.press(ENTER); // detail overview
		check();
		h.press(TAB); // rules
		check();
		h.press(TAB); // history
		check();
		h.press(TAB); // back to overview
		h.press(SPACE()); // stop choice modal
		check();
		h.press(ESC); // cancel modal
		h.press(UP); // overview registered: first action = register
		h.press(ENTER); // confirm modal
		check();
		h.press(ESC);
		h.press('?'); // help overlay
		const help = h.raw(120);
		expect(help.length).toBeLessThanOrEqual(PANEL_ROWS + 1);
		assertWithinWidth(help, 120);
		// empty state
		const empty = await openPanel({
			root: tempDir(),
			pi: makePi([]),
			deps: {
				platform: 'linux',
				env: {},
				home,
				uid: 501,
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		for (const width of [80, 120]) {
			expect(empty.raw(width).length).toBe(PANEL_ROWS);
			assertWithinWidth(empty.raw(width), width);
		}
		await empty.close();
		await h.close();
	});

	it('固定三行页脚（说明/当前/键位）含 ? 帮助；? 呼出真实命令含 /schedule audit', async () => {
		const root = tempDir();
		const h = await openPanel({
			root,
			pi: makePi([baseTask()]),
			deps: {
				platform: 'linux',
				env: {},
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		const lines = h.lines(120);
		// 0 top, 1 header, 2 sep, 3..14 content, 15 sep, 16..18 footer, 19 bottom
		expect(lines[16]).toContain('说明：');
		expect(lines[17]).toContain('当前：');
		expect(lines[18]).toContain('? 帮助');
		expect(lines[18]).toContain('Enter');
		expect(lines[18]).toContain('Space');
		h.press('?');
		const help = h.render(120);
		expect(help).toContain('/schedule');
		expect(help).toContain('/schedule audit');
		expect(help).toContain('Esc 返回');
		h.press(ESC);
		expect(h.render(120)).toContain('说明：');
		await h.close();
	});

	it('条目行不含操作提示；无 emoji / 方角 / 竖线 / 硬编码 ANSI', async () => {
		const root = tempDir();
		const h = await openPanel({
			root,
			pi: makePi([baseTask()]),
			deps: {
				platform: 'linux',
				env: {},
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		const lines = h.lines(120);
		for (const row of lines.slice(3, 15)) {
			expect(row).not.toContain('Enter 编辑');
			expect(row).not.toContain('按 e');
			expect(row).not.toMatch(/[┌┐└┘╭╮╰╯│✓✗✅❌📋⭐]/);
		}
		const raw = h.raw(120).join('\n');
		// 无硬编码 ANSI（主题 mock 不输出颜色）
		expect(raw).not.toContain('\x1b[');
		await h.close();
	});

	it('Enter 与 Space 严格分键：三态流转、闹钟式单次跳过到期自愈、g 总闸', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		let crontab = '';
		const pi = makePi([baseTask()]);
		const h = await openPanel({
			root,
			pi,
			deps: {
				platform: 'linux',
				env: {},
				home,
				uid: 501,
				exec: linuxExec(
					() => crontab,
					(v) => (crontab = v),
				),
			},
		});
		// Enter 进入详情不改变开关状态
		h.press(ENTER);
		expect(sched.readGate(root).tasks).toEqual({});
		expect(h.render(120)).toContain('概览与运维');
		h.press(ESC);
		expect(h.render(120)).toContain('总闸：');

		// Space → 关停二选一，默认不写盘
		h.press(' ');
		const modal = h.render(120);
		expect(modal).toContain('只跳过下一次');
		expect(modal).toContain('以后都关闭');
		expect(sched.readGate(root).skipUntil).toEqual({});
		// Esc 取消
		h.press(ESC);
		expect(h.render(120)).not.toContain('只跳过下一次');

		// Space → Enter 选择「只跳过下一次」→ 写入 skipUntil，显示 [~]
		h.press(' ');
		h.press(ENTER);
		expect(sched.readGate(root).skipUntil['demo-task']).toBe('2026-12-30T04:00:00.000Z');
		expect(h.render(120)).toContain('[~]');
		// 到期后自动恢复允许（只读比对）
		expect(
			sched.checkScheduleGate('demo-task', root, { now: '2026-12-30T04:00:00.000Z' }),
		).toEqual({ allowed: true, reason: 'ok' });

		// 单次跳过态 Space → 选项为「恢复下一次运行 / 以后都关闭」
		h.press(' ');
		const modal2 = h.render(120);
		expect(modal2).toContain('恢复下一次运行');
		expect(modal2).toContain('以后都关闭');
		// 选「以后都关闭」
		h.press(DOWN);
		h.press(ENTER);
		expect(sched.readGate(root).tasks['demo-task']).toBe(false);
		expect(sched.readGate(root).skipUntil).toEqual({});
		expect(h.render(120)).toContain('[ ]');

		// 持续停用态 Space → 一键恢复
		h.press(' ');
		expect(sched.readGate(root).tasks['demo-task']).toBe(true);
		expect(h.render(120)).toContain('[x]');

		// g 切总闸
		h.press('g');
		expect(sched.readGate(root).global).toBe(false);
		const off = h.render(120);
		expect(off).toContain('总闸：[关]');
		expect(off).not.toContain('[x]');
		h.press('g');
		expect(sched.readGate(root).global).toBe(true);
		await h.close();
	});

	it('关闭面板会取消挂起的首次刷新定时器（关闭后不再 spawn OS 探活）', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-close-home-');
		let execCalls = 0;
		const h = createHarness({
			root,
			pi: makePi([]),
			deps: {
				platform: 'linux',
				env: {},
				home,
				exec: () => {
					execCalls += 1;
					return { ok: false, status: 1, stdout: '', stderr: 'no crontab' };
				},
			},
		});
		expect(h.render(120)).toContain('正在读取调度状态');
		h.press(ESC);
		await h.tick();
		expect(execCalls).toBe(0);
	});

	it('Linux 下多个任务共用一份 crontab 快照（不按任务数重复回读）', async () => {
		const root = tempDir();
		let crontabReads = 0;
		const h = await openPanel({
			root,
			pi: makePi([
				baseTask({ taskId: 'task-a', label: '任务 A' }),
				baseTask({ taskId: 'task-b', label: '任务 B' }),
			]),
			deps: {
				platform: 'linux',
				env: {},
				exec: (cmd: string, args: string[]) => {
					if (cmd === 'crontab' && args[0] === '-l') {
						crontabReads += 1;
						return {
							ok: false,
							status: 1,
							stdout: '',
							stderr: 'no crontab for tester',
						};
					}
					return { ok: true, stdout: '', stderr: '' };
				},
			},
		});
		expect(crontabReads).toBe(1);
		expect(h.render(120)).toContain('OS 未注册');
		expect(crontabReads).toBe(1);
		await h.close();
	});

	it('功能顺序说明中带统一入口：/schedule 与 /schedule audit 在帮助下只回填不执行', async () => {
		const root = tempDir();
		const inserted: string[] = [];
		let closed = 0;
		let component: any = null;
		const { theme } = makeTheme();
		const tui = { requestRender() {}, terminal: { rows: 30 } };
		const ctx = {
			mode: 'tui',
			ui: {
				custom: (factory: (...args: unknown[]) => unknown) =>
					new Promise((resolve) => {
						component = factory(tui, theme, {}, (action: unknown) => {
							closed += 1;
							resolve(action);
						});
					}),
				notify: () => {},
				confirm: async () => true,
				input: async () => undefined,
				getEditorText: () => '',
				setEditorText: (text: string) => inserted.push(text),
			},
		};
		void openSchedulePanel({
			ctx: ctx as never,
			pi: makePi([]) as never,
			root,
			deps: {
				platform: 'linux',
				env: {},
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		component.handleInput('?');
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		// 回填 audit 命令并关闭面板（不自动执行）
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(inserted).toEqual(['/schedule audit ']);
		expect(closed).toBe(1);
	});

	it('空态技能可见性两态给出可执行指引', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		const without = await openPanel({
			root,
			pi: makePi([]),
			deps: {
				platform: 'linux',
				env: {},
				home,
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		expect(without.render(120)).toContain('未检测到 pi-schedule 技能');
		expect(without.render(120)).toContain('/schedule audit');
		await without.close();

		const withSkill = await openPanel({
			root: tempDir(),
			pi: makePi([], ['skill:pi-schedule']),
			deps: {
				platform: 'linux',
				env: {},
				home,
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		expect(withSkill.render(120)).toContain('已检测到 pi-schedule 技能');
		await withSkill.close();
	});
});

function SPACE() {
	return ' ';
}

describe('pi-schedule /schedule 规则 Tab 与运行记录 Tab', () => {
	it('规则字段编辑：标题含当前值、空回车保留原值、校验非法输入', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		let crontab = '';
		const h = createHarness({
			root,
			pi: makePi([baseTask()]),
			deps: {
				platform: 'linux',
				env: {},
				home,
				uid: 501,
				exec: linuxExec(
					() => crontab,
					(v) => (crontab = v),
				),
			},
			inputQueue: [''],
		});
		await h.open();
		h.press(ENTER); // detail
		h.press(TAB); // rules
		expect(h.render(120)).toContain('规则来源：插件默认规则');
		expect(h.render(120)).toContain('开始时间：03:00');
		h.press(ENTER); // edit 开始时间
		await h.tick();
		expect(h.inputTitles[0]).toContain('当前：03:00');
		// 空回车保留原值
		expect(h.render(120)).toContain('未修改执行规则');
		expect(sched.readTaskRule('demo-task', root)).toBeUndefined();
		// 非法输入提示
		h.queueInput('99:99');
		h.press(ENTER);
		await h.tick();
		expect(h.render(120)).toContain('输入无效');
		await h.close();
	});

	it('已注册任务改规则：先展示进度帧再自动同步 OS；失败保留规则并标待重新同步 OS', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		let crontab = '';
		let failWrite = false;
		const exec = (cmd: string, args: string[], stdin?: string) => {
			if (cmd === 'crontab' && args[0] === '-l')
				return { ok: true, stdout: crontab, stderr: '' };
			if (cmd === 'crontab' && args[0] === '-') {
				if (failWrite) return { ok: false, status: 1, stdout: '', stderr: 'write failed' };
				crontab = stdin ?? '';
				return { ok: true, stdout: '', stderr: '' };
			}
			return { ok: true, stdout: '', stderr: '' };
		};
		const h = createHarness({
			root,
			pi: makePi([baseTask()]),
			deps: { platform: 'linux', env: {}, home, uid: 501, exec },
			inputQueue: ['02:30'],
		});
		await h.open();
		// 先注册（overview 第一个动作 → 确认 → Enter）
		h.press(ENTER); // detail overview
		h.press(UP); // clamp 到 0（idx 0 = 注册）
		h.press(ENTER); // confirm modal
		expect(h.render(120)).toContain('确认注册或重新同步系统任务');
		h.press(ENTER); // 执行注册
		await h.tick();
		expect(crontab).toContain('# BEGIN pi-schedule:demo-task');
		expect(h.render(120)).toContain('已注册系统任务');

		// 切到规则 Tab，改开始时间为 02:30
		h.press(TAB);
		h.press(ENTER); // edit-spec → done() → input('02:30') → 重开面板展示进度帧
		await h.flush();
		expect(h.render(120)).toContain('正在执行：同步系统调度');
		await h.tick();
		const after = h.render(120);
		expect(after).toContain('已保存规则并同步系统调度');
		expect(sched.readTaskRule('demo-task', root)).toMatchObject({ start: '02:30' });
		expect(crontab).toContain('30 2 * * *');

		// 同步失败：改结束时间为 05:00，crontab 写失败 → 规则保留但标待重新同步 OS
		failWrite = true;
		h.press(DOWN); // 结束时间
		h.queueInput('05:00');
		h.press(ENTER);
		await h.flush();
		await h.tick();
		const failed = h.render(120);
		expect(failed).toContain('同步系统调度失败');
		expect(failed).toContain('待重新同步 OS');
		expect(sched.readTaskRule('demo-task', root)).toMatchObject({
			start: '02:30',
			end: '05:00',
		});
		await h.close();
	});

	it('规则 Tab 恢复插件默认规则需确认并同步', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		let crontab = '';
		expect(
			sched.setTaskRule('demo-task', { kind: 'window', start: '01:00', end: '02:00' }, root)
				.ok,
		).toBe(true);
		const h = await openPanel({
			root,
			pi: makePi([baseTask()]),
			deps: {
				platform: 'linux',
				env: {},
				home,
				uid: 501,
				exec: linuxExec(
					() => crontab,
					(v) => (crontab = v),
				),
			},
		});
		h.press(ENTER);
		h.press(TAB);
		expect(h.render(120)).toContain('自定义规则');
		// 规则行：开始时间(index0)、结束时间(1)、重试间隔(2)、恢复默认(3)
		h.press(DOWN);
		h.press(DOWN);
		h.press(DOWN);
		h.press(ENTER);
		expect(h.render(120)).toContain('确认恢复插件默认规则');
		// 先 Esc 取消
		h.press(ESC);
		expect(sched.readTaskRule('demo-task', root)).toBeDefined();
		// 再确认
		h.press(ENTER);
		h.press(ENTER);
		await h.tick();
		expect(sched.readTaskRule('demo-task', root)).toBeUndefined();
		expect(h.render(120)).toContain('已恢复插件默认规则');
		await h.close();
	});

	it('运行记录 Tab：倒序展示、Ctrl+Shift+O 展开/收起、切换焦点自动折叠', async () => {
		const root = tempDir();
		sched.upsertTask(baseTask() as never, root);
		sched.recordTaskRun(
			'demo-task',
			{
				at: '2026-12-28T03:00:00.000Z',
				trigger: 'manual',
				status: 'failed',
				reason: 'timeout',
			},
			root,
		);
		sched.recordTaskRun(
			'demo-task',
			{
				at: '2026-12-29T03:00:00.000Z',
				trigger: 'scheduled',
				status: 'ok',
				reason: 'ok',
				durationMs: 4200,
				summary: '2项目 · 22材料 → 7候选',
			},
			root,
		);
		const h = await openPanel({
			root,
			pi: makePi([]),
			deps: {
				platform: 'linux',
				env: {},
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		h.press(ENTER); // detail
		h.press(TAB);
		h.press(TAB); // history
		const list = h.render(120);
		expect(list).toContain('运行记录');
		expect(list).toContain('12-29 03:00 · 自动 · 成功');
		expect(list).toContain('12-28 03:00 · 手动 · 失败');
		// 倒序：第一条（12-29）在 12-28 之前
		expect(list.indexOf('12-29 03:00')).toBeLessThan(list.indexOf('12-28 03:00'));
		// 展开
		h.press(CTRL_SHIFT_O);
		const expanded = h.render(120);
		expect(expanded).toContain('原因：ok');
		expect(expanded).toContain('摘要：2项目 · 22材料 → 7候选');
		// 切换焦点自动折叠
		h.press(DOWN);
		expect(h.render(120)).not.toContain('原因：ok');
		// 再展开再收起
		h.press(CTRL_SHIFT_O);
		expect(h.render(120)).toContain('原因：timeout');
		h.press(CTRL_SHIFT_O);
		expect(h.render(120)).not.toContain('原因：timeout');
		await h.close();
	});

	it('危险确认项以错误色强调后果（注销/清除凭证）', async () => {
		const root = tempDir();
		const home = tempDir('pi-schedule-panel-home-');
		const h = await openPanel({
			root,
			pi: makePi([baseTask()]),
			deps: {
				platform: 'linux',
				env: {},
				home,
				uid: 501,
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		h.press(ENTER); // detail overview
		h.press(DOWN); // 注销系统任务
		h.press(ENTER); // confirm modal
		expect(h.render(120)).toContain('确认注销系统任务');
		expect(
			h.colorCalls.some((c) => c.color === 'error' && c.text.includes('移除后不再自动唤醒')),
		).toBe(true);
		await h.close();
	});

	it('逐级 Esc 保留视图状态：详情 Tab 与选中项在返回/重进后保持', async () => {
		const root = tempDir();
		const h = await openPanel({
			root,
			pi: makePi([
				baseTask({ taskId: 'task-a', label: '任务 A' }),
				baseTask({ taskId: 'task-b', label: '任务 B' }),
			]),
			deps: {
				platform: 'linux',
				env: {},
				exec: () => ({ ok: false, stdout: '', stderr: '' }),
			},
		});
		h.press(DOWN); // 选任务 B
		h.press(ENTER);
		h.press(TAB); // rules tab
		h.press(DOWN); // 结束时间
		h.press(ESC); // 回列表（应保持选中任务 B）
		const listText = h.render(120);
		expect(listText).toContain('> [x]'); // 任务 B 已选中（gate 默认允许）
		expect(listText).toContain('当前：任务 B（');
		h.press(ENTER); // 重新进入
		const detail = h.render(120);
		expect(detail).toContain('[执行规则]');
		await h.close();
	});
});

describe('pi-schedule 规则字段纯度（无 UI 依赖）', () => {
	it('applySpecFieldEdit：窗口/日历字段校验与空回车保留', () => {
		const win = { kind: 'window' as const, start: '03:00', end: '06:00', intervalMinutes: 60 };
		expect(applySpecFieldEdit(win, 'start', '')).toEqual({
			ok: true,
			spec: win,
			changed: false,
		});
		expect(applySpecFieldEdit(win, 'start', '2:30')).toEqual({
			ok: true,
			spec: { ...win, start: '02:30' },
			changed: true,
		});
		expect(applySpecFieldEdit(win, 'intervalMinutes', '0')).toMatchObject({ ok: false });
		expect(
			applySpecFieldEdit(win, 'start', '03:00') && applySpecFieldEdit(win, 'end', '03:00'),
		).toMatchObject({ ok: false });
		const cal = { kind: 'calendar' as const, hour: 18, minute: 0 };
		expect(applySpecFieldEdit(cal, 'weekday', '5')).toEqual({
			ok: true,
			spec: { ...cal, weekday: 5 },
			changed: true,
		});
		expect(applySpecFieldEdit(cal, 'weekday', '每天')).toEqual({
			ok: true,
			spec: cal,
			changed: true,
		});
		expect(applySpecFieldEdit(cal, 'hour', '24')).toMatchObject({ ok: false });
	});

	it('describeSpec / formatNextTrigger 本机展示', () => {
		expect(describeSpec({ kind: 'window', start: '03:00', end: '06:00' })).toBe(
			'每日 03:00–06:00（每 60 分）',
		);
		expect(describeSpec({ kind: 'calendar', hour: 18, minute: 0, weekday: 5 })).toBe(
			'每周五 18:00',
		);
		expect(
			formatNextTrigger(
				new Date('2026-12-30T03:00:00.000Z'),
				new Date('2026-12-30T01:00:00.000Z'),
			),
		).toBe('今天 03:00');
		expect(
			formatNextTrigger(
				new Date('2026-12-31T03:00:00.000Z'),
				new Date('2026-12-30T01:00:00.000Z'),
			),
		).toBe('明天 03:00');
	});
});
