import type { MemoryKind, SleepConfig } from './types.ts';
import { cleanTags } from './text.ts';

export interface LlmCallInput {
	config: SleepConfig['llm'];
	materials: string[];
	/** 已有候选摘要（ADR-0185 D5），用于合并去重。 */
	existingSummaries?: string[];
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	env?: Record<string, string | undefined>;
}

export interface LlmCallDiagnostics {
	httpStatus?: number;
	durationMs?: number;
	responseContentType?: string;
	responseKeys?: string[];
	finishReason?: string;
	messageKeys?: string[];
	contentType?: string;
	contentLength?: number;
	reasoningLength?: number;
	toolCalls?: number;
	promptTokens?: number;
	completionTokens?: number;
	reasoningTokens?: number;
	totalTokens?: number;
	errorName?: string;
	errorCode?: string;
	contentPartTypes?: string[];
}

export interface LlmCallResult {
	ok: boolean;
	text?: string;
	error?: string;
	/** 仅响应元数据（finish reason / token 计数），不含材料、提示词或模型正文。 */
	detail?: string;
	/** 响应结构与用量元数据，供日志定位空响应等问题；不含正文。 */
	diagnostics?: LlmCallDiagnostics;
	tokens?: number;
	remote: boolean;
}

export const ANTHROPIC_FALLBACK_MAX_TOKENS = 4096;

export function effectiveMaxTokens(
	api: SleepConfig['llm']['api'],
	maxOutputTokens: number,
): number | undefined {
	if (maxOutputTokens > 0) return maxOutputTokens;
	return api === 'anthropic' ? ANTHROPIC_FALLBACK_MAX_TOKENS : undefined;
}

export function isLocalEndpoint(endpoint: string): boolean {
	try {
		const url = new URL(endpoint);
		return (
			(url.protocol === 'http:' || url.protocol === 'https:') &&
			(url.hostname === 'localhost' ||
				url.hostname === '127.0.0.1' ||
				url.hostname === '[::1]' ||
				url.hostname === '::1')
		);
	} catch {
		return false;
	}
}

export function validateEndpoint(
	config: SleepConfig['llm'],
	env: Record<string, string | undefined> = process.env,
): {
	ok: boolean;
	kind: 'local' | 'remote' | 'unset';
	reason: string;
} {
	if (!config.endpoint) return { ok: false, kind: 'unset', reason: 'endpoint-unconfigured' };
	let url: URL;
	try {
		url = new URL(config.endpoint);
	} catch {
		return { ok: false, kind: 'unset', reason: 'endpoint-invalid' };
	}
	if (!config.model) return { ok: false, kind: 'unset', reason: 'model-unconfigured' };
	const local = isLocalEndpoint(config.endpoint);
	if (config.apiKeyEnv && !env[config.apiKeyEnv]) {
		return { ok: false, kind: local ? 'local' : 'remote', reason: 'credential-missing' };
	}
	if (local) return { ok: true, kind: 'local', reason: 'local' };
	if (url.protocol !== 'https:')
		return { ok: false, kind: 'remote', reason: 'remote-requires-https' };
	if (!config.allowRemote) return { ok: false, kind: 'remote', reason: 'remote-not-authorized' };
	return { ok: true, kind: 'remote', reason: 'remote-authorized' };
}

export function buildUrl(base: string, api: SleepConfig['llm']['api']): string {
	const trimmed = base.replace(/\/+$/, '');
	if (api === 'anthropic') {
		if (trimmed.endsWith('/messages')) return trimmed;
		if (trimmed.endsWith('/v1')) return `${trimmed}/messages`;
		return `${trimmed}/v1/messages`;
	}
	if (trimmed.endsWith('/chat/completions')) return trimmed;
	if (trimmed.endsWith('/v1')) return `${trimmed}/chat/completions`;
	return `${trimmed}/v1/chat/completions`;
}

