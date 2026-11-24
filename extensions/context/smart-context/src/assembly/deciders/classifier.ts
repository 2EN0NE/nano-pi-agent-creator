/**
 * `classifier` 决策器（ADR-0128 D1/D2/D4）。
 *
 * 用 registry 里任意 `type: 'classifier'` 模型做判定 —— jev / clef / 本地 GGUF /
 * 自建端点都走这一条路径（pi 的 classifier 通道有四个原生 api + 自定义 api，
 * 见 `pi-ai` 的 `ClassifierApi`）。装配器只负责「从 registry 挑模型 + 组装题面」。
 *
 * 失败一律**带原因抛出**（`DeciderDecline` / `ValidationTimeout`），由降级链记录并顺延：
 * 链对每一环都有 try/catch，抛出不会把整链带崩；而返回 null 会让单环诊断只剩
 * 「本次不作决定」，把「没凭证 / 置信度不足 / 超时」这些原因全丢掉。
 */

import type { Decider, DeciderContext, AssemblyDecision } from '../types.js';
import type { AssemblyInput } from '../types.js';

export interface ClassifierModelLike {
	provider: string;
	id: string;
	[key: string]: unknown;
}

export interface ClassifierRegistryLike {
	getAvailableOfType(
		type: 'classifier',
		provider?: string,
	): Promise<readonly ClassifierModelLike[]>;
	classify(
		model: ClassifierModelLike,
		context: { state: Record<string, unknown>; questions: Record<string, unknown> },
		options?: { signal?: AbortSignal },
	): Promise<{
		stopReason: string;
		errorMessage?: string;
		answers?: Record<
			string,
			{ type?: string; choice?: string; probabilities?: Record<string, number> }
		>;
	}>;
}

export interface ClassifierDeciderOptions {
	provider: string;
	id: string;
	/** 置信度门槛：低于它按「判不出来」降级（不伪造 0.5 之类占位值） */
	minConfidence: number;
	/** 判定超时：jev 实测基线 311ms，留足网络抖动 */
	deadlineMs?: number;
}

const TIMEOUT = Symbol('classifier-timeout');

/** 题面：候选 = 已声明的家族 + default；只放结构化事实，不放大段正文 */
export function buildQuestion(families: readonly string[]): {
	instructions: string;
	criteria: Record<string, string>;
} {
	const criteria: Record<string, string> = {};
	for (const f of families) {
		criteria[`model/${f}`] = `当前模型属于 ${f} 家族，使用该家族的指导文件。`;
	}
	criteria.default = '没有匹配的家族指导，使用通用兜底指导。';
	return {
		instructions:
			'根据当前会话的模型家族，选择应该装载哪一组指导文件。只选候选项中的一个；不确定时选 default。',
		criteria,
	};
}

/** 「本环不作决定」的结构化原因：抛出来让链记录，而不是无声返回 null（ticket 03 要求可诊断） */
export class DeciderDecline extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = 'DeciderDecline';
	}
}

const decline = (reason: string): never => {
	throw new DeciderDecline(reason);
};

