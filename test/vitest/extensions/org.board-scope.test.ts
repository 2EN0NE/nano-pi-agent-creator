/**
 * org 看板：设置页的作用域标注与「运行态」只读区。
 *
 * 三条判据：
 * ① 每行标作用域（[本机] / [本组织] / [本会话]），不再把本机偏好写成「本组织」；
 * ② 运行态把「本目录 / 负责人进程 / 本会话」分开说，且**不出现**「模型接管」字样
 *    （ADR-0140 D4 的接管标签属于消费方自身界面，不是组织设置状态）；
 * ③ 成员视角的「（我）」按**当前 tab** 现算，不取第一个所属 org 的成员名。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrg, joinOrg } from '../../../extensions/auto/org/orgstore.js';
import { OrgBoard } from '../../../extensions/auto/org/board.js';
import { makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import { resetAuditStore } from '../../../extensions/auto/org/advisor-audit.js';
import { resetOrgConfigStore } from '../../../extensions/auto/org/config.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ORG = 'dev-team';

let root = '';
let chiefDir = '';
let workerDir = '';
const origHome = process.env.HOME;
const origCwd = process.cwd();

function mockTui(): unknown {
	return { requestRender: () => {}, setFocus: () => {}, terminal: { rows: 40 } };
}

async function makeBoard(hooks: Record<string, unknown> = {}): Promise<OrgBoard> {
	const board = new OrgBoard('chief', mockTui() as never, makeMockTheme(), () => {}, hooks);
	for (let i = 0; i < 120; i++) {
		const lines = board.render(100);
		if (!lines.some((l) => l.includes('加载中'))) return board;
		await sleep(10);
	}
	return board;
}

const view = (board: OrgBoard): string => board.render(100).map(stripAnsi).join('\n');

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'org-board-scope-'));
	mkdirSync(join(root, 'home'), { recursive: true });
	process.env.ORG_ROOT = join(root, 'orgdata');
	process.env.HOME = join(root, 'home');
	resetAuditStore(join(root, 'home'));
	resetOrgConfigStore(join(root, 'home'));
	chiefDir = join(root, 'chief');
	workerDir = join(root, 'worker');
	mkdirSync(chiefDir, { recursive: true });
	mkdirSync(workerDir, { recursive: true });
});

afterEach(() => {
	process.chdir(origCwd);
	process.env.ORG_ROOT = undefined;
	if (origHome === undefined) delete process.env.HOME;
	else process.env.HOME = origHome;
	resetAuditStore();
	resetOrgConfigStore();
	rmSync(root, { recursive: true, force: true });
});

describe('设置页作用域标注与运行态（只读）', () => {
	it('每行标作用域；运行态分三行说，且不出现「模型接管」', async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		const board = await makeBoard({ advisorCause: async () => 'not-chief' });
		board.handleInput('\u001b[C'); // → 成员
		board.handleInput('\u001b[C'); // → 设置
		for (let i = 0; i < 40; i++) {
			if (view(board).includes('本目录非该组织负责人')) break;
			await sleep(10);
		}
		const text = view(board);
		// ① 作用域徽标
		expect(text).toContain('[本机]');
		expect(text).toContain('[本组织]');
		expect(text).toContain('[本会话]');
		// ② 运行态三行：本目录身份 / 负责人进程（跨进程 presence）/ 本会话原因
		expect(text).toContain('运行态（只读）');
		expect(text).toContain('本目录：未加入本组织名册（人类操作台）');
		expect(text).toContain('负责人进程：chief · ');
		expect(text).toContain('本会话：本目录非该组织负责人');
		// ③ 非生效原因不出现接管字样（只有真接管才显示）
		expect(text).not.toContain('模型接管');
	});

	it('真接管时运行态显示「模型接管」（无色终端退化为纯文字）', async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		const board = await makeBoard({ advisorCause: async () => 'takeover' });
		board.handleInput('\u001b[C');
		board.handleInput('\u001b[C');
		for (let i = 0; i < 40; i++) {
			if (view(board).includes('模型接管')) break;
			await sleep(10);
		}
		expect(view(board)).toContain('本会话：模型接管');
	});

	it('总控禁用时运行态报「总控 /ui-decision 禁用或不可读取」', async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		const board = await makeBoard({ advisorCause: async () => 'route-disabled' });
		board.handleInput('\u001b[C');
		board.handleInput('\u001b[C');
		for (let i = 0; i < 40; i++) {
			if (view(board).includes('ui-decision')) break;
			await sleep(10);
		}
		expect(view(board)).toContain('本会话：总控 /ui-decision 禁用或不可读取');
	});

	it('顾问子页把「档位/阈值/模型=本机」与「词表=本组织」分开标', async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		const board = await makeBoard();
		board.handleInput('\u001b[C');
		board.handleInput('\u001b[C');
		// 移到「派活顾问」行进入子页
		for (let i = 0; i < 14; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('派活顾问')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('\r');
		await sleep(20);
		const text = view(board);
		expect(text).toContain('档位/阈值/模型=[本机]');
		expect(text).toContain('词表=[本组织]');
		expect(text).toContain('标签划分');
		expect(text).not.toContain('派活顾问（本组织）');
	});
});

describe('成员视角「（我）」按当前 tab 现算', () => {
	it('cwd 同时属于两个 org、各自成员名不同 → 切 tab 后仍标对', async () => {
		await createOrg('org-a', { name: 'chief', dir: chiefDir });
		await createOrg('org-b', { name: 'boss', dir: join(root, 'boss') });
		await joinOrg('org-b', {
			manifest: { name: 'worker-b', role: 'member', description: 'b 侧的名字' },
			dir: chiefDir,
		});
		process.chdir(chiefDir);
		const board = await makeBoard();
		board.handleInput('\u001b[C'); // → 成员视角
		await sleep(20);
		// 切到 org-b（本轮 cwd 在那里的成员名是 worker-b，不是「第一个所属 org」的 chief）
		for (let i = 0; i < 4; i++) {
			if (view(board).includes('worker-b')) break;
			board.handleInput('\t'); // Tab 切公司
			await sleep(20);
		}
		const text = view(board);
		expect(text).toContain('worker-b');
		expect(text).toContain('（我）');
	});

	it('cwd 未命中本组织名册 → 不按名字回退标「（我）」', async () => {
		await createOrg('org-a', { name: 'chief', dir: chiefDir });
		await createOrg('org-b', { name: 'boss', dir: join(root, 'boss') });
		// org-b 里有个同名但不同目录的成员「chief」：按名字回退会把它误标成「（我）」
		await joinOrg('org-b', {
			manifest: { name: 'chief', role: 'member', description: 'b 侧另一个 chief' },
			dir: join(root, 'other'),
		});
		process.chdir(chiefDir); // 只命中 org-a
		const board = await makeBoard();
		board.handleInput('\u001b[C'); // → 成员视角
		await sleep(20);
		for (let i = 0; i < 4; i++) {
			if (view(board).includes('boss')) break;
			board.handleInput('\t'); // Tab 切公司
			await sleep(20);
		}
		const text = view(board);
		expect(text).toContain('boss');
		expect(text).not.toContain('（我）');
	});
});
