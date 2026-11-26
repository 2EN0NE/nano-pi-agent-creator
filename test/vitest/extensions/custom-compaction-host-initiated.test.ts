/**
 * custom-compaction — **宿主（pi）发起**压缩的就地决策（ADR-0110 D2 / D3 / D5 / D7）
 *
 * 覆盖（ADR-0110「后果 → 验证方式」里点名的那两项）：
 *   - overflow：绕过条件表，记录 initiator='pi-overflow' + 单元素 passthrough 计划
 *   - threshold：按条件表选，记录 initiator='pi-threshold' 且 finalPlan[0] == 选中的方法
 *   - 决定器给出 `wait` 时归一成 `compact` + passthrough（记录不得与动作相反）
 *
 * 这里只 mock 外部的文件位置（`__setPolicyPathsForTest`），其余走真实实现：
 * 真实 `decide()`、真实决策 jsonl 写盘、真实 `session_before_compact` handler。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import {
	buildCompactionHandler,
	setPendingProfile,
	takeMethodFailure,
} from '../../../extensions/context/custom-compaction/compactor.js';
import {
	__setPolicyPathsForTest,
	createDefaultPolicyConfig,
	normalizePolicy,
	reloadPolicy,
	type ConditionRow,
	type PolicyConfig,
} from '../../../extensions/context/custom-compaction/policy.js';
import type { DecisionRecord } from '../../../extensions/context/custom-compaction/decisions.js';
import {
	__clearAdaptersForTest,
	registerAdapter,
} from '../../../extensions/context/custom-compaction/mechanisms/index.js';

type Handler = ReturnType<typeof buildCompactionHandler>;
type CompactEvent = Parameters<Handler>[0];
type CompactCtx = Parameters<Handler>[1];

let tmpRoot: string;
let userFile: string;
let projectFile: string;
let decisionsDir: string;

beforeEach(() => {
	tmpRoot = join(tmpdir(), `cc-host-${randomBytes(4).toString('hex')}`);
	const userDir = join(tmpRoot, 'home', '.pi', 'agent', 'extensions-data', 'custom-compaction');
	mkdirSync(userDir, { recursive: true });
	userFile = join(userDir, 'config.json');
	projectFile = join(
		tmpRoot,
		'cwd',
		'.pi',
		'extensions-data',
		'custom-compaction',
		'config.json',
	);
	decisionsDir = join(tmpRoot, 'decisions');
	__setPolicyPathsForTest({ userFile, projectFile, decisionsDir });
});

afterEach(() => {
	__setPolicyPathsForTest(null);
	reloadPolicy();
	rmSync(tmpRoot, { recursive: true, force: true });
});

/** 写一份**策略形状**的配置并让缓存失效（避免走 legacy 迁移路径） */
function writePolicy(rows: ConditionRow[], over: Partial<PolicyConfig['policy']> = {}): void {
	const base = createDefaultPolicyConfig();
	const cfg: PolicyConfig = normalizePolicy({
		...base,
		policy: { ...base.policy, rows, ...over },
	});
	writeFileSync(userFile, JSON.stringify(cfg), 'utf-8');
	reloadPolicy();
}

function makeCtx(tokens: number, percent: number): CompactCtx {
	return {
		hasUI: false,
		mode: 'tui',
		ui: { notify: () => undefined },
		getContextUsage: () => ({ tokens, percent }),
		model: { provider: 'openai', id: 'gpt-4o', contextWindow: 100_000 },
		sessionManager: { getSessionId: () => 'host-session' },
	} as unknown as CompactCtx;
}

function makeEvent(reason: 'manual' | 'threshold' | 'overflow'): CompactEvent {
	return {
		type: 'session_before_compact',
		reason,
		branchEntries: [],
		preparation: {},
		willRetry: reason === 'overflow',
		signal: new AbortController().signal,
	} as unknown as CompactEvent;
}

