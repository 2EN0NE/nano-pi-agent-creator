/**
 * custom-compaction 规则提升底部主视图 — headless 测试（SPEC-0008 / ADR-0139）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeThemeColors } from '@zenone/pi-tui-helpers';
import { assertWithinWidth, makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import {
	__setPolicyPathsForTest,
	createDefaultPolicyConfig,
	loadPolicy,
	normalizePolicy,
	reloadPolicy,
	ruleIdentity,
} from '../../../extensions/context/custom-compaction/policy.js';
import {
	listRuleCandidates,
	recordRuleFeedback,
	type RulePromotionUndoRecord,
} from '../../../extensions/context/custom-compaction/rule-promotion.js';
import {
	RulePromotionPanel,
	type RulePromotionPanelResult,
} from '../../../extensions/context/custom-compaction/rule-promotion-panel.js';

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const ENTER = '\r';
const ESC = '\x1b';
const TAB = '\t';

let root = '';
let userFile = '';
let projectFile = '';
let decisionsDir = '';

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'cc-rule-panel-'));
	userFile = join(root, 'config.json');
	projectFile = join(root, 'project-config.json');
	decisionsDir = join(root, 'decisions');
	__setPolicyPathsForTest({ userFile, projectFile, decisionsDir });
	const base = createDefaultPolicyConfig();
	const cfg = normalizePolicy({
		...base,
		policy: {
			...base.policy,
			rows: [{ when: { minPercent: 40 }, use: 'default' }],
		},
	});
	writeFileSync(userFile, JSON.stringify(cfg, null, 2));
	reloadPolicy();
	const row = cfg.policy.rows[0]!;
	for (const sessionId of ['s1', 's2', 's3']) {
		recordRuleFeedback(root, { row, toMethod: 'passthrough', sessionId });
	}
});

afterEach(() => {
	__setPolicyPathsForTest(null);
	rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const policy = loadPolicy(() => {
		throw new Error('unexpected legacy migration');
	});
	const candidates = listRuleCandidates(root, policy);
	const candidate = candidates[0]!;
	const undo: RulePromotionUndoRecord = {
		id: 'u1',
		project: root,
		targetPath: userFile,
		beforeContent: null,
		afterContent: '{}',
		createdAt: '2026-12-20T00:00:00.000Z',
		candidateKey: 'k',
		ruleId: ruleIdentity(candidate.row),
		fingerprint: candidate.fingerprint,
		afterFingerprint: candidate.fingerprint,
		fromMethod: 'default',
		toMethod: 'passthrough',
		addedRuleId: true,
	};
	const results: RulePromotionPanelResult[] = [];
	const panel = new RulePromotionPanel(
		{
			cwd: root,
			policy,
			candidates,
			undos: [undo],
			feedback: {
				ruleText: candidate.ruleText,
				currentMethod: '默认摘要（default）',
				methods: [{ id: 'passthrough', label: '直通(不压缩)', description: '可用' }],
			},
		},
		makeThemeColors(makeMockTheme()),
		(r) => results.push(r),
		() => 24,
	);
	return { panel, results, policy, candidate };
}

const plain = (panel: RulePromotionPanel, width = 80): string[] =>
	panel.render(width).map(stripAnsi);

describe('RulePromotionPanel 渲染与交互', () => {
	it('横排页签「反馈 / 建议 / 撤销」，默认反馈页，多宽度不超宽、纯横线、无方角/emoji', () => {
		const { panel } = fixture();
		for (const width of [48, 80, 120]) {
			assertWithinWidth(panel.render(width), width);
		}
		const out = plain(panel).join('\n');
		for (const bad of ['│', '┌', '┐', '└', '┘', '✓', '✗', '📋', '✅']) {
			expect(out).not.toContain(bad);
		}
		expect(out).toContain('── custom-compaction');
		expect(out).toContain('[反馈]  [建议(1)]  [撤销(1)]');
		expect(out).toContain('> 为这条规则建议其他方法');
		expect(out).toContain('Enter 选方法');
	});

	it('Tab 切页签并按页签保留选中；建议/撤销确认默认焦点在返回', () => {
		const { panel, results } = fixture();
		panel.handleInput(TAB);
		expect(plain(panel).join('\n')).toContain('[反馈]  [建议(1)]  [撤销(1)]');
		expect(plain(panel).join('\n')).toContain('> ');
		expect(plain(panel).join('\n')).toContain('→ 直通(不压缩)');
		panel.handleInput(ENTER);
		expect(plain(panel).join('\n')).toContain('> 返回建议');
		panel.handleInput(ENTER);
		expect(results).toHaveLength(0);
		expect(plain(panel).join('\n')).toContain('→ 直通(不压缩)');
		panel.handleInput(ENTER);
		panel.handleInput(DOWN);
		expect(plain(panel).join('\n')).toContain('> 确认替换方法');
		panel.handleInput(ENTER);
		const adopted = results.at(-1);
		expect(adopted?.action).toBe('adopt');
		if (adopted?.action === 'adopt') {
			expect(adopted.plan.targetPath).toBe(userFile);
		}

		const { panel: p2, results: r2 } = fixture();
		p2.handleInput(TAB); // 建议
		p2.handleInput(TAB); // 撤销
		expect(plain(p2).join('\n')).toContain('规则');
		p2.handleInput(ENTER);
		expect(plain(p2).join('\n')).toContain('> 返回撤销列表');
		p2.handleInput(ENTER);
		p2.handleInput(ENTER);
		p2.handleInput(DOWN);
		p2.handleInput(ENTER);
		expect(r2.at(-1)).toMatchObject({ action: 'undo', undoId: 'u1' });
	});

	it('反馈页进入方法选择：不预选替代方法；↑↓ 选择后 Enter 记录；Esc 返回', () => {
		const { panel, results } = fixture();
		panel.handleInput(ENTER);
		const methodScreen = plain(panel).join('\n');
		expect(methodScreen).toContain('参照：当时方法是');
		expect(methodScreen).not.toContain('> 直通(不压缩)');
		expect(methodScreen).toContain('未选择替代方法');
		panel.handleInput(ESC);
		expect(plain(panel).join('\n')).toContain('[反馈]  [建议(1)]  [撤销(1)]');
		panel.handleInput(ENTER);
		panel.handleInput(ENTER); // 未选择时 Enter 不提交
		expect(results).toHaveLength(0);
		panel.handleInput(DOWN);
		panel.handleInput(ENTER);
		expect(results[0]).toEqual({ action: 'feedback', methodId: 'passthrough' });
	});

	it('d 忽略候选；仅撤销无建议时仍可落反馈页并切页查看', () => {
		const { panel, results } = fixture();
		panel.handleInput(TAB); // 建议
		panel.handleInput('d');
		expect(results[0]).toEqual({ action: 'ignore', candidateKey: expect.any(String) });

		const base = createDefaultPolicyConfig();
		const policy = normalizePolicy({
			...base,
			policy: { ...base.policy, rows: [] },
		});
		const results2: RulePromotionPanelResult[] = [];
		const p2 = new RulePromotionPanel(
			{ cwd: root, policy, candidates: [], undos: [], feedback: undefined },
			makeThemeColors(makeMockTheme()),
			(r) => results2.push(r),
			() => 24,
		);
		const out = plain(p2).join('\n');
		expect(out).toContain('当前没有可反馈的自动规则命中');
		expect(out).toContain('[反馈]  [建议(0)]  [撤销(0)]');
		p2.handleInput(TAB);
		expect(plain(p2).join('\n')).toContain('当前没有规则提升建议');
		p2.handleInput(TAB);
		expect(plain(p2).join('\n')).toContain('当前没有可撤销的规则提升记录');
	});

	it('各视图/确认页行数恒定且不超过 18 行', () => {
		const { panel } = fixture();
		const rows = plain(panel).length;
		expect(rows).toBeLessThanOrEqual(18);
		for (const key of [TAB, TAB]) {
			panel.handleInput(key);
			expect(plain(panel)).toHaveLength(rows);
		}
		panel.handleInput(ENTER);
		expect(plain(panel)).toHaveLength(rows);
		expect(plain(panel).join('\n')).toContain('> 返回撤销列表');
		expect(plain(panel).join('\n')).toContain('确认撤销');
		panel.handleInput(ESC);
		const { panel: p2 } = fixture();
		p2.handleInput(ENTER);
		expect(plain(p2)).toHaveLength(rows);
		expect(plain(p2).join('\n')).toContain('参照：当时方法是');
	});
});

describe('主题色与三行页脚', () => {
	const ansiColors = () =>
		makeThemeColors({
			fg: (color: string, text: string) =>
				color === 'accent'
					? `\x1b[36m${text}\x1b[0m`
					: color === 'dim'
						? `\x1b[2m${text}\x1b[0m`
						: text,
			bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
		});

	it('顶边框/当前页签/选中项/上下文使用 accent，分隔线与说明使用 dim', () => {
		const { policy, candidate } = fixture();
		const panel = new RulePromotionPanel(
			{
				cwd: root,
				policy,
				candidates: [candidate],
				undos: [],
				feedback: {
					ruleText: candidate.ruleText,
					currentMethod: '默认摘要（default）',
					methods: [{ id: 'passthrough', label: '直通(不压缩)' }],
				},
			},
			ansiColors(),
			() => {},
			() => 24,
		);
		const raw = panel.render(80);
		expect(raw[0]).toContain('\x1b[36m');
		expect(raw[1]).toContain('\x1b[36m');
		const selected = raw.find((line) => stripAnsi(line).includes('> 为这条规则建议其他方法'));
		expect(selected).toContain('\x1b[36m');
		expect(selected).toContain('\x1b[1m');
		expect(raw.some((line) => line.includes('\x1b[2m'))).toBe(true);
		const out = raw.map(stripAnsi).join('\n');
		expect(out).toContain('反馈只记录这次选择');
		expect(out).toContain('Enter 选方法');
		expect(raw).toHaveLength(plain(panel).length);
	});
});
