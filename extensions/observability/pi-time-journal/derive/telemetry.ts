/**
 * 官方可观测契约的投影（ADR-0113 D8，T1）。
 *
 * 三条约束：
 *   1. **presence 采样不进契约**——官方只有 span / counter / upDownCounter / histogram，
 *      没有"采样"原语，所以 keystroke/focus/scroll 的分钟桶仍是自有 JSONL（非契约部分）。
 *   2. **自有命名空间 `pi.tj.*`，不冒用 `pi.ai.*`**——后者是 pi-ai 在真实发请求时记录的
 *      领域；我们事后从 journal 重建却发同名 span，会让消费者误判。
 *      但字段名与单位**对齐** `pi.ai.*`（`stop`/`usage.*`/`cost.total`；ms/USD/token）。
 *   3. 持久化仍由我们写盘；这里只做**内存**表示（用官方参考 recorder 当承载体，不自造 recorder）。
 *
 * 实得：官方一致语义 + `createTelemetryAdapterConformance` 的一致性测试。
 * 撤回的假设：pi 未来接线也不会把数据路由给扩展（`ExtensionAPI` 无注入点），所以**没有**
 * "白拿数据"这回事。
 */

import {
	InMemoryTelemetryContext,
	createTypedMetrics,
	defineTelemetrySchema,
} from '@earendil-works/pi-telemetry';
import type { RawRecord } from '../collect/types.ts';
import type { ProjectTimeline } from './episodes.ts';

const provider = { type: 'string', description: 'Provider identifier.', required: true } as const;
const model = { type: 'string', description: 'Model identifier.', required: true } as const;

/** 本插件自有 schema（命名空间 `pi.tj.*`；字段与单位对齐 `pi.ai.*`）。 */
export const TJ_TELEMETRY_SCHEMA = defineTelemetrySchema({
	version: 1,
	spans: {
		'pi.tj.episode': {
			description: '一段介入（人的在场 ∪ Agent 活动，按 human gap 合并）。',
			parents: { kind: 'any' },
			startAttributes: {
				project: { type: 'string', description: '一级项目键。', required: true },
				mode: {
					type: 'string',
					description: '段的主导形式。',
					required: true,
					values: ['driving', 'supervising', 'autonomous', 'reviewing', 'idle-suspect'],
				},
				precision: {
					type: 'string',
					description: '数据来源精度。',
					required: true,
					values: ['live', 'backfill', 'mixed'],
				},
			},
			endAttributes: {
				'usage.human_ms': { type: 'number', description: '人在场毫秒。' },
				'usage.agent_ms': { type: 'number', description: 'Agent 活跃毫秒。' },
				'usage.idle_suspect_ms': { type: 'number', description: '存疑毫秒。' },
			},
			status: { default: 'ok', errorWhen: '永不（episode 是事后派生，没有失败态）' },
		},
		'pi.tj.gen': {
			description: '一次模型生成（事后从 journal 重建，不是 pi-ai 的实时 span）。',
			parents: { kind: 'any' },
			startAttributes: {
				provider,
				model,
				reasoning: { type: 'string', description: '要求的思考档位。', required: false },
			},
			endAttributes: {
				stop: {
					type: 'string',
					description: '归一化停止原因（与 pi.ai.* 同名）。',
					values: [
						'pending',
						'stop',
						'length',
						'toolUse',
						'error',
						'aborted',
						'deferred',
					],
				},
				'usage.input': { type: 'number', description: '输入 token。' },
				'usage.output': { type: 'number', description: '输出 token。' },
				'cost.total': { type: 'number', description: '该次生成成本（USD）。' },
			},
			status: { default: 'ok', errorWhen: 'stop 为 error' },
		},
		'pi.tj.tool': {
			description: '一次工具执行（事后重建）。',
			parents: { kind: 'any' },
			startAttributes: {
				name: { type: 'string', description: '工具名。', required: true },
			},
			endAttributes: {
				'usage.duration_ms': { type: 'number', description: '执行耗时毫秒。' },
				error: { type: 'boolean', description: '是否失败。' },
			},
			status: { default: 'ok', errorWhen: '工具返回 isError' },
		},
	},
	metrics: {
		'pi.tj.tokens': {
			kind: 'counter',
			description: '重建出的 token 用量（pending/deferred 不计）。',
			unit: 'token',
			attributes: {
				provider,
				model,
				kind: {
					type: 'string',
					description: 'token 分类（当前只有 total）。',
					values: ['total'],
					required: true,
				},
			},
		},
		'pi.tj.cost': {
			kind: 'counter',
			description: '重建出的成本。',
			unit: 'USD',
			attributes: { provider, model },
		},
		'pi.tj.turns': {
			kind: 'counter',
			description: 'agent 轮次数（journal `turn_end`）。',
			attributes: {
				project: { type: 'string', description: '一级项目键。', required: true },
			},
		},
	},
});