export function createClassifierDecider(options: ClassifierDeciderOptions): Decider {
	return {
		id: `classifier:${options.provider}/${options.id}`,
		label: `判定模型 ${options.provider}/${options.id}`,
		profile: { cost: 'cheap', latency: 'fast' },
		async choose(input: AssemblyInput, ctx: DeciderContext): Promise<AssemblyDecision | null> {
			const registry = ctx.modelRegistry as ClassifierRegistryLike | undefined;
			if (!registry) return decline('registry 不可用（宿主未提供判定模型注册表）');

			// ① 取模型：只认「有条目且有凭证」的（`getAvailableOfType` 已含凭证解析）
			let available: readonly ClassifierModelLike[] = [];
			try {
				available = await registry.getAvailableOfType('classifier', options.provider);
			} catch (err) {
				return decline(`registry 查询失败：${String(err)}`);
			}
			const model = available.find((m) => m.id === options.id) ?? null;
			if (!model) return decline(`没有可用的判定模型：${options.provider}`);

			// ② 组题面
			const question = buildQuestion(ctx.families);
			const tasks = ctx.tasks ?? [];
			// 上限取「本环画像」与「装配总预算留给本环的那份」的较小值（ADR-0128 D2）
			const limitMs = Math.min(
				options.deadlineMs ?? 1500,
				ctx.deadlineMs ?? Number.POSITIVE_INFINITY,
			);
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), limitMs);

			try {
				const raced = await Promise.race([
					registry.classify(
						model,
						{
							state: { model: input.model, family: input.family },
							questions: {
								pack: { type: 'choice', ...question },
								...(tasks.length > 0
									? {
											task: {
												type: 'choice',
												instructions:
													'判断这次请求属于哪类任务；不确定时选 none（不叠加任务层指导）。',
												criteria: Object.fromEntries([
													...tasks.map((t) => [
														`task/${t}`,
														`这次请求是 ${t} 类任务。`,
													]),
													['none', '没有匹配的任务类型，不叠加任务层。'],
												]),
											},
										}
									: {}),
							},
						},
						{ signal: controller.signal },
					),
					new Promise<typeof TIMEOUT>((resolve) => {
						controller.signal.addEventListener('abort', () => resolve(TIMEOUT), {
							once: true,
						});
					}),
				]);
				// 取消信号已发出（自己超时）→ 无论竞速先返回哪一支都算超时，
				// 否则 `classify` 抢先回一个 `stopReason: 'aborted'` 就会把超时说成「答案不符」。
				if (raced === TIMEOUT || controller.signal.aborted) {
					// 超时要有独立身份：降级链据此把最终失败归为 validation-timeout（ADR-0128 D4）
					const err = new Error('classifier 判定超时');
					err.name = 'ValidationTimeout';
					throw err;
				}
				if (raced.stopReason !== 'stop') return decline(`判定模型返回 ${raced.stopReason}`);

				const answer = raced.answers?.pack;
				if (!answer || answer.type !== 'choice' || !answer.choice)
					return decline('判定模型没有给出 choice 答案');

				const picked = answer.choice;
				// 答案必须属于候选集（ADR-0128 D2「答案不符」→ 单环诊断 + 顺延）；
				// 否则一个不存在的 packId 会被 `assemblePack` 静默换成 default，
				// 判定历史却记成「classifier 选了 default」。
				const candidates = new Set([...ctx.families.map((f) => `model/${f}`), 'default']);
				if (!candidates.has(picked)) return decline(`答案不在候选集：${picked}`);
				const p = answer.probabilities?.[picked];
				// 没给概率 = 无法判定置信度（不能当「足够有把握」放行）
				if (p === undefined) return decline(`答案缺少概率：${picked}`);
				if (p < options.minConfidence)
					return decline(`置信度不足：${p.toFixed(2)} < ${options.minConfidence}`);

				// 任务层（实验臂）：低置信度 → 不叠加，不硬选
				let task: string | undefined;
				const taskAnswer = raced.answers?.task;
				if (
					tasks.length > 0 &&
					taskAnswer?.type === 'choice' &&
					taskAnswer.choice?.startsWith('task/')
				) {
					const tp = taskAnswer.probabilities?.[taskAnswer.choice];
					const taskId = taskAnswer.choice.slice('task/'.length);
					if (tp !== undefined && tp >= options.minConfidence && tasks.includes(taskId))
						task = taskId;
				}

				return {
					packId: picked,
					confidence: p,
					reason: `判定模型选择 ${picked}（p=${p.toFixed(2)}）${task ? `，任务层 ${task}` : ''}`,
					...(task ? { task } : {}),
				};
			} finally {
				clearTimeout(timer);
			}
		},
	};
}
