/**
 * 看板成员简介（ADR-0042 D7 / ticket 07）—— headless snapshot 测试。
 *
 * 列表：简介缩略列在「名字+标签」与「目录」之间，20 显示列（≥100 列）/10 列（≥80 列）/隐藏（<80 列）；
 *       超出以 … 截断、空显示 (无)、目录列右端对齐。
 * 详情：`简介：` 折行显示全貌（不截断），空显示（未填写）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrg, joinOrg } from '../../../extensions/auto/org/orgstore.js';
import { OrgBoard } from '../../../extensions/auto/org/board.js';
import { makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import { visibleWidth } from '@earendil-works/pi-tui';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ORG = 'dev-team';
const SHORT = '写解析器';
const LONG = '这是一个非常非常长的简介需要在列表里被截断而详情页里必须完整可见';

let root = '';
const chiefDir = join(tmpdir(), 'org-bp-chief');
const workerDir = join(tmpdir(), 'org-bp-wa');
const workerBDir = join(tmpdir(), 'org-bp-wb');

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'org-bp-'));
	process.env.ORG_ROOT = root;
	for (const d of [chiefDir, workerDir, workerBDir]) mkdirSync(d, { recursive: true });
	// chief 无简介（空显示 (无)）；worker-a 短简介；worker-b 长简介（必截断）
	await createOrg(ORG, { name: 'chief', dir: chiefDir });
	await joinOrg(ORG, {
		manifest: { name: 'worker-a', role: 'member', description: SHORT },
		dir: workerDir,
	});
	await joinOrg(ORG, {
		manifest: { name: 'worker-b', role: 'member', description: LONG },
		dir: workerBDir,
	});
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function mockTui() {
	return { requestRender: () => {}, setFocus: () => {} } as never;
}

async function makeBoard(): Promise<OrgBoard> {
	const board = new OrgBoard('chief', mockTui(), makeMockTheme() as never, () => {}, {});
	for (let i = 0; i < 120; i++) {
		if (!board.render(80).some((l) => l.includes('加载中'))) return board;
		await sleep(10);
	}
	throw new Error('看板加载超时');
}

/** 切到「成员」视角，返回去 ANSI 后的行 */
async function peopleLines(width: number): Promise<string[]> {
	const board = await makeBoard();
	board.handleInput('\u001b[C'); // 任务 → 成员
	return board.render(width).map(stripAnsi);
}

function rowOf(lines: string[], name: string): string {
	const hit = lines.find((l) => l.includes(`○ ${name}`));
	if (!hit) throw new Error(`未找到 ${name} 的成员行；实际：\n${lines.join('\n')}`);
	return hit;
}

/** 取某成员块的简介行（名字行的后续缩进行，最多 2 行） */
function descOf(lines: string[], name: string): string[] {
	const i = lines.findIndex((l) => l.includes(`○ ${name}`));
	if (i < 0) throw new Error(`未找到 ${name} 的成员行；实际：\n${lines.join('\n')}`);
	const out: string[] = [];
	for (let j = i + 1; j < lines.length && out.length < 2; j++) {
		if (!lines[j]?.startsWith('    ')) break;
		out.push(lines[j] as string);
	}
	return out;
}

