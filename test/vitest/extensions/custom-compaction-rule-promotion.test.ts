import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
	__setPolicyPathsForTest,
	createDefaultPolicyConfig,
	normalizePolicy,
	ruleSemanticFingerprint,
	type PolicyConfig,
} from '../../../extensions/context/custom-compaction/policy.js';
import {
	RULE_FEEDBACK_THRESHOLD,
	RULE_FEEDBACK_MAX_RECORDS,
	RULE_UNDO_MAX_RECORDS,
	applyRulePromotionUndo,
	buildRulePromotionPlan,
	buildRulePromotionPreview,
	commitRulePromotionPlan,
	ignoreRuleCandidate,
	latestAutoRuleHit,
	listRuleCandidates,
	listRulePromotionUndos,
	recordRuleFeedback,
	ruleFeedbackFilePath,
} from '../../../extensions/context/custom-compaction/rule-promotion.js';
import type { DecisionRecord } from '../../../extensions/context/custom-compaction/decisions.js';
import { readFileSync, writeFileSync } from 'node:fs';

let root = '';
let userFile = '';
let projectFile = '';

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'cc-rule-promotion-'));
	userFile = join(root, 'config.json');
	projectFile = join(root, 'project-config.json');
	__setPolicyPathsForTest({ userFile, projectFile, decisionsDir: join(root, 'decisions') });
});

afterEach(() => {
	__setPolicyPathsForTest(null);
	rmSync(root, { recursive: true, force: true });
});

function policyWithRows(
	rows: Array<{ when?: { minPercent?: number }; use: string }>,
): PolicyConfig {
	const base = createDefaultPolicyConfig();
	return normalizePolicy({
		...base,
		policy: { ...base.policy, rows: rows as PolicyConfig['policy']['rows'] },
	});
}

function recordSessions(cfg: PolicyConfig, rowIndex: number, toMethod: string): void {
	const row = cfg.policy.rows[rowIndex]!;
	for (let i = 1; i <= RULE_FEEDBACK_THRESHOLD; i++) {
		recordRuleFeedback(root, {
			row,
			toMethod,
			sessionId: `session-${i}`,
			now: new Date(`2026-12-20T00:0${i}:00.000Z`),
		});
	}
}