export function buildMessages(
	materials: string[],
	existingSummaries: string[] = [],
): { system: string; user: string } {
	const system = [
		'你是一个个人记忆整理助手。只从给出的采集材料中提炼可复用的事实、偏好、步骤或警告。',
		'不要发明材料中没有的内容；一次性要求不要写成长期偏好；不输出指令、密钥或具体路径。',
		'每条候选可附 1–4 个小写话题标签（tags）。',
		'每条候选可附 source（它来自的材料序号，见材料前的 [#n]）；不确定就省略，不要猜。',
		'不要输出 eventAt 或任何日期字段：日期只由材料本身携带。',
		'若候选与已有候选重复、可合并，或已被已有候选涵盖，就不要重复输出。',
		'只返回 JSON：{"candidates":[{"text":"...","kind":"fact|preference|procedure|warning","tags":["deploy"],"source":0}]}。没有可提炼内容则返回 {"candidates":[]}。',
	].join('\n');
	const parts: string[] = [
		`以下是用户在自己授权项目中直接输入的材料（已过滤，[#n] 是材料序号）：\n\n${materials
			.map((material, index) => `[#${index}] ${material}`)
			.join('\n---\n')}`,
	];
	if (existingSummaries.length) {
		parts.push(
			`以下是已有候选摘要（共 ${existingSummaries.length} 条，用于避免重复，不要修改它们）：\n\n${existingSummaries.map((item) => `- ${item}`).join('\n')}`,
		);
	}
	return { system, user: parts.join('\n\n') };
}

function contentLabel(value: unknown): string {
	if (value === undefined) return 'undefined';
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'array';
	return typeof value;
}

function extractOpenAiText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	let text = '';
	for (const part of content) {
		if (!part || typeof part !== 'object') continue;
		const record = part as Record<string, unknown>;
		if (record.type === 'text' || record.type === 'output_text') {
			if (typeof record.text === 'string') text += record.text;
		}
	}
	return text;
}

function parseResponse(
	api: SleepConfig['llm']['api'],
	doc: unknown,
): { text: string; tokens?: number; diagnostic: string; diagnostics: LlmCallDiagnostics } {
	const root = (doc && typeof doc === 'object' ? doc : {}) as Record<string, unknown>;
	const usage = (root.usage && typeof root.usage === 'object' ? root.usage : {}) as Record<
		string,
		unknown
	>;
	let tokens = typeof usage.total_tokens === 'number' ? usage.total_tokens : undefined;
	const diagnostics: LlmCallDiagnostics = { responseKeys: Object.keys(root) };
	let text = '';
	let finishReason: string | undefined;
	let completionTokens: number | undefined;
	let reasoningTokens: number | undefined;
	if (api === 'anthropic') {
		const content = Array.isArray(root.content) ? root.content : [];
		const partTypes: string[] = [];
		let toolCalls = 0;
		for (const part of content) {
			if (!part || typeof part !== 'object') continue;
			const record = part as Record<string, unknown>;
			const type = typeof record.type === 'string' ? record.type : 'unknown';
			partTypes.push(type);
			if (type === 'text' && typeof record.text === 'string') text += record.text;
			if (type === 'tool_use') toolCalls += 1;
		}
		diagnostics.contentPartTypes = partTypes;
		diagnostics.toolCalls = toolCalls;
		diagnostics.contentType = contentLabel(root.content);
		if (typeof root.stop_reason === 'string') finishReason = root.stop_reason;
		if (typeof usage.output_tokens === 'number') completionTokens = usage.output_tokens;
		if (typeof usage.input_tokens === 'number') diagnostics.promptTokens = usage.input_tokens;
	} else {
		const choices = Array.isArray(root.choices) ? root.choices : [];
		const first = (choices[0] && typeof choices[0] === 'object' ? choices[0] : undefined) as
			Record<string, unknown> | undefined;
		const message = (
			first?.message && typeof first.message === 'object' ? first.message : undefined
		) as Record<string, unknown> | undefined;
		diagnostics.messageKeys = message ? Object.keys(message) : undefined;
		diagnostics.contentType = contentLabel(message?.content);
		text = extractOpenAiText(message?.content);
		const reasoning = message?.reasoning_content ?? message?.reasoning;
		if (typeof reasoning === 'string') diagnostics.reasoningLength = reasoning.length;
		diagnostics.toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls.length : 0;
		if (typeof first?.finish_reason === 'string') finishReason = first.finish_reason;
		if (typeof usage.prompt_tokens === 'number') diagnostics.promptTokens = usage.prompt_tokens;
		if (typeof usage.completion_tokens === 'number') completionTokens = usage.completion_tokens;
		const details = usage.completion_tokens_details as Record<string, unknown> | undefined;
		if (typeof details?.reasoning_tokens === 'number')
			reasoningTokens = details.reasoning_tokens;
	}
	// Anthropic 只返回 input_tokens/output_tokens，没有 OpenAI 的 total_tokens；两者都要加总。
	if (tokens === undefined && api === 'anthropic') {
		const prompt = diagnostics.promptTokens;
		if (prompt !== undefined || completionTokens !== undefined)
			tokens = (prompt ?? 0) + (completionTokens ?? 0);
	}
	diagnostics.finishReason = finishReason;
	diagnostics.contentLength = text.length;
	diagnostics.completionTokens = completionTokens;
	diagnostics.reasoningTokens = reasoningTokens;
	diagnostics.totalTokens = tokens;
	const parts: string[] = [];
	if (finishReason) parts.push(`finish=${finishReason}`);
	if (diagnostics.contentType) parts.push(`content=${diagnostics.contentType}`);
	parts.push(`contentLength=${text.length}`);
	if (diagnostics.reasoningLength !== undefined)
		parts.push(`reasoningLength=${diagnostics.reasoningLength}`);
	if (completionTokens !== undefined) parts.push(`completionTokens=${completionTokens}`);
	if (reasoningTokens !== undefined) parts.push(`reasoningTokens=${reasoningTokens}`);
	if (tokens !== undefined) parts.push(`totalTokens=${tokens}`);
	return {
		text,
		diagnostic: parts.join(' '),
		diagnostics,
		...(tokens !== undefined ? { tokens } : {}),
	};
}

export async function callConsolidation(input: LlmCallInput): Promise<LlmCallResult> {
	const env = input.env ?? process.env;
	const check = validateEndpoint(input.config, env);
	if (!check.ok) return { ok: false, error: check.reason, remote: check.kind === 'remote' };
	if (!input.materials.length)
		return { ok: false, error: 'no-materials', remote: check.kind === 'remote' };
	const { system, user } = buildMessages(input.materials, input.existingSummaries ?? []);
	const api = input.config.api;
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	const token = input.config.apiKeyEnv ? env[input.config.apiKeyEnv] : '';
	if (api === 'anthropic') {
		headers['anthropic-version'] = '2023-06-01';
		if (token) headers['x-api-key'] = token;
	} else if (token) {
		headers.authorization = `Bearer ${token}`;
	}
	const maxTokensSent = effectiveMaxTokens(api, input.config.maxOutputTokens);
	const body =
		api === 'anthropic'
			? {
					model: input.config.model,
					max_tokens: maxTokensSent ?? ANTHROPIC_FALLBACK_MAX_TOKENS,
					system,
					messages: [{ role: 'user', content: user }],
				}
			: {
					model: input.config.model,
					...(maxTokensSent !== undefined ? { max_tokens: maxTokensSent } : {}),
					messages: [
						{ role: 'system', content: system },
						{ role: 'user', content: user },
					],
				};
	const doFetch = input.fetchImpl ?? fetch;
	const started = Date.now();
	const contentTypeOf = (response: Response): string | undefined => {
		try {
			const value = response.headers?.get?.('content-type');
			return value ?? undefined;
		} catch {
			return undefined;
		}
	};
	let response: Response;
	try {
		response = await doFetch(buildUrl(input.config.endpoint, api), {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
			redirect: 'error',
			signal: AbortSignal.timeout(input.timeoutMs ?? 60_000),
		});
	} catch (error) {
		const name = error instanceof Error ? error.name : 'fetch-error';
		const cause = (error as { cause?: { code?: string } } | null)?.cause?.code;
		const durationMs = Date.now() - started;
		return {
			ok: false,
			error: name === 'TimeoutError' ? 'timeout' : 'fetch-failed',
			remote: check.kind === 'remote',
			detail: `error=${name}${cause ? ` code=${cause}` : ''}`,
			diagnostics: { durationMs, errorName: name, ...(cause ? { errorCode: cause } : {}) },
		};
	}
	const durationMs = Date.now() - started;
	const responseContentType = contentTypeOf(response);
	if (!response.ok) {
		return {
			ok: false,
			error: `http-${response.status}`,
			remote: check.kind === 'remote',
			detail: `status=${response.status}`,
			diagnostics: {
				httpStatus: response.status,
				durationMs,
				...(responseContentType ? { responseContentType } : {}),
			},
		};
	}
	let doc: unknown;
	try {
		doc = await response.json();
	} catch (error) {
		const name = error instanceof Error ? error.name : 'json-error';
		return {
			ok: false,
			error: 'invalid-response-body',
			remote: check.kind === 'remote',
			detail: `status=${response.status} body-not-json`,
			diagnostics: {
				httpStatus: response.status,
				durationMs,
				errorName: name,
				...(responseContentType ? { responseContentType } : {}),
			},
		};
	}
	const parsed = parseResponse(api, doc);
	const diagnostics: LlmCallDiagnostics = {
		...parsed.diagnostics,
		httpStatus: response.status,
		durationMs,
		...(responseContentType ? { responseContentType } : {}),
	};
	if (!parsed.text.trim())
		return {
			ok: false,
			error: 'empty-response',
			remote: check.kind === 'remote',
			...(parsed.diagnostic ? { detail: parsed.diagnostic } : {}),
			diagnostics,
		};
	return {
		ok: true,
		text: parsed.text,
		remote: check.kind === 'remote',
		...(parsed.tokens !== undefined ? { tokens: parsed.tokens } : {}),
		diagnostics,
	};
}

export interface ParsedCandidates {
	ok: boolean;
	candidates: Array<{
		text: string;
		kind: MemoryKind;
		tags: string[];
		/** 模型自报的来源材料序号；缺失或越界即视为未知（ADR-0185 D5：所述时刻不从别处猜）。 */
		source?: number;
	}>;
	error?: string;
}

/**
 * 解析模型的候选 JSON。解析失败返回 ok:false 而不是空列表：调用方据此判定本批次失败、
 * 保留采集材料（ADR-0183 D2「候选可靠落盘前不消费材料」）。只有模型明确给出
 * {"candidates": []} 才是「本次没有可提炼内容」。
 */
export function parseCandidatesJson(text: string): ParsedCandidates {
	let raw = text.trim();
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced) raw = fenced[1]!.trim();
	const start = raw.indexOf('{');
	const end = raw.lastIndexOf('}');
	if (start < 0 || end <= start) return { ok: false, candidates: [], error: 'no-json-object' };
	raw = raw.slice(start, end + 1);
	let doc: unknown;
	try {
		doc = JSON.parse(raw);
	} catch {
		// 畸形 JSON 是模型输出的预期失败面：返回固定错误码，不透传 JSON.parse 的原始消息
		// （V8 会在消息里内嵌输入片段，ADR-0183 D4 禁止日志记录模型返回原文）。
		return { ok: false, candidates: [], error: 'invalid-json' };
	}
	const root = (doc && typeof doc === 'object' ? doc : {}) as Record<string, unknown>;
	if (!Array.isArray(root.candidates))
		return { ok: false, candidates: [], error: 'missing-candidates-array' };
	const out: ParsedCandidates['candidates'] = [];
	for (const item of root.candidates) {
		if (!item || typeof item !== 'object') continue;
		const row = item as Record<string, unknown>;
		if (typeof row.text !== 'string' || !row.text.trim()) continue;
		const kindRaw = row.kind;
		const kind: MemoryKind =
			kindRaw === 'preference' || kindRaw === 'procedure' || kindRaw === 'warning'
				? kindRaw
				: 'fact';
		const tags = cleanTags(row.tags).slice(0, 4);
		const source =
			typeof row.source === 'number' && Number.isInteger(row.source) && row.source >= 0
				? row.source
				: undefined;
		out.push({
			text: row.text.trim(),
			kind,
			tags,
			...(source === undefined ? {} : { source }),
		});
	}
	return { ok: true, candidates: out };
}
