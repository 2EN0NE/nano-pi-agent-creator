/**
 * review / doc / state — 文稿评审的活跃分支状态、状态栏与 widget（轻量，壳常驻可用）
 *
 * 拆出来的理由：review 的薄入口壳需要在 `session_start` / `session_tree` 恢复「是否停在
 * 文稿评审分支上」并还原状态栏提示，但完整文稿管线（prompt 资产、分块、向导 UI）必须留在
 * 按需加载的模块里。本模块只依赖 pi 类型与 pi-tui 的 `Text`，不读任何 prompt/verdict 文件。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';

export interface ActiveRun {
	/** 返回点（fresh 模式下的会话叶子） */
	originId?: string;
	typeId: string;
	path: string;
	sourcePath?: string;
	loop: boolean;
}

/** 会话内持久化的活跃评审（custom entry，不进 LLM 上下文） */
export const DOC_SESSION_ENTRY = 'doc-review-session';

export const DOC_STATUS_KEY = 'doc-review';

/** 「停在评审分支上」的常驻状态栏文案（ticket 04 会改指向 /review-end） */
export const DOC_BRANCH_STATUS = '评审分支（新会话）· /review-end 返回';

/** 运行期的单行 widget key（只在跑的时候挂一行，写报告前必须摘掉） */
export const DOC_BRANCH_WIDGET_KEY = 'doc-review-branch';

let active: ActiveRun | null = null;
let running = false;
let lastStatusText: string | undefined;

export function getActiveDocRun(): ActiveRun | null {
	return active;
}

export function setActiveDocRun(value: ActiveRun | null): void {
	active = value;
}

export function isDocReviewRunning(): boolean {
	return running;
}

export function setDocReviewRunning(value: boolean): void {
	running = value;
}

export function persistDocActive(pi: ExtensionAPI, value: ActiveRun | null): void {
	pi.appendEntry(DOC_SESSION_ENTRY, value ? { ...value, active: true } : { active: false });
}

/** 从当前分支恢复「是否停在文稿评审分支上」（`/reload` 后也要能还原状态栏提示） */
export function restoreDocActive(ctx: ExtensionContext): void {
	let found: ActiveRun | null = null;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== 'custom' || entry.customType !== DOC_SESSION_ENTRY) continue;
		const data = entry.data as (Partial<ActiveRun> & { active?: boolean }) | undefined;
		found = data?.active && data.originId ? (data as ActiveRun) : null;
	}
	active = found;
	setDocStatus(ctx, found ? DOC_BRANCH_STATUS : undefined);
}

/** 状态栏文案统一加 `| doc-review: ` 前缀（TUI 状态栏约定） */
export function setDocStatus(ctx: ExtensionContext, text: string | undefined): void {
	if (!ctx.hasUI) return;
	lastStatusText = text;
	ctx.ui.setStatus(DOC_STATUS_KEY, text === undefined ? undefined : `| doc-review: ${text}`);
}

/** 恢复等待压缩前的状态栏文案（waitForCompactionToSettle 的 onWaitEnd 使用） */
export function restoreDocStatus(ctx: ExtensionContext): void {
	setDocStatus(ctx, lastStatusText);
}

export function setDocBranchWidget(ctx: ExtensionContext, text: string | undefined): void {
	if (!ctx.hasUI) return;
	if (text === undefined) {
		ctx.ui.setWidget(DOC_BRANCH_WIDGET_KEY, undefined);
		return;
	}
	ctx.ui.setWidget(DOC_BRANCH_WIDGET_KEY, (_tui, theme) => {
		const line = new Text(theme.fg('warning', text), 0, 0);
		return {
			render(width: number) {
				return line.render(width);
			},
			invalidate() {
				line.invalidate();
			},
		};
	});
}

/** 测试隔离：清空进程内的活跃状态与运行标记 */
export function resetDocStateForTest(): void {
	active = null;
	running = false;
	lastStatusText = undefined;
}
