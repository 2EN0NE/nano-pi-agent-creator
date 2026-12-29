import { runFailureHint } from './format.ts';
import {
	callConsolidation,
	isLocalEndpoint,
	parseCandidatesJson,
	validateEndpoint,
	type LlmCallDiagnostics,
} from './llm.ts';
import type { SleepConfig } from './types.ts';

export const SYNTHETIC_TEST_MATERIAL = '这是一条用于连接测试的合成样例：提交代码前先运行单元测试。';

export interface ModelTestResult {
	ok: boolean;
	error?: string;
	detail?: string;
	diagnostics?: LlmCallDiagnostics;
	hint?: string;
	tokens?: number;
}

export interface ModelTargetSummary {
	endpoint: string;
	endpointKind: 'local' | 'remote' | 'unset';
	endpointKindLabel: string;
	model: string;
	api: 'openai' | 'anthropic';
	credential: string;
	destination: string;
	destinationShort: string;
	needsRemoteConfirm: boolean;
	preflight: { ok: boolean; reason: string };
	preflightLabel: string;
	nightlyLabel: string;
}

function classifyTargetEndpoint(endpoint: string): ModelTargetSummary['endpointKind'] {
	if (!endpoint) return 'unset';
	try {
		const url = new URL(endpoint);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'unset';
		return isLocalEndpoint(endpoint) ? 'local' : 'remote';
	} catch {
		return 'unset';
	}
}

function hostOf(endpoint: string): string {
	try {
		return new URL(endpoint).host || endpoint;
	} catch {
		return endpoint || '未配置';
	}
}

function preflightReasonLabel(reason: string, llm: SleepConfig['llm']): string {
	switch (reason) {
		case 'endpoint-unconfigured':
			return '端点未配置';
		case 'endpoint-invalid':
			return '端点地址无效';
		case 'model-unconfigured':
			return '模型未配置';
		case 'remote-requires-https':
			return '远端必须使用 HTTPS';
		case 'credential-missing':
			return `凭证缺失：环境变量 ${llm.apiKeyEnv || '（未填写）'} 当前未设置`;
		default:
			return `未通过（${reason}）`;
	}
}

export function summarizeModelTarget(
	llm: SleepConfig['llm'],
	env: Record<string, string | undefined> = process.env,
): ModelTargetSummary {
	const endpoint = llm.endpoint.trim();
	const endpointKind = classifyTargetEndpoint(endpoint);
	const host = hostOf(endpoint);
	const envSet = !!llm.apiKeyEnv && env[llm.apiKeyEnv] !== undefined && env[llm.apiKeyEnv] !== '';
	const credential = llm.apiKeyEnv
		? `环境变量 ${llm.apiKeyEnv}（当前${envSet ? '已设置' : '未设置'}）`
		: '不发送凭证（端点须无需鉴权）';
	const destination =
		endpointKind === 'remote'
			? `材料经筛选脱敏后将发送到远端服务：${host}`
			: endpointKind === 'local'
				? `请求发往本机服务 ${host}；本机代理可能转发到外部服务（上游未验证）`
				: '端点未配置，不会发送请求';
	const destinationShort =
		endpointKind === 'remote'
			? `远端 ${host}（保存/测试前确认）`
			: endpointKind === 'local'
				? `本机 ${host}（代理可能转发外部，上游未验证）`
				: '端点未配置';
	const check = validateEndpoint({ ...llm, allowRemote: true }, env);
	const preflightLabel = check.ok
		? '通过（仅本地检查，未发请求）'
		: preflightReasonLabel(check.reason, llm);
	const nightlyLabel = check.ok
		? '尚未验证（调度环境可能缺少环境变量或服务未启动）'
		: '不可用（先修复本地预检）';
	return {
		endpoint,
		endpointKind,
		endpointKindLabel:
			endpointKind === 'local' ? '本机' : endpointKind === 'remote' ? '远端' : '未配置',
		model: llm.model.trim(),
		api: llm.api,
		credential,
		destination,
		destinationShort,
		needsRemoteConfirm: endpointKind === 'remote',
		preflight: { ok: check.ok, reason: check.reason },
		preflightLabel,
		nightlyLabel,
	};
}

export function testFailureHint(error: string, llm: SleepConfig['llm'], detail?: string): string {
	if (error === 'invalid-json') {
		return '模型可访问，但返回不是期望的候选 JSON；检查模型的格式遵循能力。';
	}
	return runFailureHint(error, llm, detail);
}

export async function testModelConnection(
	llm: SleepConfig['llm'],
	opts: {
		fetchImpl?: typeof fetch;
		timeoutMs?: number;
		env?: Record<string, string | undefined>;
	} = {},
): Promise<ModelTestResult> {
	const env = opts.env ?? process.env;
	const effective = { ...llm, allowRemote: true };
	const check = validateEndpoint(effective, env);
	if (!check.ok) {
		return {
			ok: false,
			error: check.reason,
			hint: testFailureHint(check.reason, llm),
		};
	}
	const result = await callConsolidation({
		config: effective,
		materials: [SYNTHETIC_TEST_MATERIAL],
		...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
		...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
		env,
	});
	const tokens = result.tokens !== undefined ? { tokens: result.tokens } : {};
	if (!result.ok) {
		const error = result.error ?? 'unknown';
		return {
			ok: false,
			error,
			hint: testFailureHint(error, llm, result.detail),
			...(result.detail ? { detail: result.detail } : {}),
			...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
			...tokens,
		};
	}
	const parsed = parseCandidatesJson(result.text ?? '');
	if (!parsed.ok) {
		return {
			ok: false,
			error: 'invalid-json',
			hint: testFailureHint('invalid-json', llm),
			...tokens,
		};
	}
	return { ok: true, ...tokens };
}
