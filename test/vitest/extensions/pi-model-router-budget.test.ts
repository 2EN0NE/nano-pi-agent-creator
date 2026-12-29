import { describe, it, expect } from 'vitest';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	emptyBudgetLedger,
	evaluateBudget,
	loadBudgetLedger,
	pruneBudgetLedger,
	recordBudgetSpend,
	saveBudgetLedger,
} from '../../../extensions/auto/pi-model-router/upstream/budget-guard.js';

const cfg = { enabled: true, dailyUsdLimit: 2, sessionUsdLimit: 5, warnRatio: 0.8 };

describe('pi-model-router 预算账本（ADR-0193）', () => {
	it('按本机时区自然日切分并累计已知费用', () => {
		const d1 = new Date(2026, 11, 27, 10, 0);
		const d2 = new Date(2026, 11, 28, 10, 0);
		let ledger = emptyBudgetLedger();
		ledger = recordBudgetSpend(ledger, { sessionId: 's1', costUsd: 0.5, now: d1.getTime() });
		ledger = recordBudgetSpend(ledger, { sessionId: 's1', costUsd: 0.25, now: d1.getTime() });
		ledger = recordBudgetSpend(ledger, { sessionId: 's1', costUsd: 1.5, now: d2.getTime() });
		const day1 = ledger.days['2026-12-27'];
		const day2 = ledger.days['2026-12-28'];
		expect(day1?.spentUsd).toBeCloseTo(0.75);
		expect(day2?.spentUsd).toBeCloseTo(1.5);
		expect(day1?.turns).toBe(2);
	});

	it('未知费用（null/0）只计 unknownCount 不当零花费', () => {
		let ledger = emptyBudgetLedger();
		ledger = recordBudgetSpend(ledger, {
			sessionId: 's1',
			costUsd: null,
			dayKey: '2026-12-27',
		});
		expect(ledger.days['2026-12-27']?.spentUsd).toBe(0);
		expect(ledger.days['2026-12-27']?.unknownCount).toBe(1);
	});

	it('80% 预警、100% 软降级（日上限与会话上限任一命中）', () => {
		let ledger = emptyBudgetLedger();
		ledger = recordBudgetSpend(ledger, { sessionId: 's1', costUsd: 1.6, dayKey: '2026-12-27' });
		expect(evaluateBudget(ledger, cfg, { sessionId: 's1', dayKey: '2026-12-27' }).status).toBe(
			'warn',
		);
		ledger = recordBudgetSpend(ledger, { sessionId: 's1', costUsd: 0.5, dayKey: '2026-12-27' });
		const ev = evaluateBudget(ledger, cfg, { sessionId: 's1', dayKey: '2026-12-27' });
		expect(ev.status).toBe('degraded');
		expect(ev.reason).toBe('daily-limit-reached');
	});

	it('护栏关闭时始终 ok', () => {
		let ledger = emptyBudgetLedger();
		ledger = recordBudgetSpend(ledger, { sessionId: 's1', costUsd: 99, dayKey: '2026-12-27' });
		expect(
			evaluateBudget(ledger, { enabled: false }, { sessionId: 's1', dayKey: '2026-12-27' })
				.status,
		).toBe('ok');
	});

	it('账本持久化并按日滚动清理超期条目', () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-test-'));
		const p = join(dir, 'budget.json');
		const now = new Date(2026, 11, 27).getTime();
		let ledger = emptyBudgetLedger();
		ledger = recordBudgetSpend(ledger, { sessionId: 's1', costUsd: 1, dayKey: '2026-10-01' });
		ledger = recordBudgetSpend(ledger, { sessionId: 's1', costUsd: 1, dayKey: '2026-12-27' });
		saveBudgetLedger(p, ledger, now);
		const loaded = loadBudgetLedger(p);
		expect(loaded.days['2026-12-27']).toBeTruthy();
		expect(loaded.days['2026-10-01']).toBeUndefined();
		expect(pruneBudgetLedger(ledger, now, 30).days['2026-10-01']).toBeUndefined();
		rmSync(dir, { recursive: true, force: true });
	});

	it('账本损坏时隔离为 .corrupt-<日期> 并显式降级（不当作 $0 悄悄解除护栏）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-corrupt-'));
		const p = join(dir, 'budget.json');
		writeFileSync(p, '{not valid json', 'utf8');
		const loaded = loadBudgetLedger(p);
		expect(loaded.unreadable).toBe(true);
		// 损坏文件已隔离为 .corrupt-<日期>，原路径落盘降级标记（后续读取仍为 degraded，删除该文件后恢复）
		expect(readdirSync(dir).some((name) => name.startsWith('budget.json.corrupt-'))).toBe(true);
		expect(JSON.parse(readFileSync(p, 'utf8')).unreadable).toBe(true);
		const ev = evaluateBudget(loaded, cfg, { sessionId: 's1', dayKey: '2026-12-27' });
		expect(ev.status).toBe('degraded');
		expect(ev.reason).toBe('ledger-unreadable');
		// 损坏标记随记账保留，不能因一次记账就悄悄解除护栏
		const after = recordBudgetSpend(loaded, {
			sessionId: 's1',
			costUsd: 1,
			dayKey: '2026-12-27',
		});
		expect(after.unreadable).toBe(true);
		expect(evaluateBudget(after, cfg, { sessionId: 's1', dayKey: '2026-12-27' }).reason).toBe(
			'ledger-unreadable',
		);
		rmSync(dir, { recursive: true, force: true });
	});
	it('unreadable 标记经 prune/save/load round-trip 仍保留（不会因落盘悄悄解除降档）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-unreadable-roundtrip-'));
		const p = join(dir, 'budget.json');
		const now = new Date(2026, 11, 27).getTime();
		const corrupt = { ...emptyBudgetLedger(), unreadable: true as const };
		const spent = recordBudgetSpend(corrupt, {
			sessionId: 's1',
			costUsd: 1,
			dayKey: '2026-12-27',
		});
		expect(pruneBudgetLedger(spent, now, 30).unreadable).toBe(true);
		saveBudgetLedger(p, spent, now);
		const loaded = loadBudgetLedger(p);
		expect(loaded.unreadable).toBe(true);
		expect(evaluateBudget(loaded, cfg, { sessionId: 's1', dayKey: '2026-12-27' }).reason).toBe(
			'ledger-unreadable',
		);
		rmSync(dir, { recursive: true, force: true });
	});

	it('单据条目字段非法（spentUsd 非有限数值）时按 unreadable 隔离而非让后续比较/格式化抛错', () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-bad-entry-'));
		const p = join(dir, 'budget.json');
		writeFileSync(
			p,
			JSON.stringify({
				version: 1,
				days: { '2026-12-27': { spentUsd: 'oops', unknownCount: 0, turns: 1 } },
				sessions: {},
			}),
			'utf8',
		);
		const loaded = loadBudgetLedger(p);
		expect(loaded.unreadable).toBe(true);
		expect(evaluateBudget(loaded, cfg, { sessionId: 's1', dayKey: '2026-12-27' }).status).toBe(
			'degraded',
		);
		rmSync(dir, { recursive: true, force: true });
	});

	it('损坏账本隔离后立即落盘降级标记：真实调用链（连续 load/evaluate）保持 degraded 直至删除或修复文件', () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-corrupt-persist-'));
		const p = join(dir, 'budget.json');
		writeFileSync(p, '{not valid json', 'utf8');
		const first = loadBudgetLedger(p);
		expect(first.unreadable).toBe(true);
		// 第二次读取（真实运行链路的 budgetAttributionFor 等）不能把「文件不存在」当干净账本
		const second = loadBudgetLedger(p);
		expect(second.unreadable).toBe(true);
		expect(evaluateBudget(second, cfg, { sessionId: 's1', dayKey: '2026-12-27' }).reason).toBe(
			'ledger-unreadable',
		);
		// 删除降级标记文件后恢复
		rmSync(p, { force: true });
		expect(
			evaluateBudget(loadBudgetLedger(p), cfg, { sessionId: 's1', dayKey: '2026-12-27' })
				.status,
		).toBe('ok');
		rmSync(dir, { recursive: true, force: true });
	});

	it('同一天二次损坏的隔离文件不互相覆盖（.corrupt-<日期>-<n>）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-corrupt-collision-'));
		const p = join(dir, 'budget.json');
		writeFileSync(p, '{first bad', 'utf8');
		loadBudgetLedger(p);
		// 第二次损坏：把降级标记文件改坏后再读
		writeFileSync(p, '{second bad', 'utf8');
		loadBudgetLedger(p);
		const quarantined = readdirSync(dir).filter((name) =>
			name.startsWith('budget.json.corrupt-'),
		);
		expect(quarantined).toHaveLength(2);
		rmSync(dir, { recursive: true, force: true });
	});

	it('隔离后回写降级标记失败时回滚 rename，下一次读取仍保持 degraded', () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-corrupt-rollback-'));
		const p = join(dir, 'budget.json');
		writeFileSync(p, '{not valid json', 'utf8');
		// 占住原子写临时路径使其写入失败（EISDIR），模拟隔离后标记回写失败。
		mkdirSync(`${p}.${process.pid}.tmp`);
		const first = loadBudgetLedger(p);
		expect(first.unreadable).toBe(true);
		// rename 已回滚：损坏原文仍在原路径，不会因路径缺失被当成干净账本。
		expect(readFileSync(p, 'utf8')).toBe('{not valid json');
		expect(readdirSync(dir).some((name) => name.startsWith('budget.json.corrupt-'))).toBe(
			false,
		);
		const second = loadBudgetLedger(p);
		expect(second.unreadable).toBe(true);
		expect(evaluateBudget(second, cfg, { sessionId: 's1', dayKey: '2026-12-27' }).reason).toBe(
			'ledger-unreadable',
		);
		rmSync(dir, { recursive: true, force: true });
	});
});

