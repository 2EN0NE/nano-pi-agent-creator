/**
 * org 看板：派活顾问的设置面与键位语义（ADR-0132 D3；TUI 规范 §3.6）
 *
 * 断言的是**人能做到的事**：Enter 只进入、Space 才改状态；三态档位落盘**插件配置**
 * （本机偏好，ADR-0132 D3「存储位置」）；词表落盘 org.json；词表可增删；成员标签可勾选；
 * 最近判定能读到审计流水（含空态）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrg, joinOrg, readOrg } from '../../../extensions/auto/org/orgstore.js';
import { OrgBoard } from '../../../extensions/auto/org/board.js';
import { makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import { visibleWidth } from '@earendil-works/pi-tui';
import { appendAuditEntry, resetAuditStore } from '../../../extensions/auto/org/advisor-audit.js';
import { orgConfigStore, resetOrgConfigStore } from '../../../extensions/auto/org/config.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ORG = 'dev-team';

let root = '';
let chiefDir = '';
let workerDir = '';
const origHome = process.env.HOME;

function mockTui(): unknown {
	return { requestRender: () => {}, setFocus: () => {}, terminal: { rows: 40 } };
}

async function makeBoard(meName = 'chief', hooks: Record<string, unknown> = {}): Promise<OrgBoard> {
	const board = new OrgBoard(meName, mockTui() as never, makeMockTheme(), () => {}, hooks);
	for (let i = 0; i < 120; i++) {
		const lines = board.render(100);
		if (!lines.some((l) => l.includes('加载中'))) return board;
		await sleep(10);
	}
	return board;
}

const view = (board: OrgBoard): string => board.render(100).map(stripAnsi).join('\n');

/** 移到设置页的某一行（按标签文本定位，避免依赖行序） */
async function gotoSettingsRow(board: OrgBoard, label: string): Promise<void> {
	board.handleInput('\u001b[C'); // → 成员
	board.handleInput('\u001b[C'); // → 设置
	for (let i = 0; i < 14; i++) {
		const sel =
			board
				.render(100)
				.map(stripAnsi)
				.find((l) => l.startsWith('>')) ?? '';
		if (sel.includes(label)) return;
		board.handleInput('\u001b[B');
	}
	throw new Error(`设置页未找到行「${label}」`);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'org-board-advisor-'));
	mkdirSync(join(root, 'home'), { recursive: true });
	process.env.ORG_ROOT = join(root, 'orgdata');
	process.env.HOME = join(root, 'home');
	resetAuditStore(join(root, 'home'));
	// 档位/阈值/模型住插件配置：每个用例一份干净的 store（别读到上个用例的缓存）
	resetOrgConfigStore(join(root, 'home'));
	chiefDir = join(root, 'chief');
	workerDir = join(root, 'worker');
	mkdirSync(chiefDir, { recursive: true });
	mkdirSync(workerDir, { recursive: true });
});

afterEach(() => {
	process.env.ORG_ROOT = undefined;
	if (origHome === undefined) delete process.env.HOME;
	else process.env.HOME = origHome;
	resetAuditStore();
	resetOrgConfigStore();
	rmSync(root, { recursive: true, force: true });
	process.env.ORG_ROOT = undefined;
});

describe('键位语义（§3.6：Enter 进入 / Space 改状态）', () => {
	it('设置页：Enter 不改变开关；Space 才改变，并落盘', async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		const board = await makeBoard();
		await gotoSettingsRow(board, '行尾标注');
		const before = view(board);
		expect(before).toContain('[x] 行尾标注');
		board.handleInput('\r'); // Enter：想"进入"，不得悄悄拨开关
		await sleep(20);
		expect(view(board)).toContain('[x] 行尾标注');
		board.handleInput(' '); // Space：状态切换
		for (let i = 0; i < 40; i++) {
			if (view(board).includes('[ ] 行尾标注')) break;
			await sleep(10);
		}
		expect(view(board)).toContain('[ ] 行尾标注');
	});

	it('上岗行同样是 Space（状态），不是 Enter', async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		const toggles: boolean[] = [];
		const board = new OrgBoard('chief', mockTui() as never, makeMockTheme(), () => {}, {
			duty: {
				state: () => 'eligible' as const,
				toggle: async (on: boolean) => {
					toggles.push(on);
					return { ok: true, message: on ? '已在岗' : '已离岗' };
				},
			},
		});
		await sleep(60);
		await gotoSettingsRow(board, '上岗状态');
		board.handleInput('\r');
		await sleep(20);
		expect(toggles).toHaveLength(0);
		board.handleInput(' ');
		await sleep(20);
		expect(toggles).toEqual([true]);
	});
});