function readDecisions(): DecisionRecord[] {
	if (!existsSync(decisionsDir)) return [];
	const out: DecisionRecord[] = [];
	for (const file of readdirSync(decisionsDir).filter((f) => f.endsWith('.jsonl'))) {
		for (const line of readFileSync(join(decisionsDir, file), 'utf-8').split('\n')) {
			if (line.trim()) out.push(JSON.parse(line) as DecisionRecord);
		}
	}
	return out;
}

describe('session_before_compact —— 宿主发起路径', () => {
	it('模型组方式执行失败时取消宿主隐式摘要，并保留失败原因给计划执行器', async () => {
		const cfg = createDefaultPolicyConfig();
		cfg.v = 2;
		cfg.policy.modelGroups = [];
		writeFileSync(userFile, JSON.stringify(cfg));
		reloadPolicy();
		setPendingProfile({
			id: 'removed-adapter',
			mechanism: { type: 'adapter', adapterId: 'missing' },
		} as Parameters<typeof setPendingProfile>[0]);
		const handle = buildCompactionHandler();
		expect(await handle(makeEvent('overflow'), makeCtx(95_000, 95))).toBeUndefined();
		expect(await handle(makeEvent('manual'), makeCtx(95_000, 95))).toEqual({ cancel: true });
		expect(takeMethodFailure()).toBe('Adapter missing is unavailable');
	});
	it('原生模板方法认证失败时通知并交回 Pi 默认摘要（不抛给 runner）', async () => {
		// 回归：`promptSource:'pi'` 分支曾把认证失败直接抛出 try/catch，
		// 只有 runner 的 emitError 留痕、用户选的摘要模型被静默忽略。
		const cfg = createDefaultPolicyConfig();
		cfg.methods.native = {
			id: 'native',
			label: '原生模板',
			executor: { kind: 'llm', model: 'current', promptSource: 'pi' },
			profile: { loss: 'summarize', cost: 'cheap' },
			aftermath: { autoContinue: false, injectContinueText: false },
		};
		cfg.policy.rows = [{ use: 'native' }];
		writeFileSync(userFile, JSON.stringify(cfg));
		reloadPolicy();
		setPendingProfile({
			id: 'native',
			label: '原生模板',
			model: 'current',
			mechanism: { type: 'summarize' },
			nativePrompt: true,
			autoContinue: false,
		} as unknown as Parameters<typeof setPendingProfile>[0]);
		const notifications: string[] = [];
		const ctx = {
			...makeCtx(95_000, 95),
			hasUI: true,
			ui: { notify: (message: string) => notifications.push(message) },
			modelRegistry: {
				getApiKeyAndHeaders: async () => ({ ok: false, error: 'no credentials' }),
			},
		} as unknown as CompactCtx;
		const handle = buildCompactionHandler();
		await expect(handle(makeEvent('manual'), ctx)).resolves.toBeUndefined();
		expect(notifications.some((text) => text.includes('no credentials'))).toBe(true);
	});
	it('合作型适配器（未真正压缩）在模型组模式下按失败处理，而不是记成功', async () => {
		// smart_compact 就是这种 adapter：注册了、beforeCompact 恒返回 false，
		// 真压缩由别的扩展做。计划里点名它却什么都没发生时，必须走失败降级（ADR-0133 D5），
		// 否则决策记录会把 Pi 原生摘要记成该方法成功。
		registerAdapter({
			id: 'collab',
			name: 'Collaboration',
			description: 'declines',
			beforeCompact: async () => false,
		});
		try {
			const cfg = createDefaultPolicyConfig();
			cfg.v = 2;
			cfg.policy.modelGroups = [{ rows: [{ use: 'default' }] }];
			writeFileSync(userFile, JSON.stringify(cfg));
			reloadPolicy();
			setPendingProfile({
				id: 'collab',
				label: 'Collaboration',
				mechanism: { type: 'adapter', adapterId: 'collab' },
			} as unknown as Parameters<typeof setPendingProfile>[0]);
			const handle = buildCompactionHandler();
			expect(await handle(makeEvent('manual'), makeCtx(95_000, 95))).toEqual({
				cancel: true,
			});
			expect(takeMethodFailure()).toContain('declined compaction');
		} finally {
			__clearAdaptersForTest();
		}
	});
	it.each(['threshold', 'overflow'] as const)(
		'模型组模式不拦截 Pi %s，也不写插件决策',
		async (reason) => {
			const cfg = createDefaultPolicyConfig();
			cfg.v = 2;
			cfg.policy.modelGroups = [{ rows: [{ use: 'default' }] }];
			writeFileSync(userFile, JSON.stringify(cfg));
			reloadPolicy();
			expect(
				await buildCompactionHandler()(makeEvent(reason), makeCtx(95_000, 95)),
			).toBeUndefined();
			expect(readDecisions()).toEqual([]);
		},
	);
	it('overflow：绕过条件表，单元素 passthrough 计划，initiator 留痕', async () => {
		// 条件表里只有 wait 行：overflow 必须无视它（ADR-0110 D5）
		writePolicy([{ when: { minPercent: 1 }, use: 'wait' }]);
		const result = await buildCompactionHandler()(makeEvent('overflow'), makeCtx(95_000, 95));

		// passthrough 不拦截：交回 pi 默认摘要
		expect(result).toBeUndefined();
		const records = readDecisions();
		expect(records).toHaveLength(1);
		expect(records[0].initiator).toBe('pi-overflow');
		expect(records[0].decision).toBe('compact');
		expect(records[0].finalPlan).toEqual(['passthrough']);
		expect(records[0].reason).toContain('overflow');
	});

	it('threshold：按条件表选方法，initiator=pi-threshold 且 finalPlan[0] 是命中的方法', async () => {
		writePolicy([{ when: { minPercent: 50 }, use: 'passthrough' }]);
		const result = await buildCompactionHandler()(makeEvent('threshold'), makeCtx(60_000, 60));

		expect(result).toBeUndefined();
		const records = readDecisions();
		expect(records).toHaveLength(1);
		expect(records[0].initiator).toBe('pi-threshold');
		expect(records[0].decision).toBe('compact');
		expect(records[0].finalPlan[0]).toBe('passthrough');
		expect(records[0].rows[0].index).toBe(0);
	});

	it('决定器给出 wait 时归一成 compact + passthrough（记录不得与动作相反）', async () => {
		// 显式 wait 行命中：宿主已经决定要压，`wait` 不能成立（ADR-0110 D3）
		writePolicy([{ when: { minPercent: 50 }, use: 'wait' }]);
		const result = await buildCompactionHandler()(makeEvent('threshold'), makeCtx(80_000, 80));

		expect(result).toBeUndefined(); // 用 passthrough（不拦截）压
		const records = readDecisions();
		expect(records).toHaveLength(1);
		// 关键断言：记录必须与真实动作一致，否则回检把这次压缩算成"没压"
		expect(records[0].decision).toBe('compact');
		expect(records[0].finalPlan).toEqual(['passthrough']);
		expect(records[0].reason).toBe('forced:passthrough (host-compaction)');
	});

	it('行指向不可用方法（未注册 adapter）时同样归一成 passthrough', async () => {
		writePolicy([{ when: { minPercent: 10 }, use: 'unregistered-method' }], {
			candidates: ['default', 'passthrough', 'unregistered-method'],
		});
		// 让 'unregistered-method' 存在于 methods 但 adapter 未注册
		const cfg = JSON.parse(readFileSync(userFile, 'utf-8')) as PolicyConfig;
		cfg.methods['unregistered-method'] = {
			id: 'unregistered-method',
			label: 'external',
			executor: { kind: 'external', adapterId: 'not-registered' },
			profile: { loss: 'unknown', cost: 'expensive' },
			aftermath: {},
		};
		writeFileSync(userFile, JSON.stringify(cfg), 'utf-8');
		reloadPolicy();

		const result = await buildCompactionHandler()(makeEvent('threshold'), makeCtx(80_000, 80));
		expect(result).toBeUndefined();
		const records = readDecisions();
		expect(records[0].decision).toBe('compact');
		expect(records[0].finalPlan).toEqual(['passthrough']);
		expect(records[0].reason).toBe('forced:passthrough (host-compaction)');
	});
});
