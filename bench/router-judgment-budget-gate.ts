import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const ARMS = new Set(['control', 'v1', 'v2', 'v3']);
const STAGES = ['tier', 'pool', 'execution'];
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const CLASSIFIER_OUTPUT_TOKENS = 2048;
const RESERVED_OUTPUT_TOKENS = 1024;

type PriceRate = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
};
type Price = PriceRate & { tiers?: PriceRate[] };
type GateModel = { id?: string; maxTokens?: number; cost?: Price };
type GateContext = Record<string, unknown>;
type GateOptions = { maxTokens?: number; maxRetries?: number; [key: string]: unknown };
type RuntimeGate = {
	__routerBudgetGated?: boolean;
	streamSimple: (model: GateModel, context: GateContext, options?: GateOptions) => object;
	classify: (model: GateModel, context: GateContext, options?: GateOptions) => Promise<object>;
};
/** Worst-case local price bound in micro-USD, using the active Pi catalog rates. */
export function boundMicroUsd(
	model: GateModel,
	context: GateContext,
	outputTokens: number,
	retries = 0,
): number {
	const rates = [model.cost ?? {}, ...(model.cost?.tiers ?? [])];
	const inputRate = Math.max(
		0,
		...rates.map((rate) => {
			const full = Math.max(rate.input ?? 0, rate.cacheWrite ?? 0);
			return Math.max(rate.cacheRead ?? 0, full / 8);
		}),
	);
	const outputRate = Math.max(0, ...rates.map((rate) => Math.max(0, rate.output ?? 0)));
	const inputTokens =
		Math.ceil(
			(Buffer.byteLength(JSON.stringify(context), 'utf8') +
				Buffer.byteLength(model.id ?? '', 'utf8')) /
				4,
		) + 512;
	const perAttempt = Math.ceil(inputTokens * inputRate + outputTokens * outputRate);
	const attempts = 1 + Math.max(0, Math.floor(retries));
	return Math.max(1, perAttempt * attempts);
}

function authorize(stage: string, bound: number): void {
	const ledger = process.env.ROUTER_BENCH_LEDGER;
	const pair = process.env.ROUTER_BENCH_PAIR;
	const arm = process.env.ROUTER_BENCH_ARM;
	const script = process.env.ROUTER_BENCH_GATE_SCRIPT;
	if (!ledger || !pair || !arm || !script || !ARMS.has(arm) || !STAGES.includes(stage)) {
		throw new Error('Local budget gate is missing a valid experiment identity');
	}
	const python = process.env.ROUTER_BENCH_PYTHON || '/usr/bin/python3';
	const result = spawnSync(python, [script], {
		encoding: 'utf8',
		input: JSON.stringify({
			ledger,
			pair,
			arm,
			stage,
			requestId: randomUUID(),
			boundMicroUsd: bound,
		}),
		timeout: 10_000,
	});
	if (result.status !== 0) {
		const detail = (result.stderr || result.error?.message || '').trim().slice(0, 300);
		throw new Error(`Local budget gate rejected ${arm}/${stage}: ${detail || 'no response'}`);
	}
}

function classifyStage(context: GateContext): string {
	const questions = context.questions;
	return questions && typeof questions === 'object' && Object.hasOwn(questions, 'model')
		? 'pool'
		: 'tier';
}

export default function (pi: ExtensionAPI): void {
	if (!process.env.ROUTER_BENCH_LEDGER) return;
	pi.on('session_start', async (_event, ctx) => {
		// SAFETY: extension ModelRegistry exposes the shared runtime at runtime for this bench probe.
		const runtime = (ctx.modelRegistry as unknown as { runtime?: RuntimeGate }).runtime;
		if (!runtime || runtime.__routerBudgetGated) return;
		runtime.__routerBudgetGated = true;
		const configuredCap = Number(process.env.ROUTER_BENCH_MAX_OUTPUT_TOKENS);
		const maxOutput =
			Number.isInteger(configuredCap) && configuredCap > 0
				? configuredCap
				: DEFAULT_MAX_OUTPUT_TOKENS;

		const classify = runtime.classify.bind(runtime);
		runtime.classify = async (model, context, options) => {
			authorize(
				classifyStage(context),
				boundMicroUsd(model, context, CLASSIFIER_OUTPUT_TOKENS),
			);
			return classify(model, context, options);
		};
		const streamSimple = runtime.streamSimple.bind(runtime);
		runtime.streamSimple = (model, context, options) => {
			const modelCap =
				typeof model.maxTokens === 'number' && model.maxTokens > 0
					? model.maxTokens
					: maxOutput;
			const requested =
				typeof options?.maxTokens === 'number' && options.maxTokens > 0
					? options.maxTokens
					: modelCap;
			const capped = Math.max(1, Math.min(requested, modelCap, maxOutput));
			const bound = boundMicroUsd(
				model,
				context,
				Math.min(capped, RESERVED_OUTPUT_TOKENS),
				options?.maxRetries ?? 0,
			);
			authorize('execution', bound);
			return streamSimple(model, context, { ...options, maxTokens: capped });
		};
	});
}
