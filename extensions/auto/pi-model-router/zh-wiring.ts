/**
 * [pi-model-router patch-58] TUI 中文边界适配（ADR-0195 D1）。
 *
 * 在上游扩展工厂的入参 `pi` 上做薄代理：给每个事件/命令处理器传入的 `ctx` 套一层
 * `ui.notify` / `ui.setWorkingMessage` / `ui.setStatus` 的中文翻译包装。这样运行期
 * TUI 文案全中文化，而上游源码与其测试断言（直接测 upstream）保持稳定、零改动。
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { zhMessage, zhMessageKnown } from './upstream/zh-copy.ts';

type AnyRecord = Record<string, unknown>;
type AnyFn = (...args: unknown[]) => unknown;

export function zhStatus(text: string): string {
	const ansi = '(?:\\x1b\\[[0-9;]*m)*';
	return text
		.replace(new RegExp(`(router:)(${ansi})on(?![A-Za-z])`, 'u'), '$1$2开启')
		.replace(new RegExp(`(router:)(${ansi})off(?![A-Za-z])`, 'u'), '$1$2关闭')
		.replace(new RegExp(`(router:)(${ansi})pinned(?![A-Za-z])`, 'u'), '$1$2钉住')
		.replace(/routing policy invalid/u, '路由策略无效')
		.replace(/\bclassifier off\b/u, '判定关闭')
		.replace(/\busing ([A-Za-z0-9_.-]+)\.\.\./u, '正在使用 $1…')
		.replace(/\bclassifying prompt\.\.\./u, '正在判定能力档…')
		.replace(/\breserve policy\b/u, '预留策略')
		.replace(/\breserve observe\b/u, '预留观察')
		.replace(/\bpreset:/u, '预设:');
}

function wrapUi(ui: AnyRecord): AnyRecord {
	return new Proxy(ui, {
		get(obj, prop, receiver) {
			if (prop === 'notify') {
				return (message: unknown, ...rest: unknown[]) =>
					(obj.notify as AnyFn)(
						typeof message === 'string' ? zhMessage(message) : message,
						...rest,
					);
			}
			if (prop === 'setWorkingMessage') {
				return (message?: unknown) =>
					(obj.setWorkingMessage as AnyFn)(
						typeof message === 'string' ? zhMessage(message) : message,
					);
			}
			if (prop === 'setStatus') {
				return (key: unknown, text?: unknown, ...rest: unknown[]) =>
					(obj.setStatus as AnyFn)(
						key,
						typeof text === 'string' ? zhStatus(text) : text,
						...rest,
					);
			}
			if (prop === 'setWidget') {
				// 结构化输出（debug/recover/providers 行等）只译已登记规则，
				// 未命中的行原样透传，避免被「未完成本地化」前缀污染对齐。
				return (key: unknown, content?: unknown, ...rest: unknown[]) =>
					(obj.setWidget as AnyFn)(
						key,
						Array.isArray(content)
							? content.map((line) =>
									typeof line === 'string' ? zhMessageKnown(line) : line,
								)
							: typeof content === 'string'
								? zhMessageKnown(content)
								: content,
						...rest,
					);
			}
			const value = Reflect.get(obj, prop, receiver);
			return typeof value === 'function' ? (value as AnyFn).bind(obj) : value;
		},
	});
}

const wrappedUiCache = new WeakMap<object, AnyRecord>();

/** 边界：把抛给 pi/TUI 的错误消息翻成中文；不吞错，保留原始 cause 后重新抛出。 */
function localizeError(error: unknown): Error | string {
	if (typeof error === 'string') return zhMessage(error);
	if (error instanceof Error === false)
		return new Error(zhMessage(String(error)), { cause: error });
	const translated = zhMessage(error.message);
	if (translated === error.message) return error;
	const localized = new Error(translated, { cause: error });
	localized.name = error.name;
	// 保留原始栈与自定义字段（如 code），避免翻译层抹掉排查现场。
	if (typeof error.stack === 'string') localized.stack = error.stack;
	for (const key of Object.keys(error)) {
		if (key === 'message' || key === 'stack' || key === 'name') continue;
		if (key in localized) continue;
		// SAFETY: 错误对象的可枚举自有字段（如 code）按原样拷贝；键空间由上面的排除项约束。
		(localized as unknown as AnyRecord)[key] = (error as unknown as AnyRecord)[key];
	}
	return localized;
}

