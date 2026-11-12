/**
 * 背书链路的「可观测性 + 报文契约」测试（模型调用全部 mock）。
 *
 * 覆盖三件此前没有自动保护的事：
 *   ① 发出去的报文长什么样（state 字段集合、userHistory 过滤、staticHits 透传、题面同一性）；
 *   ② 日志里到底写了什么（请求原文 / 回包原文 / 汇总行的参数没有错位）；
 *   ③ 不该调模型的分支真的一次都没调（off / 无人值守 / 确定性否决 / 豁免类）。
 *
 * 为什么单列：这些是「分数读不出来就查不了案」的那部分——
 * 曾出现 `prob=%.2f` 原样落进日志、参数整体错位（概率被写进 ms=、阈值被写进 tokens=）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { ClassifierApi, ClassifierModel } from '@earendil-works/pi-ai';

/** vi.mock 是 hoisted，捕获容器必须用 vi.hoisted 定义 */
const captured = vi.hoisted(() => ({
	calls: [] as Array<{ level: string; message: string; args: unknown[] }>,
}));

vi.mock('@zenone/pi-logger', () => {
	const record =
		(level: string) =>
		(message: string, ...args: unknown[]): void => {
			captured.calls.push({ level, message, args });
		};
	return {
		createLogger: () => ({
			trace: record('trace'),
			debug: record('debug'),
			info: record('info'),
			warn: record('warn'),
			error: record('error'),
		}),
	};
});

const {
	SAFE_QUESTION,
	buildEndorsementContext,
	decideEndorsement,
	judgeCommandWithModel,
	DEFAULT_MODEL_ENDORSEMENT,
} = await import('../../../extensions/security/permission-gate/model-endorsement');

import type { HistoryPayloadEntry } from '../../../extensions/security/permission-gate/decision-history';
import type { ModelEndorsementConfig } from '../../../extensions/security/permission-gate/model-endorsement';

const MODEL = {
	provider: 'fake',
	id: 'judge-1',
	api: 'fake-classifier',
} as unknown as ClassifierModel<ClassifierApi>;

const hit = {
	reason: 'pattern',
	source: 'pattern' as const,
	tier: 'critical' as const,
	explain: 'rm -rf 递归强制删除，误删不可恢复',
};
const input = { cwd: '/repo', command: 'cd build && rm -rf dist', hits: [hit] };

const approvedHistory: HistoryPayloadEntry[] = [
	{ decision: 'approved', verb: 'npm', targets: ['src'], hasVariable: false },
	{ decision: 'approved', verb: 'git', targets: ['/tmp'], hasVariable: false },
];

function stubClassify(probability: number, extra: Record<string, unknown> = {}) {
	return (async () => ({
		api: 'fake-classifier',
		provider: 'fake',
		model: 'judge-1',
		answers: { safe: { type: 'bool', probability } },
		stopReason: 'stop',
		timestamp: 0,
		usage: { input: 10, output: 2, totalTokens: 12 },
		...extra,
	})) as unknown as ModelRegistry['classify'];
}

function registry(classify: ModelRegistry['classify']): ModelRegistry {
	return {
		getModelsOfType: () => [MODEL],
		findOfType: () => MODEL,
		getAvailableOfType: async () => [MODEL],
		classify,
	} as unknown as ModelRegistry;
}

/** 只由 mock logger 记录，用于断言「这条日志有没有发、参数对不对」 */
const messages = (level: string): Array<{ message: string; args: unknown[] }> =>
	captured.calls
		.filter((c) => c.level === level)
		.map((c) => ({ message: c.message, args: c.args }));

beforeEach(() => {
	captured.calls.length = 0;
});

describe('报文契约：发出去的就是这些字段', () => {
	it('state 只有 cwd/command/userHistory/staticHits，题面与 SAFE_QUESTION 同一份', () => {
		const ctx = buildEndorsementContext(input, [...approvedHistory]);
		expect(Object.keys(ctx.state as object).sort()).toEqual([
			'command',
			'cwd',
			'staticHits',
			'userHistory',
		]);
		expect(ctx.state.command).toBe(input.command);
		expect(ctx.state.staticHits).toEqual([
			{
				reason: 'pattern',
				source: 'pattern',
				tier: 'critical',
				explain: hit.explain,
			},
		]);
		expect(ctx.state.userHistory).toEqual(approvedHistory);
		// 同一性：改题面就必须改这里（另有阈值哈希测试兜底）
		expect(ctx.questions.safe).toBe(SAFE_QUESTION);
	});

	it('历史只带形状字段，绝不含命令原文', () => {
		const ctx = buildEndorsementContext(input, [
			{ decision: 'approved', verb: 'rm', targets: ['tmp'], hasVariable: false },
		]);
		const serialized = JSON.stringify(ctx.state.userHistory);
		expect(serialized).not.toContain('rm -rf');
		for (const entry of ctx.state.userHistory as Array<Record<string, unknown>>) {
			expect(Object.keys(entry).sort()).toEqual([
				'decision',
				'hasVariable',
				'targets',
				'verb',
			]);
		}
	});
});