import {
	configureBudgetRuntime,
	recordBudgetTurn,
	budgetDowngradeTier,
	shouldEmitBudgetWarn,
	noteClassifierCost,
	resetBudgetRuntimeForTest,
} from '../../../extensions/auto/pi-model-router/upstream/budget-runtime.js';

describe('pi-model-router 预算运行期接线（ADR-0193）', () => {
	const ctx = { sessionManager: { getSessionId: () => 's1' } };

	it('turn_end 记账后触发 80% 预警且同日去重', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-rt-'));
		resetBudgetRuntimeForTest();
		configureBudgetRuntime(() => join(dir, 'ledger.json'));
		const now = new Date(2026, 11, 27, 10, 0).getTime();
		const ev = await recordBudgetTurn(ctx, { costUsd: 1.7 }, cfg, now);
		expect(ev?.status).toBe('warn');
		expect(shouldEmitBudgetWarn('s1', now)).toBe(true);
		expect(shouldEmitBudgetWarn('s1', now)).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});

	it('达 100% 时给出 general 降档，但 pin/preset 权威优先', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-rt-'));
		resetBudgetRuntimeForTest();
		configureBudgetRuntime(() => join(dir, 'ledger.json'));
		const now = new Date(2026, 11, 27, 11, 0).getTime();
		await recordBudgetTurn(ctx, { costUsd: 2.1 }, cfg, now);
		const gate = budgetDowngradeTier(ctx, cfg, { pinned: false, presetTakeover: false }, now);
		expect(gate?.downgraded).toBe(true);
		expect(gate?.notice).toBeTruthy();
		const pinned = budgetDowngradeTier(ctx, cfg, { pinned: true, presetTakeover: false }, now);
		expect(pinned?.downgraded).toBe(false);
		const preset = budgetDowngradeTier(ctx, cfg, { pinned: false, presetTakeover: true }, now);
		expect(preset?.downgraded).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});

	it('本回合已知判定费用并入账本，未知判定费用计入 unknown 次数', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-rt-classifier-'));
		resetBudgetRuntimeForTest();
		configureBudgetRuntime(() => join(dir, 'ledger.json'));
		const now = new Date(2026, 11, 27, 12, 0).getTime();
		noteClassifierCost(ctx, 0.03);
		noteClassifierCost(ctx, 0.02);
		const ev = await recordBudgetTurn(ctx, { costUsd: 0.1 }, cfg, now);
		expect(ev?.dailyUsd).toBeCloseTo(0.15);
		// 已消费，不带到下一回合
		const ev2 = await recordBudgetTurn(ctx, { costUsd: 0.1 }, cfg, now + 1000);
		expect(ev2?.dailyUsd).toBeCloseTo(0.25);
		noteClassifierCost(ctx, null);
		const ev3 = await recordBudgetTurn(ctx, { costUsd: 0.1 }, cfg, now + 2000);
		expect(ev3?.dailyUsd).toBeCloseTo(0.35);
		expect(ev3?.unknownCount).toBe(1);
		rmSync(dir, { recursive: true, force: true });
	});

	it('护栏关闭时仍按已配置 budget 记账，日中开启不漏计当日花费', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-rt-off-'));
		resetBudgetRuntimeForTest();
		configureBudgetRuntime(() => join(dir, 'ledger.json'));
		const now = new Date(2026, 11, 27, 13, 0).getTime();
		expect(
			await recordBudgetTurn(ctx, { costUsd: 0.6 }, { enabled: false }, now),
		).toBeUndefined();
		const ev = await recordBudgetTurn(
			ctx,
			{ costUsd: 0.6 },
			{ enabled: true, dailyUsdLimit: 1 },
			now + 1000,
		);
		expect(ev?.dailyUsd).toBeCloseTo(1.2);
		expect(ev?.status).toBe('degraded');
		rmSync(dir, { recursive: true, force: true });
	});

	it('未配置 budget 时返回 undefined 且不产生账本 IO', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'budget-rt-unset-'));
		resetBudgetRuntimeForTest();
		configureBudgetRuntime(() => join(dir, 'ledger.json'));
		expect(await recordBudgetTurn(ctx, { costUsd: 1 }, undefined)).toBeUndefined();
		expect(existsSync(join(dir, 'ledger.json'))).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});

	it('账本写盘失败时保持内存态，后续回合继续累计（不静默丢花费）', async () => {
		if (process.platform === 'win32') return;
		const dir = mkdtempSync(join(tmpdir(), 'budget-rt-fail-'));
		const ledgerPath = join(dir, 'ledger.json');
		writeFileSync(ledgerPath, JSON.stringify(emptyBudgetLedger()) + '\n', 'utf8');
		resetBudgetRuntimeForTest();
		configureBudgetRuntime(() => ledgerPath);
		const now = new Date(2026, 11, 27, 14, 0).getTime();
		const first = await recordBudgetTurn(
			ctx,
			{ costUsd: 0.4 },
			{ enabled: true, dailyUsdLimit: 1 },
			now,
		);
		expect(first?.dailyUsd).toBeCloseTo(0.4);
		// 目录只读 + 预置未过期锁：本轮无法获取锁也无法写盘，模拟只读目录/磁盘满
		writeFileSync(`${ledgerPath}.lock`, `${process.pid}\n${Date.now()}\n`, 'utf8');
		chmodSync(dir, 0o555);
		try {
			const second = await recordBudgetTurn(
				ctx,
				{ costUsd: 0.4 },
				{ enabled: true, dailyUsdLimit: 1 },
				now + 1000,
			);
			expect(second?.dailyUsd).toBeCloseTo(0.8);
			const third = await recordBudgetTurn(
				ctx,
				{ costUsd: 0.4 },
				{ enabled: true, dailyUsdLimit: 1 },
				now + 2000,
			);
			expect(third?.dailyUsd).toBeCloseTo(1.2);
			expect(third?.status).toBe('degraded');
		} finally {
			chmodSync(dir, 0o755);
		}
		rmSync(dir, { recursive: true, force: true });
	});
});

