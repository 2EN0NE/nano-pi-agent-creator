/**
 * 面板间的**焦点交接**（ADR-0112 D4 双向定位 / ADR-0134 D2）。
 *
 * 为什么单独一个模块：`settings-panel` 与 `model-policy-ui` 互相需要对方的入口
 * （规则页 `m` → 方法库；方法库 `u` → 规则页），直接相互 import 会成环。
 * 载体方只依赖本模块的 WeakMap 交接，调用方在下次进入时 `take` 一次。
 *
 * 用 `WeakMap<ctx, …>` 的理由与 `panelWriteScope` 相同：一次面板会话内的交接，
 * 不跨会话泄漏，也不需要显式清理。
 */

import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';

export interface GroupedFocus {
	/** 要聚焦的模型组（`undefined` = 任意模型组） */
	model?: string;
	/** 组内规则下标 */
	rowIndex?: number;
}

const groupedFocus = new WeakMap<ExtensionCommandContext, GroupedFocus>();

export function setGroupedFocus(ctx: ExtensionCommandContext, focus: GroupedFocus): void {
	groupedFocus.set(ctx, focus);
}

export function takeGroupedFocus(ctx: ExtensionCommandContext): GroupedFocus | undefined {
	const focus = groupedFocus.get(ctx);
	groupedFocus.delete(ctx);
	return focus;
}
