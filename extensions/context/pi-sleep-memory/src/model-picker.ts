import type { SleepConfig } from './types.ts';

export interface PiModelRecord {
	provider: string;
	id: string;
	name?: string;
	api: string;
	baseUrl?: string;
	/** Pi 模型目录里的上下文窗口（token）；可用于自动推导单次输入上限。 */
	contextWindow?: number;
}

export interface PiModelAuthSnapshot {
	isOAuth: boolean;
	source?: string;
	hasApiKey: boolean;
	hasHeaderAuth: boolean;
	statusSource?: string;
	statusLabel?: string;
}

export interface PiModelRegistryLike {
	refresh?(options?: { allowNetwork?: boolean }): Promise<unknown>;
	getAvailable(): ReadonlyArray<PiModelRecord>;
	isUsingOAuth?(model: PiModelRecord): boolean;
	getProviderAuthStatus?(provider: string):
		| {
				configured: boolean;
				source?: string;
				label?: string;
		  }
		| undefined;
	getProviderAuth?(provider: string): Promise<
		| {
				source?: string;
				auth?: { apiKey?: string; headers?: Record<string, string> };
		  }
		| undefined
	>;
}

export interface PiModelChoice {
	provider: string;
	id: string;
	name: string;
	endpoint: string;
	api: 'openai' | 'anthropic' | null;
	apiSource: string;
	endpointKind: 'local' | 'remote' | 'unset';
	apiKeyEnv: string;
	standalone: boolean;
	reason: string;
	detail?: string;
	contextWindow?: number;
}

type Credential =
	| { usable: true; kind: 'env'; apiKeyEnv: string }
	| { usable: true; kind: 'keyless' }
	| { usable: false; reason: string; detail?: string };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function protocolFor(api: string): PiModelChoice['api'] {
	if (api === 'openai-completions') return 'openai';
	if (api === 'anthropic-messages') return 'anthropic';
	return null;
}

function classifyEndpoint(endpoint: string): PiModelChoice['endpointKind'] {
	try {
		const url = new URL(endpoint);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'unset';
		const host = url.hostname;
		if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') {
			return 'local';
		}
		return 'remote';
	} catch {
		return 'unset';
	}
}

function blocked(reason: string, detail?: string): Credential {
	return { usable: false, reason, ...(detail ? { detail } : {}) };
}

function classifyCredential(
	auth: PiModelAuthSnapshot,
	env: Record<string, string | undefined>,
): Credential {
	if (auth.isOAuth) return blocked('oauth');
	switch (auth.statusSource) {
		case 'stored':
			return blocked('stored-credential');
		case 'runtime':
			return blocked('runtime-credential');
		case 'fallback':
			return blocked('fallback-credential');
		case 'models_json_key':
			return blocked('models-json-credential');
		case 'models_json_command':
			return blocked('models-json-command');
	}
	const statusEnv = auth.statusSource === 'environment' ? (auth.statusLabel?.trim() ?? '') : '';
	if (statusEnv.includes(',')) return blocked('multiple-env', statusEnv);
	const source = statusEnv || (auth.source?.trim() ?? '');
	if (!source) {
		if (!auth.hasApiKey && !auth.hasHeaderAuth) return { usable: true, kind: 'keyless' };
		if (auth.hasHeaderAuth && !auth.hasApiKey) return blocked('header-auth-unsupported');
		return blocked('credential-not-env');
	}
	if (source === 'stored credential' || source === 'stored') {
		return blocked('stored-credential');
	}
	if (/^models[._]?json/i.test(source)) return blocked('models-json-credential');
	if (source === 'OAuth') return blocked('oauth');
	if (!ENV_NAME.test(source)) {
		if (auth.hasHeaderAuth && !auth.hasApiKey) return blocked('header-auth-unsupported');
		return blocked('credential-not-env');
	}
	if (env[source] === undefined) return blocked('env-missing', source);
	if (!auth.hasApiKey) {
		return blocked(auth.hasHeaderAuth ? 'header-auth-unsupported' : 'credential-not-env');
	}
	return { usable: true, kind: 'env', apiKeyEnv: source };
}

export function classifyPiModel(
	model: PiModelRecord,
	auth: PiModelAuthSnapshot,
	env: Record<string, string | undefined> = process.env,
): PiModelChoice {
	const endpoint = (model.baseUrl ?? '').trim();
	const api = protocolFor(model.api);
	const endpointKind = classifyEndpoint(endpoint);
	const contextWindow =
		typeof model.contextWindow === 'number' &&
		Number.isFinite(model.contextWindow) &&
		model.contextWindow > 0
			? Math.trunc(model.contextWindow)
			: undefined;
	const base = {
		provider: model.provider,
		id: model.id,
		name: model.name || model.id,
		endpoint,
		api,
		apiSource: model.api,
		endpointKind,
		apiKeyEnv: '',
		...(contextWindow ? { contextWindow } : {}),
	};
	if (!api) {
		return {
			...base,
			standalone: false,
			reason: 'unsupported-api',
			detail: model.api || 'unknown',
		};
	}
	if (!endpoint) {
		return { ...base, standalone: false, reason: 'endpoint-missing' };
	}
	if (endpointKind === 'unset') {
		return { ...base, standalone: false, reason: 'endpoint-invalid' };
	}
	if (endpointKind === 'remote') {
		try {
			if (new URL(endpoint).protocol !== 'https:') {
				return { ...base, standalone: false, reason: 'remote-requires-https' };
			}
		} catch {
			return { ...base, standalone: false, reason: 'endpoint-invalid' };
		}
	}
	const credential = classifyCredential(auth, env);
	if (!credential.usable) {
		return {
			...base,
			standalone: false,
			reason: credential.reason,
			...(credential.detail ? { detail: credential.detail } : {}),
		};
	}
	if (endpointKind === 'local') {
		return {
			...base,
			apiKeyEnv: credential.kind === 'env' ? credential.apiKeyEnv : '',
			standalone: true,
			reason: 'ok-local',
		};
	}
	if (credential.kind !== 'env') {
		return { ...base, standalone: false, reason: 'credential-not-env' };
	}
	return {
		...base,
		apiKeyEnv: credential.apiKeyEnv,
		standalone: true,
		reason: 'ok-remote',
	};
}

