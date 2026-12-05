/**
 * org 看板：命令等价动作的可见标记（ADR-0139 D5/D6）
 *
 * 「o 上岗/离岗」= `/org on|off`，必须同时有 accent 与显式文字，不能只靠 muted footer
 * 或选中高亮。用带标记的假主题断言 accent 落在这些片段上。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrg } from '../../../extensions/auto/org/orgstore.js';
import { createTaskWithId } from '../../../extensions/auto/org/task.js';
import { OrgBoard } from '../../../extensions/auto/org/board.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const ORG = 'dev-team';
let root = '';
let chiefDir = '';
const origHome = process.env.HOME;

/** accent 用显式标记包住，断言「哪一段是 accent」，不依赖真彩色 */
function markTheme() {
	const fg = (color: string, text: string) => (color === 'accent' ? `[A]${text}[/A]` : text);
	return {
		fg,
		bg: (_c: string, t: string) => t,
		bold: (t: string) => t,
		dim: (t: string) => t,
		muted: (t: string) => t,
	};
}

const mockTui = () => ({ requestRender: () => {}, setFocus: () => {}, terminal: { rows: 40 } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function makeBoard(hooks: Record<string, unknown>): Promise<OrgBoard> {
	const board = new OrgBoard('chief', mockTui() as never, markTheme() as never, () => {}, hooks);
	for (let i = 0; i < 120; i++) {
		const lines = board.render(100);
		if (!lines.some((line) => stripAnsi(line).includes('加载中'))) return board;
		await sleep(10);
	}
	return board;
}

/** footer 恒为倒数第二行（最后一行是底横线），不靠文字定位——窄宽度会被截断 */
const footer = (board: OrgBoard, width = 120): string =>
	stripAnsi(board.render(width).at(-2) ?? '');

/** 造一条已交付的子任务：详情页才会给出「a 验收 / r 打回 / x 取消」这组动作标记 */
async function seedDeliveredTask() {
	await createTaskWithId(ORG, {
		org: ORG,
		title: '写一份周报',
		background: '',
		items: [],
		dispatcher: 'chief',
		dispatcherRole: 'chief',
		createdAt: '2026-10-10T00:00:00.000Z',
		status: 'todo',
		subTasks: [
			{
				id: 'S1',
				description: '写周报',
				dueAt: null,
				assignees: [
					{
						agent: 'chief',
						dir: chiefDir,
						status: 'delivered',
						round: 0,
						stopped: false,
						deliveries: [
							{
								at: '2026-10-10T01:00:00.000Z',
								summary: '已交付',
								files: [{ path: 'out.txt' }],
							},
						],
					},
				],
			},
		],
		history: [],
	} as never);
}

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'org-panel-marks-'));
	chiefDir = join(root, 'chief');
	mkdirSync(chiefDir, { recursive: true });
	process.env.HOME = root;
	process.env.ORG_ROOT = join(root, 'orgs');
	await createOrg(ORG, { name: 'chief', dir: chiefDir });
});

afterEach(() => {
	process.env.HOME = origHome;
	delete process.env.ORG_ROOT;
	rmSync(root, { recursive: true, force: true });
});

describe('org 看板：命令等价动作标记', () => {
	it('可上岗时 footer 用 accent 标出「o 上岗」', async () => {
		const board = await makeBoard({
			duty: { state: () => 'eligible', toggle: async () => ({}) },
		});
		expect(footer(board)).toContain('[A] · o 上岗[/A]');
	});

	it('在岗时 accent 标出「o 离岗」', async () => {
		const board = await makeBoard({ duty: { state: () => 'on', toggle: async () => ({}) } });
		expect(footer(board)).toContain('[A] · o 离岗[/A]');
	});

	it('不可上岗时不给假动作标记', async () => {
		const board = await makeBoard({
			duty: { state: () => 'unavailable', toggle: async () => ({}) },
		});
		expect(footer(board)).not.toContain('o 上岗');
	});

	it('过滤输入态让出 ?，避免抢文字输入', async () => {
		const board = await makeBoard({ duty: { state: () => 'on', toggle: async () => ({}) } });
		expect(board.helpAvailable()).toBe(true);
		board.handleInput('/');
		expect(board.helpAvailable()).toBe(false);
	});

	it('成员视角：睡眠成员的「w 唤醒」带 accent（= /org wake）', async () => {
		const board = await makeBoard({ duty: { state: () => 'on', toggle: async () => ({}) } });
		board.handleInput('\u001b[C'); // → 成员视角
		expect(footer(board)).toContain('[A] · w 唤醒[/A]');
	});

	it('任务详情：验收/打回/取消/改派带 accent 与显式文字', async () => {
		await seedDeliveredTask();
		const board = await makeBoard({ duty: { state: () => 'on', toggle: async () => ({}) } });
		board.handleInput('\r'); // 进入第一条任务详情
		await sleep(30);
		const line = footer(board);
		// 一组命令等价动作整体落在 accent 里，且各自带显式文字
		expect(line).toContain(' · [A]a 验收');
		expect(line).toContain('r 打回');
		expect(line).toContain('x 取消');
		expect(line).toContain('g 改派');
		// 导航类键仍走 muted footer，不能被算成动作标记
		expect(line).not.toContain('[A] · Esc 返回');
		expect(line.trimEnd().endsWith('[/A] · Esc 返回')).toBe(true);
	});

	it('加载中/无组织态也有 footer（帮助提示不能落进顶边框）', async () => {
		rmSync(join(root, 'orgs'), { recursive: true, force: true });
		const board = await makeBoard({
			duty: { state: () => 'unavailable', toggle: async () => ({}) },
		});
		const lines = board.render(100).map(stripAnsi);
		expect(lines.some((l) => l.includes('没有任何组织') || l.includes('加载中'))).toBe(true);
		expect(lines.at(-2)).toContain('Esc 关闭');
		expect(lines.at(-1)).toMatch(/─{10,}/);
	});
});
