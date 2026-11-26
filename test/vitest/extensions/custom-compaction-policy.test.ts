/**
 * custom-compaction policy — 策略模型（ADR-0109）纯函数测试
 *
 * 覆盖：
 *   - 迁移：旧配置 → 新结构，行按阈值降序，行为等价（40%→默认、85%→重方法、20%→wait）
 *   - 决定器：首命中、AND 组合条件、use=wait、fallback、默认全序（loss↑ cost↑，unknown 不参与）
 *   - 遮蔽行：无条件后续行被标记
 *   - 决策记录：必有字段齐全、advisor 未参与时仍写出 used:false
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
	__setPolicyPathsForTest,
	computeUnreachableRows,
	conditionMatches,
	decide,
	defaultOrder,
	deriveLegacyView,
	describeRow,
	loadPolicy,
	migrateLegacyConfig,
	normalizePolicy,
	reloadPolicy,
	savePolicy,
	type CompactionMethod,
	type CompactionPolicy,
	type PolicyConfig,
} from '../../../extensions/context/custom-compaction/policy.js';
import {
	evaluateGates,
	readGateState,
} from '../../../extensions/context/custom-compaction/gates.js';
import type { ContextSnapshot } from '../../../extensions/context/custom-compaction/snapshot.js';
import type { DecisionRecord } from '../../../extensions/context/custom-compaction/decisions.js';
import {
	appendDecision,
	buildDecisionRecord,
	decisionLogPath,
} from '../../../extensions/context/custom-compaction/decisions.js';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
	CompactionConfig,
	CompactionProfile,
} from '../../../extensions/context/custom-compaction/types.js';

/** 与现网一致的旧配置：default(35%, summarize) + smart-compact(60%, adapter) */
function legacyConfig(): CompactionConfig {
	return {
		profiles: {
			default: {
				id: 'default',
				name: 'Default',
				model: 'current',
				trigger: { type: 'context_percent', threshold: 35 },
				mechanism: { type: 'summarize' },
				prompt: '',
				autoContinue: true,
				injectContinueText: false,
				autoContinueMessage: '',
			},
			'smart-compact': {
				id: 'smart-compact',
				name: 'Smart',
				model: 'current',
				trigger: { type: 'context_percent', threshold: 60 },
				mechanism: { type: 'adapter', adapterId: 'smart_compact' },
				prompt: '',
				autoContinue: false,
				injectContinueText: false,
				autoContinueMessage: '',
			},
		},
		// 注意：顺序与阈值顺序相反（现网真实情况）
		enabledProfileIds: ['smart-compact', 'default'],
		triggerGranularity: 'agent_turn',
		routingRules: [],
	};
}

const ALL_AVAILABLE = ['default', 'smart-compact'];

function usageAt(percent: number, window = 200_000) {
	return { tokens: Math.round((percent / 100) * window), percent, window };
}

