/**
 * UI 收口（ADR-0161 D3）：就地在共享 `ctx.ui` 上拦下五种询问方法。
 *
 * 为什么要改对象而不是改调用点：`ctx.ui` 由 pi 的扩展上下文以 getter 返回
 * `runner.uiContext`，**所有扩展拿到的是同一个对象**，所以就地改写一处即覆盖全体
 * （含 npm 安装的第三方扩展）。逐调用点枚举的路线已经漂移过一次（ADR-0161 背景事实 1）。
 *
 * 本项目对收口的对价（缺一不可，见 ADR-0161「权衡」）：`lint:dialog` 编写期门禁、
 * 状态栏徽标与计数、每次降级一条 warn、以及「故意违规扩展」的 e2e 对抗用例。
 */

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export const FUNNEL_KINDS = ['select', 'confirm', 'input', 'editor', 'custom'] as const;
export type FunnelKind = (typeof FUNNEL_KINDS)[number];

/** 幂等标记：同一对象只包一层（叠加会让 `off` 后无法完全复原） */
const PATCHED = Symbol.for('pi.noAgentConfirm.funnel');

/** 收口的降级值（ADR-0161 D3 表）：只有 `confirm` 是 `false`，其余按取消 */
export const FUNNEL_RESULT: Record<FunnelKind, unknown> = {
	select: undefined,
	confirm: false,
	input: undefined,
	editor: undefined,
	custom: undefined,
};

export interface FunnelDeps {
	/** 生效判定在**调用时**求值（不是挂载时），否则 `off`/`suspended` 后无法复原 */
	isEnabled: () => boolean;
	/** 被收口记一次（日志与计数由调用方落地） */
	onSkip: (kind: FunnelKind, title?: string) => void;
}

interface PatchRecord {
	originals: Partial<Record<FunnelKind, (...args: unknown[]) => unknown>>;
}

function record(ui: Record<string, unknown>): PatchRecord | undefined {
	// SAFETY: 该 symbol 只由本模块写入，形状由 PatchRecord 约束
	return (ui as unknown as Record<symbol, PatchRecord | undefined>)[PATCHED];
}

/** 测试与救援面板用：该对象是否已被收口 */
export function isFunnelInstalled(ui: unknown): boolean {
	if (typeof ui !== 'object' || ui === null) return false;
	return record(ui as Record<string, unknown>) !== undefined;
}

/**
 * 在 `ctx` 的共享 UI 对象上装收口。返回是否本次真的装了。
 *
 * 幂等：同一对象重复调用返回 `false` 且不叠加包装。
 * `!ctx.hasUI` 时直接跳过——`noOpUIContext` 是模块级单例，改它会跨会话串味。
 */
export function installUiFunnel(ctx: ExtensionContext, deps: FunnelDeps): boolean {
	if (!ctx.hasUI) return false;
	// SAFETY: ctx.ui 的公开形状由 pi 约束；这里只按名字取方法，缺失的方法跳过
	const ui = ctx.ui as unknown as Record<string, unknown>;
	if (!ui || typeof ui !== 'object') return false;
	if (record(ui)) return false;

	const patch: PatchRecord = { originals: {} };
	for (const kind of FUNNEL_KINDS) {
		const original = ui[kind];
		if (typeof original !== 'function') continue;
		const orig = original as (...args: unknown[]) => unknown;
		patch.originals[kind] = orig;
		ui[kind] = (...args: unknown[]) => {
			if (!deps.isEnabled()) return orig.apply(ui, args);
			deps.onSkip(kind, typeof args[0] === 'string' ? args[0] : undefined);
			// 返回 Promise 而非同步值：五个方法在原实现里都是 async，调用方普遍 await
			return Promise.resolve(FUNNEL_RESULT[kind]);
		};
	}
	Object.defineProperty(ui, PATCHED, { value: patch, enumerable: false, configurable: true });
	return true;
}

/**
 * 撤销收口。
 *
 * **只有测试与诊断调用它**：生产路径没有这个兜底——`/reload` 与新会话都会换掉
 * `runner.uiContext`（`wrapUIPromptContext` 每次 bind 重建对象），旧补丁随之失效。
 */
export function uninstallUiFunnel(ctx: ExtensionContext): boolean {
	if (!ctx.hasUI) return false;
	// SAFETY: 同上
	const ui = ctx.ui as unknown as Record<string, unknown>;
	const patch = record(ui);
	if (!patch) return false;
	for (const [kind, orig] of Object.entries(patch.originals)) {
		if (typeof orig === 'function') ui[kind] = orig;
	}
	// SAFETY: 只删自己写的 symbol 属性
	delete (ui as Record<symbol, unknown>)[PATCHED];
	return true;
}
