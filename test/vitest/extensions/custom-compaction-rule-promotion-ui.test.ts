import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	__setPolicyPathsForTest,
	createDefaultPolicyConfig,
	normalizePolicy,
	reloadPolicy,
	ruleIdentity,
	ruleSemanticFingerprint,
	type PolicyConfig,
} from '../../../extensions/context/custom-compaction/policy.js';
import {
	recordRuleFeedback,
	ruleFeedbackFilePath,
} from '../../../extensions/context/custom-compaction/rule-promotion.js';
import { openRulePromotion } from '../../../extensions/context/custom-compaction/rule-promotion-ui.js';

let root = '';
let userFile = '';
let projectFile = '';
let decisionsDir = '';

const ENTER = '\r';
const ESC = '\x1b';

type PanelLike = {
	handleInput(data: string): void;
	render(width: number): string[];
};
type Script = (panel: PanelLike) => void;

function installCustom(
	ctx: Record<string, unknown>,
	scripts: Script[],
): { readonly calls: number } {
	let calls = 0;
	const queue = [...scripts];
	const ui = ctx.ui as Record<string, unknown>;
	ui.custom = async (
		factory: (
			tui: { terminal: { rows: number }; requestRender: () => void },
			theme: { fg: (c: string, t: string) => string; bold: (t: string) => string },
			kb: Record<string, never>,
			done: (result: unknown) => void,
		) => PanelLike,
	) =>
		new Promise((resolve) => {
			calls++;
			const script = queue.shift();
			const panel = factory(
				{ terminal: { rows: 24 }, requestRender: () => {} },
				{ fg: (_c, t) => t, bold: (t) => t },
				{},
				resolve,
			);
			if (script) script(panel);
			else panel.handleInput(ESC);
		});
	return {
		get calls() {
			return calls;
		},
	};
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'cc-rule-promotion-ui-'));
	userFile = join(root, 'config.json');
	projectFile = join(root, 'project-config.json');
	decisionsDir = join(root, 'decisions');
	__setPolicyPathsForTest({ userFile, projectFile, decisionsDir });
});

afterEach(() => {
	__setPolicyPathsForTest(null);
	rmSync(root, { recursive: true, force: true });
});

function setup(): { cfg: PolicyConfig; ctx: Record<string, unknown> } {
	const base = createDefaultPolicyConfig();
	const cfg = normalizePolicy({
		...base,
		policy: {
			...base.policy,
			rows: [{ when: { minPercent: 40 }, use: 'default' }] as PolicyConfig['policy']['rows'],
		},
	});
	writeFileSync(userFile, JSON.stringify(cfg, null, 2));
	reloadPolicy();
	const row = cfg.policy.rows[0]!;
	mkdirSync(decisionsDir, { recursive: true });
	const record = {
		v: 1 as const,
		ts: '2026-12-20T00:00:00.000Z',
		sessionId: 'sess-1',
		initiator: 'policy' as const,
		decision: 'compact' as const,
		gate: 'ok' as const,
		usage: { tokens: 1, percent: 50 },
		enabled: ['default', 'passthrough'],
		rows: [
			{
				index: 0,
				text: '用量 ≥ 40% → 默认摘要',
				id: ruleIdentity(row),
				fingerprint: ruleSemanticFingerprint(row),
				use: 'default',
			},
		],
		basePlan: ['default'],
		finalPlan: ['default'],
		maskedRows: [],
		advisor: { used: false },
		reason: 'row:default',
	};
	writeFileSync(
		join(decisionsDir, `${new Date().toISOString().slice(0, 10)}.jsonl`),
		`${JSON.stringify(record)}\n`,
	);
	const ctx = {
		hasUI: true,
		mode: 'tui',
		cwd: root,
		model: { provider: 'mock', id: 'm1' },
		modelRegistry: { getAvailable: () => [] },
		ui: { notify: vi.fn() },
		sessionManager: { getSessionId: () => 'sess-1' },
	};
	return { cfg, ctx };
}

/** 默认反馈页：Enter 进方法选择，↓ 选第一个替代方法，Enter 记录。 */
function submitFirstFeedback(p: PanelLike): void {
	p.handleInput(ENTER);
	p.handleInput('\x1b[B');
	p.handleInput(ENTER);
}

