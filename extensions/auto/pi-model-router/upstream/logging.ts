/**
 * [pi-model-router patch-7] 日志出口（SPEC-0006 C-audit：禁裸 console）。
 *
 * 上游代码不能直接 `import "@zenone/pi-logger"`：那个包内部用 `.js` 后缀导入，
 * `node --experimental-strip-types`（上游测试套件的 loader）解析不了。所以接线层把 logger
 * 经 `globalThis.__piModelRouterLogger` 注入；注入缺失时（上游单测）回落 console，
 * 保持"测试里能看见日志"这一既有行为。
 */
type Level = 'debug' | 'info' | 'warn' | 'error';

interface BridgeLogger {
	log(level: Level, message: string): void;
}

function bridge(): BridgeLogger | undefined {
	return (globalThis as { __piModelRouterLogger?: BridgeLogger }).__piModelRouterLogger;
}

function format(args: readonly unknown[]): string {
	return args
		.map((arg) => {
			if (typeof arg === 'string') return arg;
			if (arg instanceof Error) return arg.stack ?? arg.message;
			try {
				return JSON.stringify(arg);
			} catch {
				return String(arg);
			}
		})
		.join(' ');
}

export function logAt(level: Level, args: readonly unknown[]): void {
	const message = format(args);
	const target = bridge();
	if (target) {
		target.log(level, message);
		return;
	}
	// 回退：warn 保留 console.warn（上游用例/用户都靠它区分级别），其余一律走 stderr
	// —— Pi 拥有 stdout，写 console.log 会破坏宿主 UI（仓库规则）。
	if (level === 'warn') console.warn(...args);
	else console.error(...args);
}

export function logError(...args: unknown[]): void {
	logAt('error', args);
}

export function logWarn(...args: unknown[]): void {
	logAt('warn', args);
}

export function logInfo(...args: unknown[]): void {
	logAt('info', args);
}

/**
 * 路由关键阶段的结构化日志埋点：只在 pi-logger 桥接存在时输出（上游单测无桥接、
 * 不污染其 console 捕获断言），带耗时与关键上下文，不写用户原文或凭据。
 */
export function logRouteStage(
	level: Level,
	event: string,
	fields: Record<string, unknown>,
): void {
	const target = bridge();
	if (!target) return;
	const parts = Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => {
			if (value === null) return `${key}=null`;
			return `${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`;
		});
	target.log(level, `[route] ${event}${parts.length > 0 ? ' ' + parts.join(' ') : ''}`);
}