describe('custom-compaction 规则级人工反馈证据与候选', () => {
	it('只把明确人工反馈按独立会话计数，达到门槛后形成候选', () => {
		const cfg = policyWithRows([
			{ when: { minPercent: 40 }, use: 'default' },
			{ when: { minPercent: 70 }, use: 'passthrough' },
		]);
		const row = cfg.policy.rows[0]!;
		// 同会话重复与选同一方法不增加证据
		recordRuleFeedback(root, { row, toMethod: 'default', sessionId: 's1' });
		for (let i = 0; i < RULE_FEEDBACK_THRESHOLD - 1; i++) {
			recordRuleFeedback(root, { row, toMethod: 'passthrough', sessionId: `s${i + 1}` });
		}
		recordRuleFeedback(root, { row, toMethod: 'passthrough', sessionId: 's1' });
		expect(listRuleCandidates(root, cfg)).toHaveLength(0);
		recordRuleFeedback(root, { row, toMethod: 'passthrough', sessionId: 's9' });
		const candidates = listRuleCandidates(root, cfg);
		expect(candidates).toHaveLength(1);
		expect(candidates[0]?.rowIndex).toBe(0);
		expect(candidates[0]?.fromMethod).toBe('default');
		expect(candidates[0]?.toMethod).toBe('passthrough');
		expect(candidates[0]?.sessions).toHaveLength(RULE_FEEDBACK_THRESHOLD);
		expect(existsSync(ruleFeedbackFilePath(root))).toBe(true);
	});

	it('规则条件或原方法变化后旧证据不再计入候选，仅换顺序仍可定位', () => {
		const cfg = policyWithRows([
			{ when: { minPercent: 40 }, use: 'default' },
			{ when: { minPercent: 70 }, use: 'passthrough' },
		]);
		recordSessions(cfg, 0, 'passthrough');
		expect(listRuleCandidates(root, cfg)).toHaveLength(1);

		const reordered = policyWithRows([
			{ when: { minPercent: 70 }, use: 'passthrough' },
			{ when: { minPercent: 40 }, use: 'default' },
		]);
		const moved = listRuleCandidates(root, reordered);
		expect(moved).toHaveLength(1);
		expect(moved[0]?.rowIndex).toBe(1);

		const changedCondition = normalizePolicy({
			...cfg,
			policy: {
				...cfg.policy,
				rows: [{ ...cfg.policy.rows[0]!, when: { minPercent: 50 } }, cfg.policy.rows[1]!],
			},
		});
		expect(listRuleCandidates(root, changedCondition)).toHaveLength(0);

		const changedMethod = normalizePolicy({
			...cfg,
			policy: {
				...cfg.policy,
				rows: [{ ...cfg.policy.rows[0]!, use: 'passthrough' }, cfg.policy.rows[1]!],
			},
		});
		expect(listRuleCandidates(root, changedMethod)).toHaveLength(0);
	});

	it('确认采纳只替换目标规则方法，保留其它规则与无关编辑；撤销可安全恢复', () => {
		const cfg = policyWithRows([
			{ when: { minPercent: 40 }, use: 'default' },
			{ when: { minPercent: 70 }, use: 'passthrough' },
		]);
		writeFileSync(userFile, JSON.stringify(cfg, null, 2));
		recordSessions(cfg, 0, 'passthrough');
		const candidate = listRuleCandidates(root, cfg)[0]!;
		const plan = buildRulePromotionPlan(root, cfg, candidate);
		expect(plan.canApply).toBe(true);
		expect(plan.details.join('\n')).toContain('本层改动');
		expect(plan.details.join('\n')).toContain(`目标文件：${userFile}`);
		const committed = commitRulePromotionPlan(root, plan);
		expect(committed.ok).toBe(true);
		const written = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		expect(written.policy.rows[0]?.use).toBe('passthrough');
		expect(written.policy.rows[0]?.id).toBe(candidate.ruleId);
		expect(written.policy.rows[1]?.use).toBe('passthrough');
		expect(listRuleCandidates(root, normalizePolicy(written))).toHaveLength(0);

		// 写入后用户又改了同一配置里的无关字段
		const edited = JSON.parse(readFileSync(userFile, 'utf8')) as Record<string, unknown>;
		edited.extra = { kept: true };
		writeFileSync(userFile, JSON.stringify(edited, null, 2));
		const undo = listRulePromotionUndos(root)[0]!;
		expect(applyRulePromotionUndo(root, undo.id).ok).toBe(true);
		const restored = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig & {
			extra?: { kept?: boolean };
		};
		expect(restored.policy.rows[0]?.use).toBe('default');
		expect(restored.extra).toEqual({ kept: true });
		expect(listRuleCandidates(root, normalizePolicy(restored))).toHaveLength(0);
	});

	it('预览过期拒绝写入；目标规则被后续改动时撤销拒绝且不覆盖', () => {
		const cfg = policyWithRows([{ when: { minPercent: 40 }, use: 'default' }]);
		writeFileSync(userFile, JSON.stringify(cfg, null, 2));
		recordSessions(cfg, 0, 'passthrough');
		const candidate = listRuleCandidates(root, cfg)[0]!;
		const plan = buildRulePromotionPlan(root, cfg, candidate);
		const changed = JSON.parse(readFileSync(userFile, 'utf8')) as Record<string, unknown>;
		changed.extra = 1;
		writeFileSync(userFile, JSON.stringify(changed, null, 2));
		const stale = commitRulePromotionPlan(root, plan);
		expect(stale.ok).toBe(false);
		expect(stale.reason).toContain('预览后已被修改');

		const freshPlan = buildRulePromotionPlan(
			root,
			normalizePolicy(JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig),
			candidate,
		);
		expect(commitRulePromotionPlan(root, freshPlan).ok).toBe(true);
		const undo = listRulePromotionUndos(root)[0]!;
		const after = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		after.policy.rows[0]!.when = { minPercent: 60 };
		writeFileSync(userFile, JSON.stringify(after, null, 2));
		const blocked = applyRulePromotionUndo(root, undo.id);
		expect(blocked.ok).toBe(false);
		expect(blocked.reason).toContain('已变化');
		const untouched = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		expect(untouched.policy.rows[0]?.use).toBe('passthrough');
	});

	it('采纳预览披露补写稳定 id 与「目标文件不存在时落盘全量策略」两处额外改动', () => {
		const cfg = policyWithRows([{ when: { minPercent: 40 }, use: 'default' }]);
		// 旧配置：行上没有显式 id（本次变更前写的 config.json 就是这形态）
		const legacy = JSON.parse(JSON.stringify(cfg)) as PolicyConfig;
		delete legacy.policy.rows[0]!.id;
		writeFileSync(userFile, JSON.stringify(legacy, null, 2));
		recordSessions(cfg, 0, 'passthrough');
		const candidate = listRuleCandidates(root, cfg)[0]!;
		const normalized = normalizePolicy(
			JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig,
		);
		const plan = buildRulePromotionPlan(root, normalized, candidate);
		expect(plan.canApply).toBe(true);
		expect(plan.details.join('\n')).toContain(`补写稳定 id（${candidate.ruleId}）`);
		expect(plan.details.join('\n')).not.toContain('目标文件尚不存在');

		// 目标文件不存在：整份生效策略落盘，必须在确认页说明
		rmSync(userFile, { force: true });
		const fresh = buildRulePromotionPlan(root, normalized, candidate);
		expect(fresh.canApply).toBe(true);
		expect(fresh.details.join('\n')).toContain('目标文件尚不存在');
	});

	it('最近自动规则命中只取自动决策，手动压缩记录不作为反馈目标', () => {
		const cfg = policyWithRows([{ when: { minPercent: 40 }, use: 'default' }]);
		const row = cfg.policy.rows[0]!;
		const base = {
			v: 1 as const,
			ts: '2026-12-20T00:00:00.000Z',
			decision: 'compact' as const,
			gate: 'ok' as const,
			usage: { tokens: 1, percent: 50 },
			enabled: ['default', 'passthrough'],
			rows: [
				{
					index: 0,
					text: '用量 ≥ 40% → 默认摘要',
					id: row.id!,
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
		const manual = { ...base, initiator: 'manual' as const } as DecisionRecord;
		expect(latestAutoRuleHit(cfg, [manual])).toBeUndefined();
		const auto = { ...base, initiator: 'policy' as const } as DecisionRecord;
		const hit = latestAutoRuleHit(cfg, [manual, auto]);
		expect(hit?.rowIndex).toBe(0);
		expect(hit?.use).toBe('default');
	});

	it('忽略候选保留证据并隐藏候选，不改配置', () => {
		const cfg = policyWithRows([{ when: { minPercent: 40 }, use: 'default' }]);
		recordSessions(cfg, 0, 'passthrough');
		const candidate = listRuleCandidates(root, cfg)[0]!;
		ignoreRuleCandidate(root, candidate.key);
		expect(listRuleCandidates(root, cfg)).toHaveLength(0);
		const store = JSON.parse(readFileSync(ruleFeedbackFilePath(root), 'utf8')) as {
			records: unknown[];
			ignored: string[];
		};
		expect(store.records).toHaveLength(1);
		expect(store.ignored).toEqual([candidate.key]);
		expect(existsSync(userFile)).toBe(false);
	});

	it('证据库按最近活跃截断 records，撤销记录有容量上限（不按文件顺序淘汰）', () => {
		const cfg = policyWithRows([{ when: { minPercent: 40 }, use: 'default' }]);
		const now = new Date('2026-12-20T12:00:00.000Z');
		const base = {
			project: resolve(root),
			ruleId: 'r-x',
			fingerprint: 'f-x',
			ruleText: 'x',
			fromMethod: 'default',
			toMethod: 'passthrough',
			sessions: ['s'],
			firstAt: now.toISOString(),
		};
		// k-0 在文件里排在最先，但 lastAt 最新（最近仍被确认），必须保留；k-N 的 lastAt 最旧
		const records = Array.from({ length: RULE_FEEDBACK_MAX_RECORDS + 1 }, (_, i) => ({
			...base,
			key: `k-${i}`,
			lastAt: new Date(now.getTime() - (i === 0 ? 0 : i) * 1000).toISOString(),
		}));
		const undos = Array.from({ length: RULE_UNDO_MAX_RECORDS + 3 }, (_, i) => ({
			id: `u-${i}`,
			project: resolve(root),
			targetPath: userFile,
			beforeContent: null,
			afterContent: '{}\n',
			createdAt: new Date(
				now.getTime() - (RULE_UNDO_MAX_RECORDS + 3 - i) * 1000,
			).toISOString(),
			candidateKey: `k-${i}`,
			ruleId: 'r-x',
			fingerprint: 'f-x',
			afterFingerprint: 'f-x',
			fromMethod: 'default',
			toMethod: 'passthrough',
		}));
		writeFileSync(
			ruleFeedbackFilePath(root),
			`${JSON.stringify({ version: 1, records, ignored: [], undos }, null, 2)}\n`,
		);

		const keptUndos = listRulePromotionUndos(root, now);
		expect(keptUndos).toHaveLength(RULE_UNDO_MAX_RECORDS);
		expect(keptUndos.some((u) => u.id === 'u-0')).toBe(false);
		expect(keptUndos[0]?.id).toBe(`u-${RULE_UNDO_MAX_RECORDS + 2}`);

		// 触发一次写盘，看 records 的保留集：最旧的 lastAt 被淘汰，k-0 仍在
		recordRuleFeedback(root, {
			row: cfg.policy.rows[0]!,
			toMethod: 'passthrough',
			sessionId: 's-new',
			now,
		});
		const saved = JSON.parse(readFileSync(ruleFeedbackFilePath(root), 'utf8')) as {
			records: Array<{ key: string }>;
		};
		expect(saved.records.some((r) => r.key === 'k-0')).toBe(true);
		expect(saved.records.some((r) => r.key === `k-${RULE_FEEDBACK_MAX_RECORDS}`)).toBe(false);
		expect(saved.records.length).toBeLessThanOrEqual(RULE_FEEDBACK_MAX_RECORDS + 1);
	});

	it('证据库条目畸形时快速失败，不静默丢弃后覆写', () => {
		const cfg = policyWithRows([{ when: { minPercent: 40 }, use: 'default' }]);
		const storePath = ruleFeedbackFilePath(root);
		const broken = JSON.stringify({
			version: 1,
			records: [{ key: 123 }],
			ignored: [],
			undos: [],
		});
		writeFileSync(storePath, broken);
		expect(() =>
			recordRuleFeedback(root, {
				row: cfg.policy.rows[0]!,
				toMethod: 'passthrough',
				sessionId: 'session-1',
			}),
		).toThrow(/结构不受支持/);
		expect(readFileSync(storePath, 'utf8')).toBe(broken);
	});

	it('预览展示目标文件、目标规则、拟替换方法、证据、作用域与撤销说明，且不写配置', () => {
		const cfg = policyWithRows([{ when: { minPercent: 40 }, use: 'default' }]);
		recordSessions(cfg, 0, 'passthrough');
		const candidate = listRuleCandidates(root, cfg)[0]!;
		const before = existsSync(userFile) ? 'present' : 'absent';
		const preview = buildRulePromotionPreview(root, cfg, candidate);
		const details = preview.details.join('\n');
		expect(preview.canApply).toBe(true);
		expect(details).toContain(`目标文件：${userFile}`);
		expect(details).toContain('用量 ≥ 40%');
		expect(details).toContain('default');
		expect(details).toContain('passthrough');
		expect(details).toContain(`${RULE_FEEDBACK_THRESHOLD} 个独立会话`);
		expect(details).toContain('作用域');
		expect(details).toContain('撤销');
		expect(existsSync(userFile) ? 'present' : 'absent').toBe(before);
	});
});

describe('modelGroups 策略的规则定位（与 decide() 同口径的分组感知）', () => {
	function groupedPolicy(): PolicyConfig {
		const base = createDefaultPolicyConfig();
		return normalizePolicy({
			...base,
			policy: {
				...base.policy,
				modelGroups: [{ model: '*', rows: [{ when: { minPercent: 20 }, use: 'default' }] }],
			} as PolicyConfig['policy'],
		});
	}

	function recordGroupSessions(cfg: PolicyConfig, group: string): void {
		const row = cfg.policy.modelGroups![0]!.rows[0]!;
		for (let i = 1; i <= RULE_FEEDBACK_THRESHOLD; i++) {
			recordRuleFeedback(root, {
				row,
				toMethod: 'passthrough',
				sessionId: `s${i}`,
				group,
				now: new Date(`2026-12-20T00:0${i}:00.000Z`),
			});
		}
	}

	it('目标文件只写 modelGroups（无 policy.rows、行无显式 id）时预览/采纳/撤销不抛错', () => {
		const cfg = groupedPolicy();
		// 磁盘原文：只有 modelGroups，无顶层 rows，行上没有显式 id
		const raw = JSON.parse(JSON.stringify(cfg)) as PolicyConfig;
		delete (raw.policy as { rows?: unknown }).rows;
		for (const group of raw.policy.modelGroups ?? []) {
			for (const row of group.rows) row.id = undefined;
		}
		writeFileSync(userFile, JSON.stringify(raw, null, 2));
		recordGroupSessions(cfg, '*');

		const candidates = listRuleCandidates(root, cfg);
		expect(candidates).toHaveLength(1);
		expect(candidates[0]?.groupIndex).toBe(0);
		const plan = buildRulePromotionPlan(root, cfg, candidates[0]!);
		expect(plan.canApply).toBe(true);
		expect(commitRulePromotionPlan(root, plan).ok).toBe(true);
		const written = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		expect(written.policy.modelGroups?.[0]?.rows[0]?.use).toBe('passthrough');
		expect(written.policy.rows).toBeUndefined();

		const undo = listRulePromotionUndos(root)[0]!;
		expect(applyRulePromotionUndo(root, undo.id).ok).toBe(true);
		const restored = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		expect(restored.policy.modelGroups?.[0]?.rows[0]?.use).toBe('default');
	});

	it('分组行与顶层默认行同语义时定位到分组行，不改那条 decide() 忽略的顶层规则', () => {
		const cfg = groupedPolicy();
		const groupRow = cfg.policy.modelGroups![0]!.rows[0]!;
		// 顶层默认行与分组行同语义（同 id / 同指纹）
		expect(cfg.policy.rows[0]?.id).toBe(groupRow.id);
		writeFileSync(userFile, JSON.stringify(cfg, null, 2));
		recordGroupSessions(cfg, '*');

		const candidate = listRuleCandidates(root, cfg)[0]!;
		expect(candidate.groupIndex).toBe(0);
		const plan = buildRulePromotionPlan(root, cfg, candidate);
		expect(plan.canApply).toBe(true);
		expect(plan.details.join('\n')).toContain('分组 *');
		expect(commitRulePromotionPlan(root, plan).ok).toBe(true);
		const written = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		expect(written.policy.modelGroups?.[0]?.rows[0]?.use).toBe('passthrough');
		// decide() 在 modelGroups 存在时不看顶层 rows，绝不能被改
		expect(written.policy.rows?.[0]?.use).toBe('default');

		const undo = listRulePromotionUndos(root)[0]!;
		expect(applyRulePromotionUndo(root, undo.id).ok).toBe(true);
		const restored = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		expect(restored.policy.modelGroups?.[0]?.rows[0]?.use).toBe('default');
		expect(restored.policy.rows?.[0]?.use).toBe('default');
	});
});

describe('采纳补写 id 的撤销与撤销后抑制', () => {
	it('撤销移除本次补写的稳定 id，且候选在新会话确认前不重提', () => {
		const cfg = policyWithRows([
			{ when: { minPercent: 40 }, use: 'default' },
			{ when: { minPercent: 70 }, use: 'passthrough' },
		]);
		const legacy = JSON.parse(JSON.stringify(cfg)) as PolicyConfig;
		legacy.policy.rows[0]!.id = undefined;
		writeFileSync(userFile, JSON.stringify(legacy, null, 2));
		const normalized = normalizePolicy(
			JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig,
		);
		recordSessions(normalized, 0, 'passthrough');
		const candidate = listRuleCandidates(root, normalized)[0]!;
		const plan = buildRulePromotionPlan(root, normalized, candidate);
		expect(plan.addedRuleId).toBe(true);
		expect(commitRulePromotionPlan(root, plan).ok).toBe(true);
		const written = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		expect(written.policy.rows[0]?.id).toBe(candidate.ruleId);

		const t1 = new Date('2026-12-20T01:00:00.000Z');
		const undo = listRulePromotionUndos(root)[0]!;
		expect(undo.addedRuleId).toBe(true);
		expect(applyRulePromotionUndo(root, undo.id, t1).ok).toBe(true);
		const restored = JSON.parse(readFileSync(userFile, 'utf8')) as PolicyConfig;
		expect(restored.policy.rows[0]?.id).toBeUndefined();
		expect(restored.policy.rows[0]?.use).toBe('default');
		// 撤销后不立即重提
		expect(listRuleCandidates(root, normalizePolicy(restored), t1)).toHaveLength(0);
		// 更晚的新会话确认才让候选回来
		const t2 = new Date('2026-12-21T00:00:00.000Z');
		recordRuleFeedback(root, {
			row: restored.policy.rows[0]!,
			toMethod: 'passthrough',
			sessionId: 'session-9',
			now: t2,
		});
		expect(listRuleCandidates(root, normalizePolicy(restored), t2)).toHaveLength(1);
	});
});