describe('migrateLegacyConfig', () => {
	it('按阈值降序生成行，保持旧 tiebreak 下的行为', () => {
		const cfg = migrateLegacyConfig(legacyConfig());
		expect(cfg.policy.rows.map((r) => r.use)).toEqual(['smart-compact', 'default']);
		expect(cfg.policy.rows[0].when).toEqual({ minPercent: 60 });
		expect(cfg.policy.rows[1].when).toEqual({ minPercent: 35 });
	});

	it('方法画像：summarize 声明为 summarize，adapter 未自述则为 unknown', () => {
		const cfg = migrateLegacyConfig(legacyConfig());
		expect(cfg.methods.default.profile.loss).toBe('summarize');
		expect(cfg.methods['smart-compact'].profile.loss).toBe('unknown');
		expect(cfg.methods['smart-compact'].executor.kind).toBe('external');
	});

	it('候选集来自 enabledProfileIds，fallback 默认 wait（无触发条件满足则不压）', () => {
		const cfg = migrateLegacyConfig(legacyConfig());
		expect(cfg.policy.candidates).toEqual(['smart-compact', 'default']);
		expect(cfg.policy.fallback).toBe('wait');
	});

	it('行为等价：40% 用默认方法、85% 用重方法、20% 不压', () => {
		const cfg = migrateLegacyConfig(legacyConfig());
		const at = (p: number) =>
			decide(cfg.policy, cfg.methods, { usage: usageAt(p), available: ALL_AVAILABLE });

		expect(at(40).kind).toBe('compact');
		expect(at(40).plan[0]).toBe('default');
		expect(at(85).plan[0]).toBe('smart-compact');
		expect(at(20).kind).toBe('wait');
	});

	it('未启用的 profile 不生成条件行（启用集是第一道闸）', () => {
		const legacy = legacyConfig();
		// alt 未启用，且阈值极低（若生成行会抢占所有低用量场景）
		legacy.profiles.alt = {
			...legacy.profiles.default,
			id: 'alt',
			name: 'alt',
			trigger: { type: 'context_percent', threshold: 1 },
			mechanism: { type: 'pass_through' },
		};
		legacy.enabledProfileIds = ['default'];
		const cfg = migrateLegacyConfig(legacy);
		expect(cfg.policy.rows.map((r) => r.use)).not.toContain('alt');
		expect(cfg.policy.candidates).not.toContain('alt');
		// 决策不得选中未启用方法
		const at = (p: number) =>
			decide(cfg.policy, cfg.methods, {
				usage: usageAt(p),
				available: [...ALL_AVAILABLE, 'alt'],
			});
		expect(at(5).plan).not.toContain('alt');
	});

	it('未启用的 profile 带 matchModel 时不生成行（启用集闸覆盖前置行）', () => {
		const legacy = legacyConfig();
		legacy.profiles.heavy = {
			...legacy.profiles.default,
			id: 'heavy',
			name: 'heavy',
			matchModel: 'anthropic/',
		};
		legacy.enabledProfileIds = ['default'];
		const cfg = migrateLegacyConfig(legacy);

		// 不能出现指向未启用方法的行：否则 decide() 走 unused 分支 → wait → 遮蔽后续阈值行
		expect(cfg.policy.rows.every((r) => r.use !== 'heavy')).toBe(true);
		const at = (model: string) =>
			decide(cfg.policy, cfg.methods, {
				usage: usageAt(70),
				modelSpec: model,
				available: [...ALL_AVAILABLE, 'heavy'],
			});
		// 命中 anthropic 模型时仍应按阈值行压 default，而不是被死行挡成 wait
		expect(at('anthropic/claude').kind).toBe('compact');
		expect(at('anthropic/claude').plan[0]).toBe('default');
	});

	it('无 trigger 的 profile 迁移为「永不自动触发」（不是无条件行）', () => {
		const legacy = legacyConfig();
		legacy.profiles.nothr = {
			...legacy.profiles.default,
			id: 'nothr',
			name: 'nothr',
			// 旧配置里 trigger 字段缺失 = 无有效阈值（`shouldTrigger()` 恒 false）。
			// 类型上 trigger 必填，但真实旧 json 里可以没有这个键，故显式模拟缺失。
			trigger: undefined as unknown as CompactionProfile['trigger'],
		};
		legacy.enabledProfileIds = ['default', 'nothr'];
		const cfg = migrateLegacyConfig(legacy);

		const row = cfg.policy.rows.find((r) => r.use === 'nothr');
		expect(row).toBeDefined();
		// 旧语义：threshold 缺失 = shouldTrigger() 恒 false ⇒ 永不自动触发
		expect(row?.when).toEqual({ minPercent: 100 });
		const at = (p: number) =>
			decide(cfg.policy, cfg.methods, {
				usage: usageAt(p),
				available: [...ALL_AVAILABLE, 'nothr'],
			});
		expect(at(1).plan).not.toContain('nothr');
		expect(at(1).kind).toBe('wait');
	});

	it('路由行并入目标方法阈值（旧语义：只在已触发的方法里选）', () => {
		const legacy = legacyConfig();
		legacy.enabledProfileIds = ['default', 'smart-compact'];
		legacy.routingRules = [{ model: 'anthropic/', targetProfileId: 'default' }];
		const cfg = migrateLegacyConfig(legacy);

		const row = cfg.policy.rows[0];
		expect(row.use).toBe('default');
		// 必须同时带模型与目标阈值（default 是 35%）
		expect(row.when).toEqual({ minPercent: 35, model: 'anthropic/' });

		const at = (p: number) =>
			decide(cfg.policy, cfg.methods, {
				usage: usageAt(p),
				modelSpec: 'anthropic/claude',
				available: ALL_AVAILABLE,
			});
		// 低于目标阈值 → 不压（旧实现里 target 不在 triggered 集合内，路由被跳过）
		expect(at(5).kind).toBe('wait');
		expect(at(30).kind).toBe('wait');
		// 越过阈值 → 命中路由行
		expect(at(40).plan[0]).toBe('default');
	});

	it('路由规则与 matchModel 变成前置行', () => {
		const legacy = legacyConfig();
		legacy.routingRules = [{ model: 'anthropic/', targetProfileId: 'default' }];
		legacy.profiles.default.matchModel = 'openai/gpt';
		const cfg = migrateLegacyConfig(legacy);
		// 前置行也带目标方法自身阈值（旧语义：路由只在"已触发"的方法里选）
		expect(cfg.policy.rows[0]).toEqual({
			when: { minPercent: 35, model: 'anthropic/' },
			use: 'default',
		});
		expect(cfg.policy.rows[1]).toEqual({
			when: { minPercent: 35, model: 'openai/gpt' },
			use: 'default',
		});
	});
});