describe('派活顾问子页（ADR-0132 D3）', () => {
	beforeEach(async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		await joinOrg(ORG, {
			manifest: { name: 'notes', role: 'member', description: '笔记检索' },
			dir: workerDir,
		});
	});

	it('Enter 进入子页；Space 在 关/记录/提醒 之间循环并写插件配置', async () => {
		// 冲烟 hook 必须注入：缺它而现在会**拒绝**切提醒（D3 硬前提），不是静默放行
		const board = await makeBoard('chief', { advisorSmoke: async () => ({ ok: true }) });
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r'); // 进入子页
		await sleep(20);
		expect(view(board)).toContain('标签划分');
		expect(view(board)).toContain('成员路由');
		expect(view(board)).toContain('最近判定');

		board.handleInput(' '); // observe → remind
		for (let i = 0; i < 60; i++) {
			if (view(board).includes('[提醒]')) break;
			await sleep(10);
		}
		expect(view(board)).toContain('[提醒]');
		expect(orgConfigStore.get().tagClassify).toBe('remind');
		// 档位**不进** org.json（那是组织数据，见 ADR-0132 D3）
		const persisted = (await readOrg(ORG)).settings?.dispatchAdvisor ?? {};
		expect(Object.keys(persisted).filter((k) => k !== 'tags')).toEqual([]);

		board.handleInput(' '); // remind → off
		for (let i = 0; i < 60; i++) {
			if (view(board).includes('[关]')) break;
			await sleep(10);
		}
		expect(orgConfigStore.get().tagClassify).toBe('off');
	});

	it('成员路由总控禁用时不冲烟；恢复后只在手动重试时切档', async () => {
		let allowed = false;
		const smoke = vi.fn(async () => ({ ok: true }));
		const board = await makeBoard('chief', {
			advisorRouteAllowed: () => allowed,
			advisorSmoke: smoke,
		});
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		board.handleInput('\u001b[B');
		expect(view(board)).toContain('成员路由不可用');
		expect(view(board)).toContain('恢复允许后手动重试');
		board.handleInput(' ');
		await sleep(20);
		expect(smoke).not.toHaveBeenCalled();
		expect(orgConfigStore.get().memberRoute).toBe('observe');
		allowed = true;
		expect(orgConfigStore.get().memberRoute).toBe('observe');
		board.handleInput(' ');
		await sleep(20);
		expect(smoke).toHaveBeenCalledWith('memberRoute');
		expect(orgConfigStore.get().memberRoute).toBe('remind');
	});

	it('提醒阈值只走 Space：Enter 不得偷偷改阈值（§3.6【强制】）', async () => {
		const board = await makeBoard();
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		for (let i = 0; i < 8; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('提醒阈值')) break;
			board.handleInput('\u001b[B');
		}
		const before = orgConfigStore.get().minConfidence;
		board.handleInput('\r'); // Enter：只允许"进入/编辑"，不得改状态
		await sleep(20);
		expect(orgConfigStore.get().minConfidence).toBe(before);
		board.handleInput(' '); // Space：循环到下一档
		await sleep(20);
		expect(orgConfigStore.get().minConfidence).not.toBe(before);
	});

	it('开启 remind 前必须真实冲烟：判定模型不可用则保持「记录」并明示原因', async () => {
		const board = await makeBoard('chief', {
			advisorSmoke: async () => ({ ok: false, reason: '无凭证：typesafe/jev-latest' }),
		});
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		board.handleInput(' '); // observe → 想切 remind
		for (let i = 0; i < 60; i++) {
			if (view(board).includes('判定模型不可用')) break;
			await sleep(10);
		}
		expect(view(board)).toContain('判定模型不可用');
		expect(view(board)).toContain('无凭证');
		// 落盘的仍是 observe（不是「开了但永远 401」的假开关）
		expect(orgConfigStore.get().tagClassify).toBe('observe');
	});

	it('冲烟 hook 未接线 → 同样保持「记录」并明示（不静默放行，D3）', async () => {
		const board = await makeBoard(); // 没有 advisorSmoke：本面板拿不到判定模型端口
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		board.handleInput(' '); // observe → 想切 remind
		for (let i = 0; i < 60; i++) {
			if (view(board).includes('无法冲烟')) break;
			await sleep(10);
		}
		expect(view(board)).toContain('无法冲烟');
		expect(orgConfigStore.get().tagClassify).toBe('observe');
	});

	it('Esc 逐级返回：子页 → 设置一级页', async () => {
		const board = await makeBoard();
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		expect(view(board)).toContain('标签划分');
		board.handleInput('\u001b');
		await sleep(20);
		expect(view(board)).toContain('设置 —— 每行末尾标作用域');
		expect(view(board)).not.toContain('标签划分');
	});

	it('词表可新增标签（Enter 新增 → 输入名 → 落盘）', async () => {
		const board = await makeBoard();
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		// 移到「标签词表」行
		for (let i = 0; i < 4; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('标签词表')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('\r'); // 进入词表
		await sleep(20);
		board.handleInput('\r'); // 「＋ 新增标签」
		await sleep(20);
		for (const ch of '笔记检索') board.handleInput(ch);
		board.handleInput('\r'); // 保存
		for (let i = 0; i < 60; i++) {
			if ((await readOrg(ORG)).settings?.dispatchAdvisor?.tags?.length) break;
			await sleep(10);
		}
		const tags = (await readOrg(ORG)).settings?.dispatchAdvisor?.tags ?? [];
		expect(tags.map((t) => t.label)).toEqual(['笔记检索']);
	});

	it('词表比一屏长：光标始终在可见窗口内（不被 withFooter 从尾部裁掉）', async () => {
		const { setAdvisorTags } = await import('../../../extensions/auto/org/orgstore.js');
		await setAdvisorTags(
			ORG,
			Array.from({ length: 40 }, (_, i) => ({ id: `tag-${i + 1}`, label: `领域${i + 1}` })),
		);
		const board = await makeBoard();
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		for (let i = 0; i < 6; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('标签词表')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('\r'); // 词表页：40 个标签 + 「新增」= 41 行 > 一屏
		await sleep(20);
		const text = view(board);
		expect(text).toContain('…共 41 行');
		// 一路 ↓ 到底：「选中的那一行」每步都必须看得见（`>` 标记存在于渲染结果里）
		for (let i = 0; i < 41; i++) {
			const marked = board
				.render(100)
				.map(stripAnsi)
				.filter((l) => l.startsWith('>'));
			expect(marked, `第 ${i} 步看不到选中行`).toHaveLength(1);
			board.handleInput('\u001b[B');
		}
		// 到底后仍能看到选中行（而不是被尾部裁剪吞掉）
		expect(
			board
				.render(100)
				.map(stripAnsi)
				.filter((l) => l.startsWith('>')),
		).toHaveLength(1);
		// 超宽/超行都不许出现：每行宽度 ≤ 100
		for (const line of board.render(100)) {
			expect(visibleWidth(stripAnsi(line))).toBeLessThanOrEqual(100);
		}
	});

	it('标签改名输入屏按 Esc 取消，回到词表页（不是停在输入屏）', async () => {
		const board = await makeBoard();
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		for (let i = 0; i < 6; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('标签词表')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('\r'); // 进入词表
		await sleep(20);
		board.handleInput('\r'); // 「＋ 新增标签」→ 输入屏
		await sleep(20);
		for (const ch of '草稿') board.handleInput(ch);
		await sleep(10);
		expect(view(board)).toContain('新增标签');
		board.handleInput('\u001b'); // Esc 取消
		await sleep(20);
		expect(view(board)).toContain('标签词表（本组织）');
		expect(view(board)).not.toContain('名称:');
	});

	it('最近判定：空态有文案；有记录时显示动作与依据', async () => {
		const board = await makeBoard();
		await gotoSettingsRow(board, '派活顾问');
		board.handleInput('\r');
		await sleep(20);
		for (let i = 0; i < 6; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('最近判定')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('\r');
		await sleep(30);
		expect(view(board)).toContain('还没有判定记录');

		appendAuditEntry({
			ts: new Date().toISOString(),
			org: ORG,
			member: 'chief',
			gate: 'pass',
			action: 'remind',
			tag: 'notes',
			candidates: ['notes'],
			levels: { tag: { picked: 'notes', p: 0.9 } },
		});
		board.handleInput('\u001b'); // 回子页（光标回到首行）
		await sleep(20);
		for (let i = 0; i < 6; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('最近判定')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('\r'); // 重新打开（会重读审计）
		await sleep(30);
		expect(view(board)).toContain('remind');
		expect(view(board)).toContain('notes');
	});
});

describe('宽度安全（ADR-0084：2+ 宽度不超宽）', () => {
	it('派活顾问子页 / 词表页 / 最近判定在 60/80/120 宽度下都不超宽', async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		await joinOrg(ORG, {
			manifest: { name: 'notes', role: 'member', description: '笔记检索' },
			dir: workerDir,
		});
		const board = await makeBoard();
		await gotoSettingsRow(board, '派活顾问');

		const assertWidths = (): void => {
			for (const w of [60, 80, 120]) {
				for (const line of board.render(w)) {
					expect(visibleWidth(stripAnsi(line))).toBeLessThanOrEqual(w);
				}
			}
		};
		/** 在子页里把光标移到某一行再 Enter */
		const openRow = (label: string): void => {
			for (let i = 0; i < 8; i++) {
				const sel =
					board
						.render(100)
						.map(stripAnsi)
						.find((l) => l.startsWith('>')) ?? '';
				if (sel.includes(label)) break;
				board.handleInput('\u001b[B');
			}
			board.handleInput('\r');
		};

		board.handleInput('\r'); // 进入子页
		await sleep(20);
		assertWidths(); // 子页

		openRow('标签词表');
		await sleep(20);
		assertWidths(); // 词表页
		board.handleInput('\u001b'); // 回子页
		await sleep(20);

		openRow('最近判定');
		await sleep(30);
		assertWidths(); // 最近判定（空态）
	});
});

describe('成员标签勾选（成员视角 t）', () => {
	beforeEach(async () => {
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		await joinOrg(ORG, {
			manifest: { name: 'notes', role: 'member', description: '笔记检索' },
			dir: workerDir,
		});
		const { setAdvisorTags } = await import('../../../extensions/auto/org/orgstore.js');
		await setAdvisorTags(ORG, [{ id: 'tag-1', label: '笔记检索' }]);
	});

	it('t → Space 勾选 → Enter 保存，落盘到成员 tags', async () => {
		const board = await makeBoard();
		board.handleInput('\u001b[C'); // → 成员视角
		await sleep(30);
		// 选到 notes 成员（按名字定位）
		for (let i = 0; i < 10; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('notes')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('t');
		await sleep(30);
		expect(view(board)).toContain('标擅长领域');
		expect(view(board)).toContain('[ ] 笔记检索');
		board.handleInput(' ');
		await sleep(20);
		expect(view(board)).toContain('[x] 笔记检索');
		board.handleInput('\r');
		for (let i = 0; i < 60; i++) {
			const m = (await readOrg(ORG)).members.find((x) => x.name === 'notes');
			if (m?.tags?.includes('tag-1')) break;
			await sleep(10);
		}
		const member = (await readOrg(ORG)).members.find((x) => x.name === 'notes');
		expect(member?.tags).toEqual(['tag-1']);
	});

	it('词表为空时按 t 给出可执行的提示（不静默）', async () => {
		const { setAdvisorTags } = await import('../../../extensions/auto/org/orgstore.js');
		await setAdvisorTags(ORG, null);
		const board = await makeBoard();
		board.handleInput('\u001b[C');
		await sleep(30);
		for (let i = 0; i < 10; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('notes')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('t');
		await sleep(30);
		expect(view(board)).toContain('词表为空');
	});

	it('打标签入口可见：成员列表 / 详情 footer 写 t，词表页常驻指向成员视角的提示', async () => {
		const board = await makeBoard();
		board.handleInput('\u001b[C'); // → 成员视角（列表）
		await sleep(30);
		expect(view(board)).toContain('t 擅长标签');
		// 进成员详情：同样看得见 t
		for (let i = 0; i < 10; i++) {
			const sel =
				board
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('notes')) break;
			board.handleInput('\u001b[B');
		}
		board.handleInput('\r');
		await sleep(60);
		expect(view(board)).toContain('t 擅长标签');
		board.handleInput('\u001b'); // 回列表
		await sleep(20);
		// 设置 → 派活顾问 → 标签词表：词表非空时也有指向成员视角的提示
		const board2 = await makeBoard();
		await gotoSettingsRow(board2, '派活顾问');
		board2.handleInput('\r');
		await sleep(20);
		for (let i = 0; i < 6; i++) {
			const sel =
				board2
					.render(100)
					.map(stripAnsi)
					.find((l) => l.startsWith('>')) ?? '';
			if (sel.includes('标签词表')) break;
			board2.handleInput('\u001b[B');
		}
		board2.handleInput('\r');
		await sleep(20);
		expect(view(board2)).toContain('按 t');
	});

	it('成员列表姓名后显示擅长标签 #标签（过长压缩且不超宽）', async () => {
		const { setAdvisorTags, setMemberTags } =
			await import('../../../extensions/auto/org/orgstore.js');
		await setAdvisorTags(ORG, [{ id: 'tag-1', label: '笔记检索' }]);
		await setMemberTags(ORG, 'notes', ['tag-1']);
		const board = await makeBoard();
		board.handleInput('\u001b[C'); // → 成员视角
		await sleep(30);
		expect(view(board)).toContain('#笔记检索');
		// 不提前截断：30 列宽的标签在 100 列下应完整显示（不再受旧的 24 列硬上限限制）
		const wide = '决策记录（可结算预测、复盘、口径）';
		await setAdvisorTags(ORG, [{ id: 'tag-1', label: wide }]);
		const boardWide = await makeBoard();
		boardWide.handleInput('\u001b[C');
		await sleep(30);
		const wideRow = boardWide
			.render(100)
			.map(stripAnsi)
			.find((l) => l.includes('○ notes')) as string;
		expect(visibleWidth(wide), '用例标签自身应宽于旧上限 24 列').toBeGreaterThan(24);
		expect(wideRow).toContain(`#${wide}`);
		// 超长标签：在 60 列下压成 `…`，且不超宽
		await setAdvisorTags(ORG, [
			{ id: 'tag-1', label: '非常非常非常非常非常长的领域标签名' },
			{ id: 'tag-2', label: '第二个同样很长的标签名' },
		]);
		await setMemberTags(ORG, 'notes', ['tag-1', 'tag-2']);
		const board2 = await makeBoard();
		board2.handleInput('\u001b[C');
		await sleep(30);
		const rows = board2.render(60).map(stripAnsi);
		expect(rows.some((l) => l.includes('#') && l.includes('…'))).toBe(true);
		for (const line of board2.render(60)) {
			expect(visibleWidth(stripAnsi(line))).toBeLessThanOrEqual(60);
		}
	});
});
