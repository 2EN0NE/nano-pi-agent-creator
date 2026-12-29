import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExtensionContext, SessionBeforeCompactEvent } from '@earendil-works/pi-coding-agent';
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	getPackageDir,
	shouldCompact,
} from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { isMethodAvailable } from './mechanisms/index.js';
import { decide, type DecideInput, type PolicyConfig } from './policy.js';
import { toModelSpec } from './types.js';

const log = createLogger('custom-compaction:model-policy');
type Preparation = SessionBeforeCompactEvent['preparation'];
let nativePreparation:
	| ((
			branch: ReturnType<ExtensionContext['sessionManager']['getBranch']>,
			settings: typeof DEFAULT_COMPACTION_SETTINGS,
	  ) => Preparation | undefined)
	| undefined;
let nativeTemplates:
	{ initial: string; update: string; prefix: string; system: string } | undefined;
let loading: Promise<void> | undefined;

// Pi exposes summary execution, but not its cut-point preparation or template access.
// Only use the installed host's artifacts; absence means unknown, not an estimate of zero.
export function loadNativeCompaction(): Promise<void> {
	return (loading ??= (async () => {
		try {
			const file = join(getPackageDir(), 'dist/core/compaction/compaction.js');
			const native = await import(pathToFileURL(file).href);
			if (typeof native.prepareCompaction === 'function')
				nativePreparation = native.prepareCompaction;
			const source = readFileSync(file, 'utf8');
			const utilities = readFileSync(join(dirname(file), 'utils.js'), 'utf8');
			const literal = (text: string, name: string) =>
				text.match(new RegExp('const ' + name + ' = `([^`]+)`;'))?.[1];
			const initial = literal(source, 'SUMMARIZATION_PROMPT');
			const instructions = literal(source, 'UPDATE_SUMMARIZATION_INSTRUCTIONS');
			const update = literal(source, 'UPDATE_SUMMARIZATION_PROMPT')?.replace(
				'${UPDATE_SUMMARIZATION_INSTRUCTIONS}',
				instructions ?? '',
			);
			const prefix = literal(source, 'TURN_PREFIX_SUMMARIZATION_PROMPT');
			const system = literal(utilities, 'SUMMARIZATION_SYSTEM_PROMPT');
			if (
				initial &&
				update &&
				instructions &&
				prefix &&
				system &&
				![initial, update, prefix, system].some((text) => text.includes('${'))
			) {
				nativeTemplates = { initial, update, prefix, system };
			}
			// 模板抽不到就保持 undefined：ADR-0134 要求「缺失优于伪造」。
		} catch (error) {
			// 失败不永久缓存：否则一次宿主文件读取失败会让本进程后续会话都看不到原生证据，
			// 只能 /reload 恢复。下次 session_start 会重试。
			loading = undefined;
			log.warn('Native compaction evidence unavailable:', error);
		}
	})());
}

export function getNativeTemplates() {
	return nativeTemplates;
}

type Settings = typeof DEFAULT_COMPACTION_SETTINGS;
export type ReadSettings = () =>
	| { compaction?: Partial<Settings> & { modelOverrides?: Record<string, Partial<Settings>> } }
	| undefined;

/** 宿主 `prepareCompaction` 返回的切点准备（`SessionBeforeCompactEvent['preparation']`）。 */
export type NativePreparation = SessionBeforeCompactEvent['preparation'];

export type PrepareNativeResult =
	{ available: false } | { available: true; preparation: NativePreparation | undefined };

/**
 * 用宿主的切点准备（`prepareCompaction`）为 `turn_end` 无中断压缩算一份 preparation。
 *
 * - `available: false` = 宿主 prepareCompaction 尚未加载/不可用 → 调用方回退 `agent_end` 中断式路径。
 * - `available: true, preparation: undefined` = 切点为空（session 过短/已压过）→ 归类为
 *   `not-applicable`，不得记失败冷却。
 */
export function prepareNativeCompaction(
	ctx: ExtensionContext,
	readSettings: ReadSettings,
): PrepareNativeResult {
	if (!nativePreparation) return { available: false };
	try {
		const preparation = nativePreparation(
			ctx.sessionManager.getBranch(),
			hostSettings(readSettings, toModelSpec(ctx.model)),
		);
		return { available: true, preparation };
	} catch (error) {
		log.warn('Compaction cut-point preparation unavailable:', error);
		return { available: false };
	}
}

function hostSettings(readSettings: ReadSettings, model?: string): Settings {
	const base = readSettings()?.compaction;
	const override = model ? base?.modelOverrides?.[model] : undefined;
	return {
		enabled: base?.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled,
		reserveTokens:
			override?.reserveTokens ??
			base?.reserveTokens ??
			DEFAULT_COMPACTION_SETTINGS.reserveTokens,
		keepRecentTokens:
			override?.keepRecentTokens ??
			base?.keepRecentTokens ??
			DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
	};
}

export function hostThreshold(input: DecideInput, readSettings: ReadSettings): boolean {
	return (
		input.usage.window !== undefined &&
		shouldCompact(
			input.usage.tokens,
			input.usage.window,
			hostSettings(readSettings, input.modelSpec),
		)
	);
}

export interface MethodAvailability {
	available: boolean;
	/** 不可用原因（面板/手动选择器直接展示，不让人猜） */
	reason?: string;
}