describe('conditionMatches', () => {
	it('AND 组合：任一维度不满足即不命中', () => {
		const input = { usage: usageAt(70), available: ALL_AVAILABLE, modelSpec: 'openai/gpt-5' };
		expect(conditionMatches({ minPercent: 60 }, input)).toBe(true);
		expect(conditionMatches({ minPercent: 60, model: 'anthropic/' }, input)).toBe(false);
		expect(conditionMatches({ minPercent: 80 }, input)).toBe(false);
	});

	it('percent 为 null 时百分比条件不命中（压缩后无新 usage 的窗口）', () => {
		const input = { usage: { tokens: 1000, percent: null }, available: ALL_AVAILABLE };
		expect(conditionMatches({ minPercent: 10 }, input)).toBe(false);
		expect(conditionMatches({ minTokens: 500 }, input)).toBe(true);
	});

	it('remainingBelow 需要窗口信息', () => {
		const withWindow = { usage: usageAt(95), available: ALL_AVAILABLE };
		expect(conditionMatches({ remainingBelow: 20_000 }, withWindow)).toBe(true);
		const noWindow = { usage: { tokens: 190_000, percent: 95 }, available: ALL_AVAILABLE };
		expect(conditionMatches({ remainingBelow: 20_000 }, noWindow)).toBe(false);
	});
});