describe('成员列表：名字+标签 一行、简介最多 2 行', () => {
	it('120 列：短简介一行显示、长简介最多 2 行且以 … 收尾、空简介显 (无)', async () => {
		// 加一名起长简介成员：120 列下肯定超过 2 行
		const d = join(tmpdir(), 'org-bp-long');
		mkdirSync(d, { recursive: true });
		const veryLong = LONG.repeat(6);
		await joinOrg(ORG, {
			manifest: { name: 'm-long', role: 'member', description: veryLong },
			dir: d,
		});
		const board = await makeBoard();
		board.handleInput('\u001b[C'); // 任务 → 成员
		const lines = board.render(120).map(stripAnsi);
		expect(rowOf(lines, 'worker-a')).toContain('○ worker-a');
		expect(descOf(lines, 'worker-a').length).toBe(1);
		expect(descOf(lines, 'worker-a').join(' ')).toContain(SHORT);
		expect(descOf(lines, 'm-long').length).toBe(2);
		expect(descOf(lines, 'm-long')[1]).toContain('…');
		expect(descOf(lines, 'm-long').join('')).not.toContain(veryLong);
		expect(descOf(lines, 'chief').join(' ')).toContain('(无)');
	});

	it('名字行不再放目录与简介（只有名字 + 标记/标签）', async () => {
		const lines = await peopleLines(120);
		expect(rowOf(lines, 'worker-a')).not.toContain('org-bp-');
		expect(rowOf(lines, 'worker-a')).not.toContain(SHORT);
	});

	it('80/70 列：窄终端下简介仍可见、每行不超宽', async () => {
		for (const width of [80, 70]) {
			const lines = await peopleLines(width);
			expect(descOf(lines, 'worker-a').join(' ')).toContain(SHORT);
			for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(width);
		}
	});

	it('80/100/120 列三档均不超宽，且成员名单都在', async () => {
		for (const width of [80, 100, 120]) {
			const lines = await peopleLines(width);
			for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(width);
			for (const name of ['chief', 'worker-a', 'worker-b']) {
				expect(lines.some((l) => l.includes(`○ ${name}`))).toBe(true);
			}
		}
	});

	it('成员多时可上下滚动：光标行始终可见，窗口随光标滚动', async () => {
		// 再加 10 名成员（共 13），超过一屏能容纳的块数
		for (let i = 0; i < 10; i++) {
			const d = join(tmpdir(), `org-bp-extra-${i}`);
			mkdirSync(d, { recursive: true });
			await joinOrg(ORG, {
				manifest: { name: `m${i}`, role: 'member', description: `额外成员 ${i} 的介绍` },
				dir: d,
			});
		}
		const board = await makeBoard();
		board.handleInput('\u001b[C'); // → 成员
		const selected = () =>
			board
				.render(100)
				.map(stripAnsi)
				.find((l) => l.startsWith('>'));
		const first = selected();
		expect(first).toBeDefined();
		// 一路 ↓ 到底：每步选中行都必须在渲染结果里（不被尾部裁剪吹掉）
		for (let i = 0; i < 12; i++) {
			expect(selected(), `第 ${i} 步看不到选中行`).toBeDefined();
			board.handleInput('\u001b[B');
		}
		expect(selected()).toBeDefined();
		expect(selected()).not.toBe(first); // 窗口确实滚动了
		// 到底后再 ↓ 不越界
		board.handleInput('\u001b[B');
		expect(selected()).toBeDefined();
		// 渲染总行数不超终端视口
		for (const line of board.render(100)) {
			expect(visibleWidth(stripAnsi(line))).toBeLessThanOrEqual(100);
		}
	});
});

describe('成员详情：简介全貌（ADR-0042 D7）', () => {
	async function detailLines(name: string, width = 120): Promise<string[]> {
		const board = await makeBoard();
		board.handleInput('\u001b[C'); // 任务 → 成员
		// 光标移到目标成员行（成员序 = 加入序：chief、worker-a、worker-b）
		const order = ['chief', 'worker-a', 'worker-b'];
		for (let i = 0; i < order.indexOf(name); i++) board.handleInput('\u001b[B');
		board.handleInput('\r'); // 进详情
		return board.render(width).map(stripAnsi);
	}

	it('长简介在详情页完整可见（不截断）', async () => {
		const text = (await detailLines('worker-b')).join('\n');
		expect(text).toContain('简介：');
		// 折行会把长文切开 → 去掉换行后应包含全文
		expect(text.replace(/\n/g, '')).toContain(LONG.replace(/\n/g, ''));
	});

	it('短简介原样显示', async () => {
		const text = (await detailLines('worker-a')).join('\n');
		expect(text).toContain(`简介：${SHORT}`);
	});

	it('空简介显示（未填写）', async () => {
		const text = (await detailLines('chief')).join('\n');
		expect(text).toContain('简介：（未填写）');
	});

	it('详情页不超宽（含长简介折行）', async () => {
		for (const width of [80, 120]) {
			const lines = await detailLines('worker-b', width);
			for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(width);
		}
	});
});