export interface TelemetryRecording {
	/** 本次投影产出的 span 数。 */
	spans: number;
	tokens: number;
	cost: number;
	turns: number;
}

/** 把 model 字符串（`provider/model`）拆开——`pi.ai.*` 的 provider 与 model 是两个属性。 */
export function splitModel(modelKey: string): { provider: string; model: string } {
	const i = modelKey.indexOf('/');
	if (i <= 0) return { provider: 'unknown', model: modelKey };
	return { provider: modelKey.slice(0, i), model: modelKey.slice(i + 1) };
}

const STOP_VALUES = new Set([
	'pending',
	'stop',
	'length',
	'toolUse',
	'error',
	'aborted',
	'deferred',
]);

function normalizeStop(stop: string): string {
	return STOP_VALUES.has(stop) ? stop : 'stop';
}

export interface RecordTelemetryOptions {
	records: readonly RawRecord[];
	timelines: readonly ProjectTimeline[];
}

/**
 * 把派生结果投影成官方契约（span + typed metric），并返回聚合摘要。
 *
 * 用官方参考 recorder 承载内存态；不自造 recorder（那是 pi-telemetry 的职责）。
 */
export async function recordTelemetry(opts: RecordTelemetryOptions): Promise<TelemetryRecording> {
	const context = new InMemoryTelemetryContext();
	const metrics = createTypedMetrics(context, [TJ_TELEMETRY_SCHEMA]);
	const tokens = metrics.counter('pi.tj.tokens');
	const cost = metrics.counter('pi.tj.cost');
	const turns = metrics.counter('pi.tj.turns');

	let spanCount = 0;
	let tokenSum = 0;
	let costSum = 0;
	let turnSum = 0;

	for (const timeline of opts.timelines) {
		for (const ep of timeline.episodes) {
			await context.startSpan(
				{
					name: 'pi.tj.episode',
					attributes: {
						project: timeline.key,
						mode: ep.mode,
						precision: ep.precision,
					},
				},
				(span) => {
					span.setAttributes({
						'usage.human_ms': ep.humanMs,
						'usage.agent_ms': ep.agentMs,
						'usage.idle_suspect_ms': ep.idleSuspectMs,
					});
					span.setStatus({ status: 'ok' });
				},
			);
			spanCount++;
		}
		for (const count of [timeline.counts.agentTurns]) {
			if (count > 0) {
				turns.add(count, { project: timeline.key });
				turnSum += count;
			}
		}
	}

	for (const r of opts.records) {
		if (r.t === 'tool') {
			await context.startSpan(
				{ name: 'pi.tj.tool', attributes: { name: r.name } },
				(span) => {
					span.setAttributes({ 'usage.duration_ms': r.ms, error: r.err });
					span.setStatus(
						r.err
							? { status: 'error', error: { name: 'tool_error', message: r.name } }
							: { status: 'ok' },
					);
				},
			);
			spanCount++;
			continue;
		}
		if (r.t !== 'gen') continue;
		const { provider: p, model: m } = splitModel(r.model);
		await context.startSpan(
			{ name: 'pi.tj.gen', attributes: { provider: p, model: m } },
			(span) => {
				span.setAttributes({ stop: normalizeStop(r.stop) as never });
				if (r.tokens !== undefined) {
					span.setAttributes({ 'usage.input': r.tokens });
					tokens.add(r.tokens, { provider: p, model: m, kind: 'total' });
					tokenSum += r.tokens;
				}
				if (r.cost !== undefined) {
					span.setAttributes({ 'cost.total': r.cost });
					cost.add(r.cost, { provider: p, model: m });
					costSum += r.cost;
				}
				span.setStatus(
					r.stop === 'error'
						? {
								status: 'error',
								error: { name: 'provider_error', message: 'model error' },
							}
						: { status: 'ok' },
				);
			},
		);
		spanCount++;
	}

	return { spans: spanCount, tokens: tokenSum, cost: costSum, turns: turnSum };
}

/**
 * 供一致性测试的 fixture：每个用例一个隔离的官方 recorder。
 *
 * 三条能力全暴露（context / metrics / propagation）——少暴露一个，套件会拿不到
 * 传播与指标的记录而失败；`getSpans` / `getMetrics` 直接用 recorder 的只读快照，
 * 不要自己拼结构（那只会把"我们的拼装错误"伪装成"一致性通过"）。
 */
export async function createConformanceFixture() {
	const context = new InMemoryTelemetryContext();
	return {
		context,
		metrics: context,
		propagation: context,
		async getSpans() {
			return context.getSpans();
		},
		async getMetrics() {
			return context.getMetrics();
		},
		async [Symbol.asyncDispose]() {
			/* 内存态，无需清理 */
		},
	};
}