describe('custom-compaction /custom-compaction-rule 的底部主视图入口', () => {
	it('已有候选时仍在反馈页提交反馈，停留反馈页后可 Esc 关闭', async () => {
		const { cfg, ctx } = setup();
		const row = cfg.policy.rows[0]!;
		for (const sessionId of ['s1', 's2', 's3']) {
			recordRuleFeedback(root, { row, toMethod: 'passthrough', sessionId });
		}
		const driver = installCustom(ctx, [
			(p) => submitFirstFeedback(p),
			(p) => {
				const out = p.render(80).join('\n');
				expect(out).toContain('[反馈]');
				expect(out).toContain('已记录规则反馈');
				p.handleInput(ESC);
			},
		]);
		await openRulePromotion(ctx as never);
		expect(driver.calls).toBe(2);
		const store = JSON.parse(readFileSync(ruleFeedbackFilePath(root), 'utf8')) as {
			records: Array<{ sessions: string[] }>;
		};
		expect(store.records.some((r) => r.sessions.includes('sess-1'))).toBe(true);
		expect(readFileSync(userFile, 'utf8')).toBe(JSON.stringify(cfg, null, 2));
	});

	it('只有撤销记录时仍默认反馈页，提交后停留并可从页签看其他分类', async () => {
		const { cfg, ctx } = setup();
		const row = cfg.policy.rows[0]!;
		for (const sessionId of ['s1', 's2', 's3']) {
			recordRuleFeedback(root, { row, toMethod: 'passthrough', sessionId });
		}
		const storePath = ruleFeedbackFilePath(root);
		const store = JSON.parse(readFileSync(storePath, 'utf8')) as {
			ignored: string[];
			undos: unknown[];
		};
		store.ignored.push(
			(JSON.parse(readFileSync(storePath, 'utf8')) as { records: Array<{ key: string }> })
				.records[0]!.key,
		);
		store.undos.push({
			id: 'u1',
			project: root,
			targetPath: userFile,
			beforeContent: null,
			afterContent: '{}',
			createdAt: new Date().toISOString(),
			candidateKey: 'k',
			ruleId: ruleIdentity(row),
			fingerprint: ruleSemanticFingerprint(row),
			afterFingerprint: ruleSemanticFingerprint(row),
			fromMethod: 'default',
			toMethod: 'passthrough',
		});
		writeFileSync(storePath, JSON.stringify(store));
		const driver = installCustom(ctx, [
			(p) => submitFirstFeedback(p),
			(p) => p.handleInput(ESC),
		]);
		await openRulePromotion(ctx as never);
		expect(driver.calls).toBe(2);
	});

	it('第 3 个会话形成候选后停在反馈页并提示，Tab 可切到建议页', async () => {
		const { cfg, ctx } = setup();
		const row = cfg.policy.rows[0]!;
		for (const sessionId of ['s1', 's2']) {
			recordRuleFeedback(root, { row, toMethod: 'passthrough', sessionId });
		}
		const driver = installCustom(ctx, [
			(p) => submitFirstFeedback(p),
			(p) => {
				const out = p.render(80).join('\n');
				expect(out).toContain('已形成建议');
				expect(out).toContain('Tab 查看');
				p.handleInput('\t');
				expect(p.render(80).join('\n')).toContain('[建议(1)]');
				p.handleInput(ESC);
			},
		]);
		await openRulePromotion(ctx as never);
		expect(driver.calls).toBe(2);
	});

	it('没有自动命中时仍打开面板并说明原因，不提前静默退出', async () => {
		const { ctx } = setup();
		rmSync(decisionsDir, { recursive: true, force: true });
		let seen = '';
		const driver = installCustom(ctx, [
			(p) => {
				seen = p.render(80).join('\n');
				p.handleInput(ESC);
			},
		]);
		await openRulePromotion(ctx as never);
		expect(driver.calls).toBe(1);
		expect(seen).toContain('当前没有可反馈的自动规则命中');
		expect(seen).toContain('[反馈]  [建议(0)]  [撤销(0)]');
	});
});