import {
	renderPanel,
	costLines,
	type PanelData,
	type PanelState,
} from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';

const theme = { fg: (_t: string, text: string) => text, bold: (text: string) => text };

function panelState(budget?: PanelData['budget']): PanelState {
	return {
		view: 'cost',
		selected: 0,
		expanded: false,
		data: {
			status: {
				enabled: true,
				takeover: 'auto',
				model: 'm',
				tier: 'general',
				tierSource: 'config',
				strategy: 'weighted',
				classifier: 'on',
				pinned: null,
			},
			pool: [],
			decisions: [],
			cost: {
				execution: { cost: null, unknown: 0 },
				classifier: { cost: null, unknown: 0 },
				total: { cost: null, unknown: 0 },
			},
			...(budget ? { budget } : {}),
		},
	};
}

describe('pi-model-router 面板预算视图（T07）', () => {
	it('成本视图渲染预算区（当日/会话/状态/未知次数）且不超宽', () => {
		const state = panelState({
			enabled: true,
			status: 'degraded',
			dailyUsd: 2.1,
			sessionUsd: 0.5,
			unknownCount: 2,
			dailyUsdLimit: 2,
			sessionUsdLimit: 5,
		});
		const lines = costLines(state);
		const text = lines.join('\n');
		expect(text).toContain('预算');
		expect(text).toContain('已达上限·已降档');
		expect(text).toContain('$2.10');
		expect(text).toContain('未知费用 2 次');
		const rendered = renderPanel(state, 80, theme);
		expect(
			rendered.some((line) => line.includes('d/s 改上限') || line.includes('成本与预算')),
		).toBe(true);
	});

	it('未配置预算时不渲染预算区（兼容旧调用）', () => {
		expect(costLines(panelState()).join('\n')).not.toContain('预算');
	});
});

import { visibleWidth } from '@earendil-works/pi-tui';

describe('pi-model-router 面板成本视图宽度约束（T07）', () => {
	it('60 / 80 / 120 列下预算区与 A/B 摘要均不溢出', () => {
		const state = panelState({
			enabled: true,
			status: 'degraded',
			dailyUsd: 2.1,
			sessionUsd: 0.5,
			unknownCount: 2,
			dailyUsdLimit: 2,
			sessionUsdLimit: 5,
		});
		state.data = {
			...state.data,
			abSummary: ['选模策略对照 · general', '  weighted：n=30，胜出概率 95%，均值 0.90'],
		};
		for (const width of [60, 80, 120]) {
			const lines = renderPanel(state, width, theme);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});
});
