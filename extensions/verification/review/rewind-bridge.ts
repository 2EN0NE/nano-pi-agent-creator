import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('review');

/** 弱依赖桥：pi-rewind 未安装时返回 no-op，让 review 的树导航不触发 rewind 的文件回滚。 */
export function suppressRewindTreeRestore(ctx: {
	sessionManager: { getSessionId(): string };
}): () => void {
	const bridge = (
		globalThis as {
			__piRewind?: {
				suppressTreeRestore(sessionId: string): void;
				clearSuppressTreeRestore(sessionId: string): void;
			};
		}
	).__piRewind;
	if (!bridge) return () => {};
	const sessionId = ctx.sessionManager.getSessionId();
	bridge.suppressTreeRestore(sessionId);
	return () => bridge.clearSuppressTreeRestore(sessionId);
}

/**
 * 免模型返回主线：`navigateTree(origin, { summarize: false })`。
 *
 * 「仅返回」、「总结失败降级」、循环收尾的自动返回三处共用这一条路径——它们的差别只在
 * 之后说什么，而不是怎么导航；各写一份必然漂移（已经漂移过一次）。
 * `cancelled`（用户/宿主取消导航）与其它失败分开报，调用方要给出不同的出路。
 */
export async function navigateBackWithoutModel(
	ctx: ExtensionCommandContext,
	originId: string,
): Promise<{ ok: true } | { ok: false; cancelled: boolean; reason: string }> {
	const clearSuppress = suppressRewindTreeRestore(ctx);
	try {
		const result = await ctx.navigateTree(originId, { summarize: false });
		return result.cancelled
			? { ok: false, cancelled: true, reason: '导航已取消' }
			: { ok: true };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		log.error('return to origin %s failed: %s', originId, reason);
		return { ok: false, cancelled: false, reason };
	} finally {
		clearSuppress();
	}
}