/** 方法是否真的能执行（ADR-0133 D5「执行前提」）：不只查注册表，还要给出不可用原因。 */
export function methodAvailability(
	cfg: PolicyConfig,
	id: string,
	ctx: ExtensionContext,
): MethodAvailability {
	const method = cfg.methods[id];
	if (!method) return { available: false, reason: '方法不在方法库' };
	if (!isMethodAvailable(method))
		return { available: false, reason: `适配器 ${method.executor.adapterId ?? '?'} 未注册` };
	if (method.executor.kind !== 'llm') return { available: true };
	const model = method.executor.model;
	if (!model || model === 'current')
		return ctx.model ? { available: true } : { available: false, reason: '当前会话没有模型' };
	const known =
		ctx.modelRegistry?.getAvailable?.().some((candidate) => toModelSpec(candidate) === model) ??
		false;
	return known ? { available: true } : { available: false, reason: `模型 ${model} 不可用` };
}

export function methodAvailable(cfg: PolicyConfig, id: string, ctx: ExtensionContext): boolean {
	return methodAvailability(cfg, id, ctx).available;
}

/**
 * 可压历史量（token）：用**宿主的** cut point 估一次，再给所有非 external 方法复用。
 *
 * 口径说明（写清楚免得下一个人按「每个方法各有自己的可压历史」误读）：
 * 本仓的方法不声明自己的保留区间，能测的只有宿主 `keepRecentTokens` 切出来的区间，
 * 因此 `compressibleTokens[id]` 对所有方法相同。ADR-0133 D5 的「替补用自身可压历史量
 * 验证」目前在数学上等价于主方法的验证；一旦方法开始声明各自的保留区间，这里改成按 id 计算。
 */
export function historyEvidence(
	cfg: PolicyConfig,
	ctx: ExtensionContext,
	readSettings: ReadSettings,
): Record<string, number> | undefined {
	if (!nativePreparation) return undefined;
	try {
		const preparation = nativePreparation(
			ctx.sessionManager.getBranch(),
			hostSettings(readSettings, toModelSpec(ctx.model)),
		);
		const tokens = preparation
			? [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages].reduce(
					(sum, msg) => sum + estimateTokens(msg),
					0,
				)
			: 0;
		return Object.fromEntries(
			Object.values(cfg.methods)
				.filter(({ executor }) => executor.kind !== 'external')
				.map(({ id }) => [id, tokens]),
		);
	} catch (error) {
		log.warn('Compaction cut-point evidence unavailable:', error);
		return undefined;
	}
}

export function observeComposition(messages: readonly unknown[]) {
	const sections = new Map<string, number>();
	const tools = new Map<string, number>();
	let toolResults = 0;
	let codeChars = 0;
	let thinkingChars = 0;
	let seenSystem = false;
	for (const raw of messages) {
		if (!raw || typeof raw !== 'object' || !('role' in raw)) continue;
		if (raw.role === 'system') {
			seenSystem = true;
			const msg = raw as {
				sections?: Record<string, string | null>;
				toolsAdded?: Array<{ name: string }>;
				toolsRemoved?: string[];
			};
			for (const [key, text] of Object.entries(msg.sections ?? {})) {
				if (text === null) sections.delete(key);
				else sections.set(key, text.length);
			}
			for (const name of msg.toolsRemoved ?? []) tools.delete(name);
			for (const tool of msg.toolsAdded ?? [])
				tools.set(tool.name, JSON.stringify(tool).length);
		}
		if (raw.role === 'toolResult') toolResults++;
		if (raw.role !== 'assistant' || !('content' in raw) || !Array.isArray(raw.content))
			continue;
		for (const part of raw.content) {
			if (part.type === 'thinking' && typeof part.thinking === 'string')
				thinkingChars += part.thinking.length;
			if (part.type === 'text' && typeof part.text === 'string') {
				for (const block of part.text.matchAll(/```[^\n]*\n([\s\S]*?)```/g))
					codeChars += block[1].length;
			}
		}
	}
	const sum = (values: Iterable<number>) =>
		[...values].reduce((total, value) => total + value, 0);
	return {
		contextChars: sections.get('project_context'),
		sectionChars: seenSystem ? sum(sections.values()) : undefined,
		toolDeclarationChars: seenSystem ? sum(tools.values()) : undefined,
		toolResults,
		codeChars,
		thinkingChars,
	};
}

interface Sample {
	model: string;
	window: number;
	tokens: number;
	growth: number[];
}
export class GrowthForecast {
	private sample?: Sample;
	reset() {
		this.sample = undefined;
	}
	observe(
		model: string | undefined,
		tokens: number | null | undefined,
		window: number | undefined,
	) {
		if (!model || tokens == null || !window) return this.reset();
		const prior = this.sample;
		const growth =
			prior?.model === model && prior.window === window && tokens >= prior.tokens
				? [...prior.growth, tokens - prior.tokens].slice(-5)
				: [];
		this.sample = { model, window, tokens, growth };
	}
	remaining(
		model: string | undefined,
		tokens: number,
		window: number | undefined,
	): number | undefined {
		const prior = this.sample;
		if (!prior || prior.model !== model || prior.window !== window || prior.growth.length < 3)
			return undefined;
		// 保守预测：增长取最近 5 次**轮末净增量**的最大值（近似最坏情况），而不是均值。
		// 与 ADR-0133 D3 的「不把单次峰值当增长」不冲突——该条禁的是把生成量 / 计费推理 token /
		// 单次请求峰值当作上下文增长；这里的样本本身就是轮末 `tokens` 的真实净差。
		return prior.window - tokens - Math.max(...prior.growth);
	}
}

export function previewModelPolicy(
	cfg: PolicyConfig,
	input: DecideInput,
	readSettings: ReadSettings,
) {
	const decision = decide(cfg.policy, cfg.methods, input);
	return {
		decision,
		waitingForPi: decision.kind === 'wait' && hostThreshold(input, readSettings),
	};
}
