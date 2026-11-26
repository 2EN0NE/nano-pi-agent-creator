/**
 * 失败可见性（ADR-0130 D6，补 ADR-0103 的欠账）。
 *
 * 契约：任何降级都必须 UI 可见；通知文案固定单行、含「原因 → 结果 + 出口」。
 * 这里只做纯函数（文案与状态栏文本），副作用留在 register.ts。
 */

import type { AssemblyOutcome, FailureClass } from './types.js';

const REASON: Record<FailureClass, string> = {
	'no-mapping': '没有可用的映射',
	'dangling-ref': '指导文件缺失或被重复装载',
	'over-budget': '指导文件超过预算',
	'stale-ref': '引用的指导包已失效',
	'decider-unavailable': '判定不可用',
	'validation-timeout': '装配校验超时',
};

const RESULT: Record<FailureClass, string> = {
	'no-mapping': '未装配',
	'dangling-ref': '未装配',
	'over-budget': '未装配',
	'stale-ref': '未装配',
	'decider-unavailable': '回落默认包',
	'validation-timeout': '未装配',
};

export function failureNotice(kind: FailureClass): string {
	return `smart-context: ${REASON[kind]} → ${RESULT[kind]} · 详情 /smart-context`;
}

/**
 * 状态栏文本：只在「非默认包 / 已 pin / 有失败」时显示，
 * 且必须以 `|` 开头（`docs/ui/template-ui/AGENTS.md` §2.1）。
 */
export function statusText(input: {
	outcome: AssemblyOutcome;
	failures: Record<string, number>;
	pinned?: string | null;
}): string | null {
	const { outcome, failures, pinned } = input;
	const failureKinds = Object.keys(failures);
	if (failureKinds.length > 0) {
		const total = failureKinds.reduce((n, k) => n + (failures[k] ?? 0), 0);
		return `| ctx:!${failureKinds[0]}:${total}`;
	}
	if (pinned) return `| ctx:pin/${pinned}`;
	if (outcome.ok && outcome.pack.packId !== 'default') {
		return `| ctx:${outcome.pack.packId.replace(/^model\//, '')}`;
	}
	return null;
}

/** 通知去重：每会话每类一次（`notify.perClassOnce` 关闭时每次都报） */
export function shouldNotify(
	seen: Set<string>,
	kind: FailureClass,
	perClassOnce: boolean,
): boolean {
	if (!perClassOnce) return true;
	if (seen.has(kind)) return false;
	seen.add(kind);
	return true;
}
