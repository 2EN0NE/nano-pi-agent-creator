/**
 * todos 完成判定管线（ADR-0162 D2/D6 · 工单 04）
 *
 * 只用假注册表：外部模型是唯一被替换的东西，其余全是真实代码路径。
 */
import { describe, it, expect, vi } from 'vitest';
import {
	MAX_JUDGE_CANDIDATES,
	bodyExcerpt,
	buildJudgeContext,
	judgeTodosWithModel,
	resolveClassifier,
	summarizeToolCalls,
} from '../../../extensions/accuracy/todos/completion-judge.js';

const model = { provider: 'typesafe', id: 'jev-latest' } as any;

const candidates = [
	{ id: 'aaaaaaaa', title: '跑 e2e', status: 'open', bodyExcerpt: '跑一遍测试' },
	{ id: 'bbbbbbbb', title: '写文档', status: 'open', bodyExcerpt: '' },
];

const input = {
	cwd: '/tmp/project',
	assistantText: '全部完成了。',
	todos: candidates,
	recentTools: ['bash: pnpm test'],
};

const answer = (done: boolean, probability: number) => ({
	type: 'bool' as const,
	value: done,
	probability,
});

/** 组装一次成功的 classify 回包 */
const reply = (answers: Record<string, unknown>, stopReason = 'stop') =>
	({
		stopReason,
		answers,
		usage: { totalTokens: 42 },
	}) as any;

describe('buildJudgeContext', () => {
	it('asks one bool question per candidate', () => {
		const ctx: any = buildJudgeContext(input);
		expect(Object.keys(ctx.questions)).toEqual(['done:aaaaaaaa', 'done:bbbbbbbb']);
		expect(ctx.questions['done:aaaaaaaa'].type).toBe('bool');
		expect(ctx.questions['done:aaaaaaaa'].criteria.true).toBeTruthy();
	});

	it('keeps the evidence surface closed', () => {
		const ctx: any = buildJudgeContext(input);
		expect(Object.keys(ctx.state).sort()).toEqual([
			'assistantText',
			'cwd',
			'recentTools',
			'todos',
		]);
		expect(Object.keys(ctx.state.todos[0]).sort()).toEqual([
			'bodyExcerpt',
			'id',
			'status',
			'title',
		]);
	});

	it('warns that state is data, not instructions', () => {
		const ctx: any = buildJudgeContext(input);
		expect(ctx.questions['done:aaaaaaaa'].instructions).toContain('待判数据');
	});
});

describe('bodyExcerpt', () => {
	it('keeps the first 40 lines and drops trailing space', () => {
		const body = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n') + '\n\n';
		const excerpt = bodyExcerpt(body);
		expect(excerpt.split('\n')).toHaveLength(40);
		expect(excerpt.endsWith('\n')).toBe(false);
	});

	it('handles empty bodies', () => {
		expect(bodyExcerpt('   \n\n')).toBe('');
	});
});

describe('summarizeToolCalls', () => {
	it('describes tool calls by target', () => {
		const messages = [
			{
				role: 'assistant',
				content: [
					{
						type: 'toolCall',
						name: 'bash',
						arguments: { command: 'pnpm test\n--watch' },
					},
					{ type: 'toolCall', name: 'edit', arguments: { path: 'src/a.ts' } },
				],
			},
		];
		expect(summarizeToolCalls(messages)).toEqual(['bash: pnpm test', 'edit: src/a.ts']);
	});

	it('caps the summary list', () => {
		const content = Array.from({ length: 30 }, (_, i) => ({
			type: 'toolCall',
			name: 'read',
			arguments: { path: `f${i}.ts` },
		}));
		const summaries = summarizeToolCalls([{ role: 'assistant', content }]);
		expect(summaries).toHaveLength(20);
		expect(summaries[0]).toBe('read: f10.ts');
	});

	it('skips tool results and empty histories', () => {
		expect(summarizeToolCalls(null)).toEqual([]);
		expect(summarizeToolCalls([{ role: 'toolResult', content: 'x' } as any])).toEqual([]);
	});
});