describe('日志：请求原文 / 回包 / 汇总行', () => {
	it('judge 会记录完整请求报文（含题面全文）与回包原文', async () => {
		await judgeCommandWithModel({
			registry: registry(stubClassify(0.91)),
			model: MODEL,
			input,
			threshold: 0.8,
			history: [...approvedHistory],
		});

		const infos = messages('info');
		const req = infos.find((m) => m.message.startsWith('endorsement request'));
		expect(req, '必须记录请求原文，否则分数不可复现').toBeTruthy();
		const payload = JSON.parse(String(req?.args[1])) as {
			state: { command: string; userHistory: unknown[] };
			questions: { safe: { instructions: string } };
		};
		expect(payload.state.command).toBe(input.command);
		expect(payload.state.userHistory).toHaveLength(approvedHistory.length);
		expect(payload.questions.safe.instructions).toBe(SAFE_QUESTION.instructions);

		const res = infos.find((m) => m.message.startsWith('endorsement response'));
		expect(res, '必须记录回包原文（失败时唯一能解释原因）').toBeTruthy();
		const body = JSON.parse(String(res?.args[1])) as {
			answers: { safe: { probability: number } };
			usage: { totalTokens: number };
		};
		expect(body.answers.safe.probability).toBeCloseTo(0.91);
		expect(body.usage.totalTokens).toBe(12);
	});

	it('汇总行参数不错位：概率/阈值预先格式化，ms 与 tokens 各就各位', async () => {
		await judgeCommandWithModel({
			registry: registry(stubClassify(0.91)),
			model: MODEL,
			input,
			threshold: 0.8,
		});
		const summary = messages('info').find(
			(m) =>
				m.message.startsWith('endorsement ') &&
				!m.message.startsWith('endorsement request') &&
				!m.message.startsWith('endorsement response'),
		);
		expect(summary, '缺汇总行').toBeTruthy();
		// 模板里不允许出现 %.2f 这类不被 pi-logger 支持的写法
		expect(summary?.message).not.toMatch(/%\.[0-9]*f/);
		const args = summary?.args ?? [];
		// [PASS/FALLBACK, model, prob, threshold, ms, tokens]
		expect(args[0]).toBe('PASS');
		expect(args[1]).toBe('fake/judge-1');
		expect(args[2]).toBe('0.910');
		expect(args[3]).toBe('0.80');
		expect(typeof args[4]).toBe('number');
	});

	it('判定失败时记录 warn 且不谎报成功', async () => {
		const rec = await judgeCommandWithModel({
			registry: registry((async () => {
				throw new Error('网关 502');
			}) as unknown as ModelRegistry['classify']),
			model: MODEL,
			input,
			threshold: 0.8,
		});
		expect(rec.passed).toBe(false);
		expect(rec.error).toContain('网关 502');
		expect(messages('warn').some((m) => m.message.includes('classifier failed'))).toBe(true);
	});
});

describe('不该调模型的分支：一次都不调', () => {
	const cfg: ModelEndorsementConfig = {
		...DEFAULT_MODEL_ENDORSEMENT,
		enabled: true,
		mode: 'auto',
	};

	type RunOverrides = Partial<{
		cfg: typeof cfg;
		input: typeof input;
		attended: boolean;
		declinedKeys: Set<string>;
	}>;

	async function run(overrides: RunOverrides = {}) {
		let calls = 0;
		const counting = (async () => {
			calls++;
			return {
				api: 'fake-classifier',
				provider: 'fake',
				model: 'judge-1',
				answers: { safe: { type: 'bool', probability: 0.99 } },
				stopReason: 'stop',
				timestamp: 0,
			};
		}) as unknown as ModelRegistry['classify'];
		const decision = await decideEndorsement({
			registry: registry(counting),
			cfg: overrides.cfg ?? cfg,
			input: overrides.input ?? input,
			attended: overrides.attended ?? true,
			declinedKeys: overrides.declinedKeys,
		});
		return { decision, calls };
	}

	it('模式 off：不调模型，skipped=disabled', async () => {
		const { decision, calls } = await run({ cfg: { ...cfg, mode: 'off' } });
		expect(calls).toBe(0);
		expect(decision.outcome).toBe('skip');
		expect(decision.record.skipped).toBe('disabled');
	});

	it('无人值守（不在场）：不调模型', async () => {
		const { decision, calls } = await run({ attended: false });
		expect(calls).toBe(0);
		expect(decision.record.skipped).toBe('not-attended');
	});

	it('确定性否决：不调模型，且不从 error 泄漏（不改状态栏语义）', async () => {
		const { decision, calls } = await run({
			declinedKeys: new Set(['rm|.|lit']),
		});
		expect(calls).toBe(0);
		expect(decision.outcome).toBe('skip');
		expect(decision.record.skipped).toBe('declined-shape');
		expect(decision.record.error).toBeUndefined();
		expect(decision.note).toMatch(/拒绝过同类命令/);
	});

	it('豁免类命中：不调模型，blockedBy 指明是哪一类', async () => {
		const { decision, calls } = await run({
			input: {
				...input,
				hits: [
					{
						reason: 'credential',
						source: 'pattern',
						tier: 'critical',
						explain: '凭证类命中',
					},
				],
			},
		});
		expect(calls).toBe(0);
		expect(decision.record.skipped).toBe('carve-out');
		expect(decision.record.blockedBy).toBe('credential');
	});

	it('达到阈值 → endorsed（且只有一次调用）', async () => {
		const { decision, calls } = await run({});
		expect(calls).toBe(1);
		expect(decision.outcome).toBe('endorsed');
		expect(decision.record.probability).toBeCloseTo(0.99);
	});
});