describe('defaultOrder / decide', () => {
	const methods: Record<string, CompactionMethod> = {
		cheap: {
			id: 'cheap',
			label: 'cheap',
			executor: { kind: 'llm' },
			profile: { loss: 'summarize', cost: 'cheap' },
			aftermath: {},
		},
		structured: {
			id: 'structured',
			label: 'structured',
			executor: { kind: 'llm' },
			profile: { loss: 'structural', cost: 'expensive' },
			aftermath: {},
		},
		aggressive: {
			id: 'aggressive',
			label: 'aggressive',
			executor: { kind: 'llm' },
			profile: { loss: 'aggressive', cost: 'free' },
			aftermath: {},
		},
		unknownLoss: {
			id: 'unknownLoss',
			label: 'unknown',
			executor: { kind: 'external', adapterId: 'x' },
			profile: { loss: 'unknown', cost: 'cheap' },
			aftermath: {},
		},
	};

	function policy(over: Partial<CompactionPolicy> = {}): CompactionPolicy {
		return {
			id: 'p',
			label: 'p',
			gates: {
				enabled: true,
				minMessagesSinceCompact: 2,
				cooldownMs: 1000,
				maxConsecutiveIneffective: 2,
			},
			rows: [],
			fallback: 'wait',
			candidates: ['cheap', 'structured', 'aggressive', 'unknownLoss'],
			advisor: { enabled: false, minConfidence: 0.7 },
			...over,
		};
	}

	it('默认全序 = loss 升序 → cost 升序，unknown 不参与', () => {
		expect(defaultOrder(policy(), methods)).toEqual(['structured', 'cheap', 'aggressive']);
	});

	it('首命中行生效；其后的无条件行被标记为遮蔽', () => {
		const p = policy({
			rows: [
				{ when: { minPercent: 60 }, use: 'structured' },
				{ use: 'cheap' },
				{ use: 'aggressive' },
			],
		});
		const d = decide(p, methods, { usage: usageAt(70), available: Object.keys(methods) });
		expect(d.rowIndex).toBe(0);
		expect(d.plan[0]).toBe('structured');
		expect(d.maskedRows).toEqual([1, 2]);
	});

	it('`when: {}`（清空最后一个条件的残留）等同无条件行，后继行仍算遮蔽', () => {
		// 空对象的条件求值恒真，行为就是无条件行；只判 `when === undefined` 会漏报遮蔽。
		const p = policy({
			rows: [
				{ when: { minPercent: 60 }, use: 'structured' },
				{ when: {}, use: 'cheap' },
				{ when: { minPercent: 10 }, use: 'aggressive' },
			],
		});
		expect([...computeUnreachableRows(p)]).toEqual([2]);
	});

	it('旧路径（无 modelGroups）把分组专用条件当“不参与”，不是“永不命中”', () => {
		// 手写配置把这两个维度写进全局表时，旧路径求不出值；告警后忽略该维度，
		// 不得把整行变成永远走不到的死行。
		expect(
			conditionMatches(
				{ minCompressibleTokens: 20_000 },
				{ usage: usageAt(70), available: [] },
			),
		).toBe(true);
		expect(
			conditionMatches(
				{ projectedRemainingAtMost: 10_000, minPercent: 60 },
				{ usage: usageAt(70), available: [] },
			),
		).toBe(true);
		expect(
			conditionMatches(
				{ projectedRemainingAtMost: 10_000, minPercent: 60 },
				{ usage: usageAt(10), available: [] },
			),
		).toBe(false);
	});

	it('use=wait 时计划为空', () => {
		const p = policy({ rows: [{ when: { minPercent: 50 }, use: 'wait' }] });
		const d = decide(p, methods, { usage: usageAt(60), available: Object.keys(methods) });
		expect(d.kind).toBe('wait');
		expect(d.plan).toEqual([]);
	});

	it('行指向不可用方法 → wait 且原因带 unavailable', () => {
		const p = policy({ rows: [{ when: { minPercent: 10 }, use: 'unknownLoss' }] });
		const d = decide(p, methods, { usage: usageAt(20), available: ['cheap'] });
		expect(d.kind).toBe('wait');
		expect(d.reason).toContain('unavailable');
	});

	it('无命中 → fallback=wait', () => {
		const p = policy({ rows: [{ when: { minPercent: 90 }, use: 'cheap' }] });
		expect(
			decide(p, methods, { usage: usageAt(20), available: Object.keys(methods) }).kind,
		).toBe('wait');
	});

	it('无命中 → fallback=default-order 时按默认序出计划', () => {
		const p = policy({ fallback: 'default-order' });
		const d = decide(p, methods, { usage: usageAt(20), available: Object.keys(methods) });
		expect(d.kind).toBe('compact');
		expect(d.plan).toEqual(['structured', 'cheap', 'aggressive']);
	});

	it('describeRow 输出人类可读文本', () => {
		// 面向用户的文案：箭头用 →，方法 id 映射成人话（未知 id 原样回退）
		expect(describeRow({ when: { minPercent: 60 }, use: 'x' })).toBe('用量 ≥ 60% → x');
		expect(describeRow({ use: 'x' })).toBe('任意 → x');
		expect(describeRow({ when: { minPercent: 60 }, use: 'smart-compact' })).toBe(
			'用量 ≥ 60% → Smart 压缩',
		);
	});
});