/** 保持同步返回值与异步 Promise 的原语义，仅在失败路径翻译用户可见消息 */
function runLocalized<T>(run: () => T): T {
	try {
		const result = run();
		if (result instanceof Promise) {
			return result.catch((error: unknown) => {
				throw localizeError(error);
			}) as T;
		}
		return result;
	} catch (error) {
		throw localizeError(error);
	}
}

/** 通知 entry 走 appendEntry 直接渲染（不经 ui.notify），在此翻译保存的标题/正文/明细。 */
function localizeNoticeData(customType: string, data: AnyRecord): AnyRecord {
	if (customType !== 'bifrost-notice') return data;
	const next: AnyRecord = { ...data };
	for (const key of ['title', 'message'] as const) {
		const value = next[key];
		if (typeof value === 'string') next[key] = zhMessage(value);
	}
	for (const key of ['details', 'expandedDetails'] as const) {
		const value = next[key];
		if (Array.isArray(value)) {
			next[key] = value.map((line: unknown) =>
				typeof line === 'string' ? zhMessageKnown(line) : line,
			);
		}
	}
	return next;
}

function wrapUiCached(ui: AnyRecord): AnyRecord {
	const cached = wrappedUiCache.get(ui);
	if (cached) return cached;
	const wrapped = wrapUi(ui);
	wrappedUiCache.set(ui, wrapped);
	return wrapped;
}

function wrapCtx(ctx: unknown): AnyRecord | undefined {
	if (!ctx || typeof ctx !== 'object') return undefined;
	const target = ctx as AnyRecord;
	return new Proxy(target, {
		get(obj, prop, receiver) {
			if (prop === 'ui') {
				// 每次访问都经 getter 读取（触发 pi 的 assertActive 守卫），不缓存 raw ui，
				// 避免冻结 getter 绕过 stale-instance 检查（见 help-wrapper.ts 同型注意）。
				const rawUi = Reflect.get(obj, prop, receiver);
				return rawUi && typeof rawUi === 'object'
					? wrapUiCached(rawUi as AnyRecord)
					: rawUi;
			}
			const value = Reflect.get(obj, prop, receiver);
			return typeof value === 'function' ? (value as AnyFn).bind(obj) : value;
		},
	});
}

/** 包一层 pi：事件与命令处理器收到的 ctx 都经过中文 TUI 包装 */
export function withChineseUi(pi: ExtensionAPI): ExtensionAPI {
	return new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === 'on') {
				return (event: string, handler: unknown) => {
					if (typeof handler !== 'function')
						return (target.on as (e: string, h: unknown) => unknown)(event, handler);
					const wrapped = (payload: unknown, ctx: unknown, ...rest: unknown[]) =>
						runLocalized(() => (handler as AnyFn)(payload, wrapCtx(ctx), ...rest));
					return (target.on as (e: string, h: unknown) => unknown)(event, wrapped);
				};
			}
			if (prop === 'registerCommand') {
				return (name: string, options: unknown) => {
					const opts = options as AnyRecord | undefined;
					if (!opts || typeof opts.handler !== 'function')
						return (target.registerCommand as (n: string, o: unknown) => unknown)(
							name,
							options,
						);
					const original = opts.handler as AnyFn;
					return (target.registerCommand as (n: string, o: unknown) => unknown)(name, {
						...opts,
						handler: (args: string, ctx: unknown) =>
							runLocalized(() => original(args, wrapCtx(ctx))),
					});
				};
			}
			if (prop === 'registerTool') {
				return (tool: unknown) => {
					const t = tool as AnyRecord | undefined;
					if (!t || typeof t.execute !== 'function')
						return (target.registerTool as (x: unknown) => unknown)(tool);
					const original = t.execute as AnyFn;
					return (target.registerTool as (x: unknown) => unknown)({
						...t,
						execute: (
							id: unknown,
							params: unknown,
							signal: unknown,
							onUpdate: unknown,
							ctx: unknown,
						) =>
							runLocalized(() =>
								original(id, params, signal, onUpdate, wrapCtx(ctx)),
							),
					});
				};
			}
			if (prop === 'appendEntry') {
				return (customType: unknown, data: unknown, ...rest: unknown[]) => {
					const localized =
						typeof customType === 'string' && data && typeof data === 'object'
							? localizeNoticeData(customType, data as AnyRecord)
							: data;
					return (target.appendEntry as AnyFn)(customType, localized, ...rest);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === 'function' ? (value as AnyFn).bind(target) : value;
		},
	});
}
