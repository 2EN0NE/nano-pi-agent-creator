import { CAPABILITY_NIGHT_QC } from './gate.ts';
import type { DecisionGate, SleepConfig } from './types.ts';
import { sanitizeForModel } from './text.ts';

export type ClassifierState = '模型接管' | '本地关闭' | '模型不可用' | '总控禁用或不可读取';

export interface ClassifierCallResult {
	ok: boolean;
	probability?: number;
	error?: string;
}

export type ClassifierCaller = (input: {
	question: string;
	state: Record<string, string>;
}) => Promise<ClassifierCallResult>;

export interface ConflictAdvice {
	verdict: '可能冲突' | '未见冲突' | '拿不准';
	probability?: number;
	note: string;
}

export async function adviseConflict(input: {
	call: ClassifierCaller;
	candidateText: string;
	memoryText: string;
	maxChars?: number;
}): Promise<ConflictAdvice> {
	const limit = input.maxChars ?? 4000;
	// 判定模型路径不发送项目路径/具体目标（ADR-0184 D1）。
	const state = {
		candidate: sanitizeForModel(input.candidateText).slice(0, limit),
		existingMemory: sanitizeForModel(input.memoryText).slice(0, limit),
	};
	const result = await input.call({
		state,
		question:
			'候选记忆与现有正式记忆是否在同一作用域下互相矛盾（不是仅措辞相似或谈不同子主题）？',
	});
	if (!result.ok || typeof result.probability !== 'number') {
		return { verdict: '拿不准', note: result.error || '模型不可用或未返回结果' };
	}
	if (result.probability >= 0.7)
		return {
			verdict: '可能冲突',
			probability: result.probability,
			note: '模型建议，需人工判断',
		};
	if (result.probability <= 0.3)
		return {
			verdict: '未见冲突',
			probability: result.probability,
			note: '模型建议，不改变批准流程',
		};
	return { verdict: '拿不准', probability: result.probability, note: '模型建议，请结合原文判断' };
}

export function localClassifierEnabled(config: SleepConfig): boolean {
	return (
		config.classifier.conflictAdvice &&
		!!config.classifier.provider &&
		!!config.classifier.model
	);
}

export function nightClassifierConfigured(config: SleepConfig): boolean {
	return (
		config.classifier.nightQualityCheck &&
		!!config.classifier.provider &&
		!!config.classifier.model
	);
}

export type GateQuery = (capabilityId: string) => DecisionGate;

export interface NightQualityOutcome {
	applied: boolean;
	reason: string;
	verdict?: string;
	rawText?: string;
}

/**
 * Night QC: default off, explicit authorization, gate checked before request and again before
 * adoption. The gate comes from the caller's supported in-process path (`ui-decision:query`);
 * a caller without one (the standalone runner) pauses QC instead of copying the controller
 * logic (ADR-0184 D2). The `call` seam exists so the Pi in-process adapter and tests can inject one.
 */
export async function runNightQualityCheck(input: {
	config: SleepConfig;
	candidateText: string;
	evidence: string[];
	call?: ClassifierCaller;
	gate?: GateQuery;
}): Promise<NightQualityOutcome> {
	if (!input.config.classifier.nightQualityCheck)
		return { applied: false, reason: 'local-disabled' };
	if (!nightClassifierConfigured(input.config))
		return { applied: false, reason: 'classifier-unconfigured' };
	if (!input.gate) return { applied: false, reason: 'gate-unverifiable' };
	const before = input.gate(CAPABILITY_NIGHT_QC);
	if (!before.allowed || before.token === null) {
		return { applied: false, reason: before.reason || 'gate-denied' };
	}
	if (!input.call) return { applied: false, reason: 'classifier-unavailable' };
	const evidenceText = sanitizeForModel(input.evidence.join('\n')).slice(0, 3000);
	const result = await input.call({
		state: {
			candidate: sanitizeForModel(input.candidateText).slice(0, 2000),
			evidence: evidenceText,
		},
		question: '提供的材料是否支持这条候选，且是否把一次性要求误写成长期偏好？',
	});
	const after = input.gate(CAPABILITY_NIGHT_QC);
	if (!after.allowed || after.token !== before.token) {
		return { applied: false, reason: 'gate-invalidated' };
	}
	if (!result.ok || typeof result.probability !== 'number') {
		return { applied: false, reason: result.error || 'classifier-failed' };
	}
	const verdict =
		result.probability >= 0.7
			? '证据不足或可能泛化，请复核'
			: result.probability <= 0.3
				? '未见明显问题'
				: '建议人工核对';
	return { applied: true, reason: 'applied', verdict };
}

export function takeoverFor(
	enabled: boolean,
	available: boolean,
	gate: { allowed: boolean; token: string | null } | null,
): ClassifierState {
	if (gate && (!gate.allowed || gate.token === null)) return '总控禁用或不可读取';
	if (!enabled) return '本地关闭';
	if (!available) return '模型不可用';
	return '模型接管';
}