export function modelChoiceAvailabilityLabel(choice: PiModelChoice): string {
	if (choice.standalone) {
		const suffix = choice.apiKeyEnv ? `（${choice.apiKeyEnv}）` : '';
		return choice.endpointKind === 'local'
			? `本机 · 独立入口可用${suffix}`
			: `远端 · 独立入口可用${suffix}`;
	}
	switch (choice.reason) {
		case 'unsupported-api':
			return `协议 ${choice.detail ?? choice.apiSource} 不支持`;
		case 'endpoint-missing':
			return '缺少端点';
		case 'endpoint-invalid':
			return '端点无效';
		case 'remote-requires-https':
			return '远端必须使用 HTTPS';
		case 'oauth':
			return '仅 OAuth 登录，Pi 关闭后不可用';
		case 'stored-credential':
			return '凭证在 Pi auth.json 中，独立入口不可用';
		case 'runtime-credential':
			return '运行时临时凭证，独立入口不可用';
		case 'fallback-credential':
			return '扩展回退凭证，独立入口不可用';
		case 'models-json-credential':
			return 'models.json 内嵌凭证，独立入口不支持';
		case 'models-json-command':
			return '凭证来自命令，独立入口不支持';
		case 'header-auth-unsupported':
			return '仅请求头凭证，整理调用不支持';
		case 'multiple-env':
			return `需要多个环境变量（${choice.detail ?? ''}），整理入口不支持`;
		case 'env-missing':
			return `环境变量 ${choice.detail ?? ''} 当前未设置`;
		default:
			return '凭证不是环境变量，独立入口不可用';
	}
}

export async function listPiModelChoices(
	registry: PiModelRegistryLike,
	env: Record<string, string | undefined> = process.env,
): Promise<PiModelChoice[]> {
	try {
		await registry.refresh?.({ allowNetwork: false });
	} catch {
		/* 模型目录刷新失败时继续使用现有可用列表 */
	}
	const models = registry.getAvailable();
	const providerMeta = new Map<string, PiModelAuthSnapshot>();
	const choices: PiModelChoice[] = [];
	for (const model of models) {
		let meta = providerMeta.get(model.provider);
		if (!meta) {
			let isOAuth = false;
			try {
				isOAuth = registry.isUsingOAuth?.(model) === true;
			} catch {
				isOAuth = false;
			}
			let status: { configured: boolean; source?: string; label?: string } | undefined;
			try {
				status = registry.getProviderAuthStatus?.(model.provider);
			} catch {
				status = undefined;
			}
			let source: string | undefined;
			let hasApiKey = false;
			let hasHeaderAuth = false;
			if (!isOAuth && registry.getProviderAuth) {
				try {
					const resolved = await registry.getProviderAuth(model.provider);
					source = resolved?.source;
					hasApiKey =
						typeof resolved?.auth?.apiKey === 'string' &&
						resolved.auth.apiKey.length > 0;
					const headers = resolved?.auth?.headers;
					hasHeaderAuth = headers !== undefined && Object.keys(headers).length > 0;
				} catch {
					source = undefined;
				}
			}
			meta = {
				isOAuth,
				source,
				hasApiKey,
				hasHeaderAuth,
				statusSource: status?.source,
				statusLabel: status?.label,
			};
			providerMeta.set(model.provider, meta);
		}
		choices.push(classifyPiModel(model, meta, env));
	}
	return choices.sort((a, b) => {
		if (a.standalone !== b.standalone) return a.standalone ? -1 : 1;
		const localRank = (choice: PiModelChoice) => {
			if (choice.endpointKind === 'local') return 0;
			if (choice.endpointKind === 'remote') return 1;
			return 2;
		};
		const rank = localRank(a) - localRank(b);
		if (rank !== 0) return rank;
		const provider = a.provider.localeCompare(b.provider);
		if (provider !== 0) return provider;
		return a.id.localeCompare(b.id);
	});
}

export function applyPiModelChoice(llm: SleepConfig['llm'], choice: PiModelChoice): boolean {
	if (!choice.standalone || !choice.api) return false;
	llm.endpoint = choice.endpoint;
	llm.model = choice.id;
	llm.api = choice.api;
	llm.apiKeyEnv = choice.apiKeyEnv;
	if (choice.endpointKind === 'remote') llm.allowRemote = true;
	if (choice.contextWindow && choice.contextWindow > 0) llm.contextWindow = choice.contextWindow;
	else llm.contextWindow = undefined;
	return true;
}