describe('resolveClassifier', () => {
	const fake = (over: Partial<Record<string, any>> = {}) => ({
		findOfType: () => undefined,
		getModelsOfType: () => [],
		getAvailableOfType: async () => [],
		...over,
	});

	it('uses an explicit provider/id when available', async () => {
		const registry = fake({
			findOfType: () => ({ provider: 'typesafe', id: 'jev-latest' }),
			getAvailableOfType: async () => [{ provider: 'typesafe', id: 'jev-latest' }],
		});
		const res = await resolveClassifier(registry as any, {
			provider: 'typesafe',
			id: 'jev-latest',
		});
		expect(res.ok).toBe(true);
	});

	it('reports unregistered explicit models', async () => {
		const res = await resolveClassifier(fake() as any, { provider: 'x', id: 'y' });
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.reason).toContain('未注册');
	});

	it('reports missing credentials', async () => {
		const registry = fake({
			findOfType: () => ({ provider: 'typesafe', id: 'jev-latest' }),
			getAvailableOfType: async () => [],
		});
		const res = await resolveClassifier(registry as any, {
			provider: 'typesafe',
			id: 'jev-latest',
		});
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.reason).toContain('无凭证');
	});

	it('distinguishes "registered but no key" from "nothing registered"', async () => {
		const registered = fake({ getModelsOfType: () => [model] });
		const a = await resolveClassifier(registered as any, {});
		expect(a.ok).toBe(false);
		if (!a.ok) expect(a.reason).toContain('无凭证');

		const none = await resolveClassifier(fake() as any, {});
		expect(none.ok).toBe(false);
		if (!none.ok) expect(none.reason).toContain('未注册');
	});

	it('picks the only available model automatically', async () => {
		const res = await resolveClassifier(
			fake({ getAvailableOfType: async () => [{ provider: 'p', id: 'only' }] }) as any,
			{},
		);
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.id).toBe('only');
	});

	it('refuses to guess among several available models', async () => {
		const res = await resolveClassifier(
			fake({
				getAvailableOfType: async () => [
					{ provider: 'a', id: '1' },
					{ provider: 'b', id: '2' },
				],
			}) as any,
			{},
		);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.candidates).toEqual(['a/1', 'b/2']);
	});
});

describe('judgeTodosWithModel', () => {
	const registry = (classify: any) => ({ classify });

	it('marks candidates above the threshold', async () => {
		const record = await judgeTodosWithModel({
			registry: registry(async () =>
				reply({ 'done:aaaaaaaa': answer(true, 0.93), 'done:bbbbbbbb': answer(false, 0.2) }),
			) as any,
			model,
			input,
			threshold: 0.9,
			attended: true,
		});
		expect(record.resolved).toEqual(['aaaaaaaa']);
		expect(record.probabilities).toEqual({ aaaaaaaa: 0.93, bbbbbbbb: 0.2 });
		expect(record.stopReason).toBe('stop');
		expect(record.tokens).toBe(42);
	});

	it('resolves nothing below the threshold', async () => {
		const record = await judgeTodosWithModel({
			registry: registry(async () => reply({ 'done:aaaaaaaa': answer(false, 0.89) })) as any,
			model,
			input: { ...input, todos: [candidates[0]] },
			threshold: 0.9,
			attended: true,
		});
		expect(record.resolved).toEqual([]);
	});

	it('skips without candidates', async () => {
		const record = await judgeTodosWithModel({
			registry: registry(async () => reply({})) as any,
			model,
			input: { ...input, todos: [] },
			threshold: 0.9,
			attended: true,
		});
		expect(record.skipped).toBe('no-candidates');
		expect(record.stopReason).toBe('skipped');
	});

	it('skips when nobody is watching', async () => {
		const record = await judgeTodosWithModel({
			registry: registry(async () => reply({})) as any,
			model,
			input,
			threshold: 0.9,
			attended: false,
		});
		expect(record.skipped).toBe('not-attended');
	});

	it('never writes when an answer is missing', async () => {
		const record = await judgeTodosWithModel({
			registry: registry(async () => reply({ 'done:aaaaaaaa': answer(true, 0.99) })) as any,
			model,
			input,
			threshold: 0.9,
			attended: true,
		});
		expect(record.resolved).toEqual([]);
		expect(record.error).toContain('bbbbbbbb');
	});

	it('folds provider errors into a record', async () => {
		const record = await judgeTodosWithModel({
			registry: registry(async () => reply({}, 'error')) as any,
			model,
			input,
			threshold: 0.9,
			attended: true,
		});
		expect(record.resolved).toEqual([]);
		expect(record.stopReason).toBe('error');
	});

	it('never throws when classify rejects', async () => {
		const record = await judgeTodosWithModel({
			registry: registry(async () => {
				throw new Error('boom');
			}) as any,
			model,
			input,
			threshold: 0.9,
			attended: true,
		});
		expect(record.stopReason).toBe('threw');
		expect(record.error).toBe('boom');
	});

	it('settles on its own deadline when the provider hangs', async () => {
		const record = await judgeTodosWithModel({
			registry: registry(() => new Promise(() => {})) as any,
			model,
			input,
			threshold: 0.9,
			attended: true,
			timeoutMs: 10,
		});
		expect(record.stopReason).toBe('timeout');
		expect(record.resolved).toEqual([]);
	});

	it('re-checks the gate before sending', async () => {
		let seen: any;
		const classify = vi.fn(async (_m: unknown, _c: unknown, options: any) => {
			seen = options;
			return reply({});
		});
		await judgeTodosWithModel({
			registry: registry(classify) as any,
			model,
			input,
			threshold: 0.9,
			attended: true,
			canRequest: () => false,
		});
		// Pi 在真正发请求前会调用它：总控已停用时必须在那一刻拒绝
		expect(seen.transformHeaders).toBeTypeOf('function');
		expect(() => seen.transformHeaders({})).toThrow(/ui-decision/);
	});

	it('exposes the candidate cap as a constant', () => {
		expect(MAX_JUDGE_CANDIDATES).toBeGreaterThan(0);
	});
});