describe('deriveLegacyView（expand 桥）', () => {
	it('把方法投影成旧 profile，trigger 由指向该方法的首行合成', () => {
		const cfg: PolicyConfig = normalizePolicy(migrateLegacyConfig(legacyConfig()));
		const legacy = deriveLegacyView(cfg);
		expect(legacy.profiles.default.trigger).toEqual({ type: 'context_percent', threshold: 35 });
		expect(legacy.profiles['smart-compact'].trigger).toEqual({
			type: 'context_percent',
			threshold: 60,
		});
		expect(legacy.profiles['smart-compact'].mechanism).toEqual({
			type: 'adapter',
			adapterId: 'smart_compact',
			adapterConfig: undefined,
		});
	});
});

describe('buildDecisionRecord', () => {
	it('必有字段写满，判定模型未参与时写 used:false', () => {
		const cfg = migrateLegacyConfig(legacyConfig());
		const decision = decide(cfg.policy, cfg.methods, {
			usage: usageAt(85),
			available: ALL_AVAILABLE,
		});
		const record = buildDecisionRecord({
			initiator: 'policy',
			decision,
			usage: usageAt(85),
			sessionId: 's1',
		});
		expect(record.initiator).toBe('policy');
		expect(record.decision).toBe('compact');
		expect(record.gate).toBe('ok');
		expect(record.basePlan[0]).toBe('smart-compact');
		expect(record.advisor).toEqual({ used: false });
		expect(record.rows[0].index).toBe(0);
		expect(typeof record.rows[0].text).toBe('string');
		expect(record.v).toBe(1);
	});

	it('wait 决策也记录（decision=wait）', () => {
		const cfg = migrateLegacyConfig(legacyConfig());
		const decision = decide(cfg.policy, cfg.methods, {
			usage: usageAt(20),
			available: ALL_AVAILABLE,
		});
		const record = buildDecisionRecord({ initiator: 'policy', decision, usage: usageAt(20) });
		expect(record.decision).toBe('wait');
		expect(record.finalPlan).toEqual([]);
	});
});

describe('appendDecision（产物层）', () => {
	it('按天分片写入，可被读回且字段完整', () => {
		const homeDir = mkdtempSync(join(tmpdir(), 'cc-dec-'));
		const opts = { homeDir, cwd: homeDir };
		const cfg = migrateLegacyConfig(legacyConfig());
		const decision = decide(cfg.policy, cfg.methods, {
			usage: usageAt(85),
			available: ALL_AVAILABLE,
		});
		appendDecision(
			buildDecisionRecord({
				initiator: 'policy',
				decision,
				usage: usageAt(85),
				sessionId: 's9',
			}),
			opts,
		);
		const file = decisionLogPath(new Date(), opts);
		const line = readFileSync(file, 'utf8').trim().split('\n')[0];
		const parsed = JSON.parse(line);
		expect(parsed.initiator).toBe('policy');
		expect(parsed.sessionId).toBe('s9');
		expect(parsed.basePlan[0]).toBe('smart-compact');
		expect(parsed.advisor).toEqual({ used: false });
		expect(file.endsWith(`${new Date().toISOString().slice(0, 10)}.jsonl`)).toBe(true);
	});
});

// ── 迁移落点（ADR-0109 D11：写回发现旧键的那一层）────────────────

describe('loadPolicy 迁移', () => {
	afterEach(() => {
		__setPolicyPathsForTest(null);
		reloadPolicy();
	});

	function tempLayers(): {
		root: string;
		cwd: string;
		homeDir: string;
		userFile: string;
		projectFile: string;
	} {
		const root = mkdtempSync(join(tmpdir(), 'cc-mig-'));
		const cwd = join(root, 'repo');
		const homeDir = join(root, 'home');
		const userFile = join(homeDir, '.pi/agent/extensions-data/custom-compaction/config.json');
		const projectFile = join(cwd, '.pi/extensions-data/custom-compaction/config.json');
		mkdirSync(join(homeDir, '.pi/agent/extensions-data/custom-compaction'), {
			recursive: true,
		});
		mkdirSync(join(cwd, '.pi/extensions-data/custom-compaction'), { recursive: true });
		return { root, cwd, homeDir, userFile, projectFile };
	}

	it('旧键在项目层 → 迁移结果写回项目层（不升级成全局用户级策略）', () => {
		const t = tempLayers();
		writeFileSync(t.projectFile, JSON.stringify(legacyConfig()), 'utf8');

		const cfg = loadPolicy(legacyConfig, { cwd: t.cwd, homeDir: t.homeDir });
		expect(cfg.policy.rows.map((r) => r.use)).toEqual(['smart-compact', 'default']);
		expect(Object.keys(JSON.parse(readFileSync(t.projectFile, 'utf8')))).toContain('policy');
		expect(existsSync(t.userFile)).toBe(false);
	});

	it('savePolicy 省略 scope 时写回**活跃层**（项目级存在 → 写项目级，不写用户级）', () => {
		const t = tempLayers();
		__setPolicyPathsForTest({
			userFile: t.userFile,
			projectFile: t.projectFile,
			decisionsDir: join(t.root, 'decisions'),
		});
		// 项目层已有策略（读的时候生效的就是它）
		const base = normalizePolicy(migrateLegacyConfig(legacyConfig()));
		writeFileSync(t.projectFile, JSON.stringify(base), 'utf8');

		const next = normalizePolicy(structuredClone(base));
		next.policy.label = '项目层编辑';
		expect(savePolicy(next)).toBe(true);

		// 写回项目层 → 编辑不会被遮蔽；用户层不得被凭空创建
		expect(JSON.parse(readFileSync(t.projectFile, 'utf8')).policy.label).toBe('项目层编辑');
		expect(existsSync(t.userFile)).toBe(false);
	});

	it('旧键在用户层 → 写用户层，并留 .bak 备份', () => {
		const t = tempLayers();
		writeFileSync(t.userFile, JSON.stringify(legacyConfig()), 'utf8');

		loadPolicy(legacyConfig, { cwd: t.cwd, homeDir: t.homeDir });
		expect(Object.keys(JSON.parse(readFileSync(t.userFile, 'utf8')))).toContain('policy');
		const backups = readdirSync(
			join(t.homeDir, '.pi/agent/extensions-data/custom-compaction'),
		).filter((n) => n.startsWith('config.json.bak-'));
		expect(backups.length).toBe(1);
	});
});

// ── 门状态重建（G5：连续无效压缩）──────────────────────────────

describe('readGateState', () => {
	function rec(over: Partial<DecisionRecord>): DecisionRecord {
		return {
			v: 1,
			ts: new Date().toISOString(),
			initiator: 'policy',
			decision: 'compact',
			gate: 'ok',
			usage: { tokens: 1000, percent: 50 },
			enabled: ['default'],
			rows: [],
			basePlan: ['default'],
			finalPlan: ['default'],
			maskedRows: [],
			advisor: { used: false },
			reason: 'row:default',
			...over,
		};
	}

	it('只有带 outcome 的记录才推进/清零计数（预判记录不得清零）', () => {
		const records = [
			rec({ ts: '2026-11-15T00:00:00.000Z', outcome: { effective: false, savedRatio: 0 } }),
			// 下一次压缩的"预判记录"（无 outcome）不得把计数清零
			rec({ ts: '2026-11-15T00:01:00.000Z' }),
			rec({ ts: '2026-11-15T00:02:00.000Z', outcome: { effective: false, savedRatio: 0 } }),
		];
		const state = readGateState(records, 60_000);
		expect(state.consecutiveIneffective).toBe(2);
	});

	it('有效压缩清零并解除冷却', () => {
		const records = [
			rec({ ts: '2026-11-15T00:00:00.000Z', outcome: { effective: false } }),
			rec({ ts: '2026-11-15T00:01:00.000Z', outcome: { effective: true, savedRatio: 0.6 } }),
		];
		const state = readGateState(records, 60_000);
		expect(state.consecutiveIneffective).toBe(0);
		expect(state.cooldownUntil).toBeUndefined();
	});

	it('门状态按 sessionId 隔离（会话 A 的失败不得让会话 B 冷却）', () => {
		const ts = '2026-11-15T00:00:00.000Z';
		const records = [
			rec({
				ts,
				sessionId: 'A',
				decision: 'wait',
				failure: { methodId: 'default', attempt: 1, error: 'boom' },
			}),
			rec({ ts, sessionId: 'A', outcome: { effective: false, savedRatio: 0 } }),
		];
		// A：有冷却
		const a = readGateState(records, 60_000, 'A');
		expect(a.cooldownUntil).toBe(Date.parse(ts) + 60_000);
		expect(a.consecutiveIneffective).toBe(1);
		// B：干净
		const b = readGateState(records, 60_000, 'B');
		expect(b.cooldownUntil).toBeUndefined();
		expect(b.consecutiveIneffective).toBe(0);
		// 未指定会话（历史兼容）：不过滤
		expect(readGateState(records, 60_000).consecutiveIneffective).toBe(1);
	});

	it('失败记录设定冷却起点', () => {
		const ts = '2026-11-15T00:00:00.000Z';
		const state = readGateState(
			[
				rec({
					ts,
					decision: 'wait',
					failure: { methodId: 'default', attempt: 1, error: 'boom' },
				}),
			],
			60_000,
		);
		expect(state.cooldownUntil).toBe(Date.parse(ts) + 60_000);
	});
});

// ── 硬门 G1–G5（ADR-0109 D7）────────────────────────────────────

describe('evaluateGates', () => {
	const gates = {
		enabled: true,
		minMessagesSinceCompact: 2,
		cooldownMs: 60_000,
		maxConsecutiveIneffective: 2,
	};

	function snapshot(over: Partial<ContextSnapshot> = {}): ContextSnapshot {
		return {
			usage: usageAt(60),
			entryCount: 10,
			messagesSinceCompact: 5,
			compactionCount: 1,
			eventCounts: {},
			eventRecording: true,
			...over,
		};
	}

	function gate(over: Partial<Parameters<typeof evaluateGates>[0]> = {}) {
		return evaluateGates({
			gates,
			snapshot: snapshot(),
			state: { consecutiveIneffective: 0 },
			reentrant: false,
			modelResolved: true,
			now: Date.parse('2026-11-15T00:00:00.000Z'),
			...over,
		});
	}

	it('顺序：防重入 → 模型不可解析 → 会话停用都先于间隔/冷却', () => {
		expect(gate({ reentrant: true, modelResolved: false }).verdict).toBe('reentrant');
		expect(gate({ modelResolved: false }).verdict).toBe('no-model');
		expect(gate({ gates: { ...gates, enabled: false } }).verdict).toBe('disabled');
	});

	it('结构性间隔只在已有压缩时成立，并给出剩余条数', () => {
		// 从未压缩过：没有"距上次 N 条"可言，放行
		expect(
			gate({ snapshot: snapshot({ compactionCount: 0, messagesSinceCompact: 0 }) }).verdict,
		).toBe('ok');
		const interval = gate({ snapshot: snapshot({ messagesSinceCompact: 1 }) });
		expect(interval.verdict).toBe('interval');
		expect(interval.remainingMessages).toBe(1);
		expect(gate({ snapshot: snapshot({ messagesSinceCompact: 2 }) }).verdict).toBe('ok');
	});

	it('失败冷却未到期 → cooldown；到期后放行', () => {
		const until = Date.parse('2026-11-15T00:00:30.000Z');
		const blocked = gate({ state: { consecutiveIneffective: 0, cooldownUntil: until } });
		expect(blocked.verdict).toBe('cooldown');
		expect(blocked.detail).toContain('30s');
		const expired = gate({
			state: { consecutiveIneffective: 0, cooldownUntil: until - 120_000 },
		});
		expect(expired.verdict).toBe('ok');
	});

	it('连续无效达到上限 → cooldown（与失败冷却同一出口，detail 可区分）', () => {
		const result = gate({ state: { consecutiveIneffective: 2 } });
		expect(result.verdict).toBe('cooldown');
		expect(result.detail).toContain('连续 2 次');
		expect(gate({ state: { consecutiveIneffective: 1 } }).verdict).toBe('ok');
	});
});
